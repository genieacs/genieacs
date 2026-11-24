import { IncomingMessage, ServerResponse } from "node:http";
import * as device from "./device.ts";
import * as sandbox from "./sandbox.ts";
import * as localCache from "./cwmp/local-cache.ts";
import * as defaultProvisions from "./default-provisions.ts";
import { estimateGpnCount } from "./gpn-heuristic.ts";
import Path from "./common/path.ts";
import PathSet from "./common/path-set.ts";
import VersionedMap from "./versioned-map.ts";
import InstanceSet from "./instance-set.ts";
import {
  Attributes,
  SessionContext,
  SyncState,
  DeviceData,
  VirtualParameterDeclaration,
  AttributeTimestamps,
  AttributeValues,
  Fault,
  Declaration,
  Clear,
  CpeResponse,
  CpeFault,
  AcsRequest,
  AcsResponse,
  InformRequest,
  TransferCompleteRequest,
  Operation,
  ScriptResult,
  GetParameterValues,
  GetParameterAttributes,
  GetParameterNames,
  SetParameterValues,
  SetParameterAttributes,
  AddObject,
  DeleteObject,
  Download,
  Upload,
  Reboot,
  FactoryReset,
} from "./types.ts";
import { getRequestOrigin } from "./forwarded.ts";
import * as logger from "./logger.ts";
import * as config from "./config.ts";
import { encodeTag } from "./util.ts";
import Expression, { Value } from "./common/expression.ts";

// Leaves a segment for derived paths (e.g. "Obj.*", "Param:writable")
const MAX_PARAM_LENGTH = Path.MAX_LENGTH - 1;

const MAX_DEVICE_SIZE = Number(config.get("CWMP_MAX_DEVICE_SIZE"));

const VALID_PARAM_TYPES = new Set([
  "xsd:int",
  "xsd:unsignedInt",
  "xsd:boolean",
  "xsd:string",
  "xsd:dateTime",
  "xsd:base64",
  "xsd:hexBinary",
]);

// Roots GenieACS keeps its own data under (see processDeclarations)
const RESERVED_ROOTS = [
  "DeviceID",
  "Events",
  "Tags",
  "Reboot",
  "FactoryReset",
  "VirtualParameters",
  "Downloads",
  "Uploads",
];

// A CPE can't report parameters under those roots, or with segments starting
// with "_", which clash with the attribute fields devices are stored with
function isReservedPath(path: Path): boolean {
  return (
    RESERVED_ROOTS.includes(path.segments[0] as string) ||
    path.segments.some((s) => (s as string).startsWith("_"))
  );
}

// Paths are ASCII; every path has a timestamp, so only timestamps count it
function timestampSize(path: Path): number {
  return path.toString().length + 8;
}

function valueSize(v: unknown): number {
  if (typeof v === "string") return Buffer.byteLength(v);
  if (Array.isArray(v)) return v.reduce((s, e) => s + valueSize(e), 0);
  return 8;
}

function attributesSize(path: Path, attributes: Attributes): number {
  let size = 0;
  for (const a of Object.values(attributes)) size += 8 + valueSize(a[1]);
  return size;
}

export function deviceTooLarge(deviceData: DeviceData): boolean {
  return (
    deviceData.timestamps.dataSize + deviceData.attributes.dataSize >
    MAX_DEVICE_SIZE
  );
}

function initDeviceData(): DeviceData {
  return {
    paths: new PathSet(),
    timestamps: new VersionedMap(timestampSize),
    attributes: new VersionedMap(attributesSize),
    trackers: new Map(),
    changes: new Set(),
  };
}

function initSyncState(): SyncState {
  return {
    refreshAttributes: {
      exist: new Set(),
      object: new Set(),
      writable: new Set(),
      value: new Set(),
      notification: new Set(),
      accessList: new Set(),
    },
    spv: new Map(),
    spa: new Map(),
    gpn: new Set<Path>(),
    gpnPatterns: new Map(),
    tags: new Map(),
    virtualParameterDeclarations: [],
    instancesToDelete: new Map(),
    instancesToCreate: new Map(),
    downloadsToDelete: new Set(),
    downloadsToCreate: new InstanceSet(),
    downloadsValues: new Map(),
    downloadsDownload: new Map(),
    uploadsToDelete: new Set(),
    uploadsToCreate: new InstanceSet(),
    uploadsValues: new Map(),
    uploadsUpload: new Map(),
    reboot: 0,
    factoryReset: 0,
  };
}

function ensureSyncState(sessionContext: SessionContext): SyncState {
  return (sessionContext.syncState ??= initSyncState());
}

export function init(
  sessionId: string,
  deviceId: string,
  cwmpVersion: string,
  timeout: number,
  httpRequest: IncomingMessage,
  httpResponse: ServerResponse,
  cacheSnapshot: string,
): SessionContext {
  const timestamp = Date.now();
  const sessionContext: SessionContext = {
    sessionId,
    timestamp: timestamp,
    deviceId: deviceId,
    deviceData: initDeviceData(),
    cwmpVersion: cwmpVersion,
    timeout: timeout,
    httpRequest: httpRequest,
    httpResponse: httpResponse,
    cacheSnapshot: cacheSnapshot,
    provisions: [],
    channels: {},
    virtualParameters: [],
    revisions: [1],
    rpcCount: 0,
    iteration: 0,
    cycle: 0,
    extensionsCache: {},
    declarations: [],
    state: 0,
    authState: 0,
    faults: {},
    retries: {},
    tasks: [],
    operations: {},
    faultsTouched: {},
    operationsTouched: {},
    provisionsRet: [],
    presetCycles: 0,
    lastActivity: 0,
    extendLock: 0,
    doneTasks: [],
    new: false,
    debug: false,
    syncState: undefined,
    rpcRequest: undefined,
  };

  return sessionContext;
}

function generateRpcId(sessionContext: SessionContext): string {
  return (
    sessionContext.timestamp.toString(16) +
    ("0" + sessionContext.cycle.toString(16)).slice(-2) +
    ("0" + sessionContext.rpcCount.toString(16)).slice(-2)
  );
}

export function configContextCallback(
  sessionContext: SessionContext,
  exp: Expression,
  revision = 1,
): Expression.Literal {
  if (exp instanceof Expression.Literal) return exp;
  else if (exp instanceof Expression.FunctionCall) {
    if (exp.name === "NOW")
      return new Expression.Literal(sessionContext.timestamp);
    if (exp.name === "REMOTE_ADDRESS")
      return new Expression.Literal(
        getRequestOrigin(sessionContext.httpRequest).remoteAddress,
      );
  } else if (exp instanceof Expression.Parameter) {
    const deviceData = sessionContext.deviceData;
    const paths = deviceData.paths;
    const path = paths.get(exp.path.toString());
    if (path) {
      const attrs = deviceData.attributes.get(path, revision);
      if (attrs?.value?.[1]) return new Expression.Literal(attrs.value[1][0]);
    }
  }
  return new Expression.Literal(null);
}

export async function inform(
  sessionContext: SessionContext,
  rpcReq: InformRequest,
): Promise<AcsResponse> {
  const timestamp = sessionContext.timestamp + sessionContext.iteration + 1;
  const params: [string, number, Attributes][] = [
    [
      "DeviceID.Manufacturer",
      timestamp,
      {
        object: [timestamp, 0],
        writable: [timestamp, 0],
        value: [timestamp, [rpcReq.deviceId.Manufacturer, "xsd:string"]],
      },
    ],

    [
      "DeviceID.OUI",
      timestamp,
      {
        object: [timestamp, 0],
        writable: [timestamp, 0],
        value: [timestamp, [rpcReq.deviceId.OUI, "xsd:string"]],
      },
    ],

    [
      "DeviceID.ProductClass",
      timestamp,
      {
        object: [timestamp, 0],
        writable: [timestamp, 0],
        value: [timestamp, [rpcReq.deviceId.ProductClass ?? "", "xsd:string"]],
      },
    ],

    [
      "DeviceID.SerialNumber",
      timestamp,
      {
        object: [timestamp, 0],
        writable: [timestamp, 0],
        value: [timestamp, [rpcReq.deviceId.SerialNumber, "xsd:string"]],
      },
    ],
  ];

  for (const p of rpcReq.parameterList) {
    const path = p[0];
    if (isReservedPath(path)) continue;
    params.push([
      path.toString(),
      timestamp,
      {
        object: [timestamp, 0],
        value: [timestamp, p.slice(1) as [string | number | boolean, string]],
      },
    ]);
  }

  params.push([
    "Events.Inform",
    timestamp,
    {
      object: [timestamp, 0],
      writable: [timestamp, 0],
      value: [timestamp, [sessionContext.timestamp, "xsd:dateTime"]],
    },
  ]);

  for (const e of rpcReq.event) {
    params.push([
      `Events.${encodeTag(e.replace(/\s+/g, "_"))}`,
      timestamp,
      {
        object: [timestamp, 0],
        writable: [timestamp, 0],
        value: [timestamp, [sessionContext.timestamp, "xsd:dateTime"]],
      },
    ]);
  }

  if (sessionContext.new) {
    params.push([
      "DeviceID.ID",
      timestamp,
      {
        object: [timestamp, 0],
        writable: [timestamp, 0],
        value: [timestamp, [sessionContext.deviceId, "xsd:string"]],
      },
    ]);
    params.push([
      "Events.Registered",
      timestamp,
      {
        object: [timestamp, 0],
        writable: [timestamp, 0],
        value: [timestamp, [sessionContext.timestamp, "xsd:dateTime"]],
      },
    ]);
  }

  sessionContext.deviceData.timestamps.revision = 1;
  sessionContext.deviceData.attributes.revision = 1;

  let toClear: Clear[] = [];
  for (const p of params) {
    // Don't need to clear wildcards for Events
    if (p[0].startsWith("Events.")) {
      device.set(sessionContext.deviceData, p[0], p[1], p[2]);
    } else {
      toClear = device.set(
        sessionContext.deviceData,
        p[0],
        p[1],
        p[2],
        toClear,
      );
    }
  }

  if (toClear) {
    for (const c of toClear)
      device.clear(sessionContext.deviceData, c[0], c[1], c[2], c[3]);
  }

  return { name: "InformResponse" };
}

export async function transferComplete(
  sessionContext: SessionContext,
  rpcReq: TransferCompleteRequest,
): Promise<{
  acsResponse: AcsResponse;
  operation: Operation | null;
  fault: Fault | null;
}> {
  const revision =
    sessionContext.revisions[sessionContext.revisions.length - 1] + 1;
  sessionContext.deviceData.timestamps.revision = revision;
  sessionContext.deviceData.attributes.revision = revision;
  const commandKey = rpcReq.commandKey;

  if (!Object.hasOwn(sessionContext.operations, commandKey)) {
    return {
      acsResponse: { name: "TransferCompleteResponse" },
      operation: null,
      fault: null,
    };
  }

  const operation = sessionContext.operations[commandKey];
  const instance = operation.args.instance;

  delete sessionContext.operations[commandKey];
  sessionContext.operationsTouched[commandKey] = 1;

  if (rpcReq.faultStruct && rpcReq.faultStruct.faultCode !== "0") {
    if (operation.name === "Download")
      revertDownloadParameters(sessionContext, instance);
    else if (operation.name === "Upload")
      revertUploadParameters(sessionContext, instance);

    const fault: Fault = {
      code: `cwmp.${rpcReq.faultStruct.faultCode}`,
      message: rpcReq.faultStruct.faultString,
      detail: rpcReq.faultStruct,
      timestamp: operation.timestamp,
    };

    return {
      acsResponse: { name: "TransferCompleteResponse" },
      operation: operation,
      fault: fault,
    };
  }

  let toClear: Clear[] = [];
  const timestamp = sessionContext.timestamp + sessionContext.iteration + 1;

  if (operation.name === "Download") {
    toClear = commitDownloadOperation(
      sessionContext,
      operation,
      rpcReq,
      timestamp,
      toClear,
    );
  } else if (operation.name === "Upload") {
    toClear = commitUploadOperation(
      sessionContext,
      operation,
      rpcReq,
      timestamp,
      toClear,
    );
  }

  if (toClear) {
    for (const c of toClear)
      device.clear(sessionContext.deviceData, c[0], c[1], c[2], c[3]);
  }

  // Fold it in now, so a later oversized change can't discard it too
  const tooLarge = deviceTooLarge(sessionContext.deviceData);
  clearProvisions(sessionContext);

  return {
    acsResponse: { name: "TransferCompleteResponse" },
    operation: operation,
    fault: tooLarge
      ? {
          code: "device_too_large",
          message: "Device data would exceed CWMP_MAX_DEVICE_SIZE",
          timestamp: sessionContext.timestamp,
        }
      : null,
  };
}

function commitDownloadOperation(
  sessionContext: SessionContext,
  operation: Operation,
  rpcReq: TransferCompleteRequest,
  timestamp: number,
  toClear: Clear[],
): Clear[] {
  const instance = operation.args.instance;
  toClear = device.set(
    sessionContext.deviceData,
    `Downloads.${instance}.LastDownload`,
    timestamp,
    { value: [timestamp, [operation.timestamp, "xsd:dateTime"]] },
    toClear,
  );

  toClear = device.set(
    sessionContext.deviceData,
    `Downloads.${instance}.LastFileType`,
    timestamp,
    { value: [timestamp, [operation.args.fileType, "xsd:string"]] },
    toClear,
  );

  toClear = device.set(
    sessionContext.deviceData,
    `Downloads.${instance}.LastFileName`,
    timestamp,
    { value: [timestamp, [operation.args.fileName, "xsd:string"]] },
    toClear,
  );

  toClear = device.set(
    sessionContext.deviceData,
    `Downloads.${instance}.LastTargetFileName`,
    timestamp,
    { value: [timestamp, [operation.args.targetFileName ?? "", "xsd:string"]] },
    toClear,
  );

  toClear = device.set(
    sessionContext.deviceData,
    `Downloads.${instance}.StartTime`,
    timestamp,
    { value: [timestamp, [rpcReq.startTime ?? 0, "xsd:dateTime"]] },
    toClear,
  );

  toClear = device.set(
    sessionContext.deviceData,
    `Downloads.${instance}.CompleteTime`,
    timestamp,
    { value: [timestamp, [rpcReq.completeTime ?? 0, "xsd:dateTime"]] },
    toClear,
  );

  return toClear;
}

function commitUploadOperation(
  sessionContext: SessionContext,
  operation: Operation,
  rpcReq: TransferCompleteRequest,
  timestamp: number,
  toClear: Clear[],
): Clear[] {
  const instance = operation.args.instance;

  toClear = device.set(
    sessionContext.deviceData,
    `Uploads.${instance}.LastUpload`,
    timestamp,
    { value: [timestamp, [operation.timestamp, "xsd:dateTime"]] },
    toClear,
  );

  toClear = device.set(
    sessionContext.deviceData,
    `Uploads.${instance}.LastFileType`,
    timestamp,
    { value: [timestamp, [operation.args.fileType, "xsd:string"]] },
    toClear,
  );

  toClear = device.set(
    sessionContext.deviceData,
    `Uploads.${instance}.LastFileName`,
    timestamp,
    { value: [timestamp, [operation.args.fileName, "xsd:string"]] },
    toClear,
  );

  toClear = device.set(
    sessionContext.deviceData,
    `Uploads.${instance}.StartTime`,
    timestamp,
    { value: [timestamp, [rpcReq.startTime ?? 0, "xsd:dateTime"]] },
    toClear,
  );

  toClear = device.set(
    sessionContext.deviceData,
    `Uploads.${instance}.CompleteTime`,
    timestamp,
    { value: [timestamp, [rpcReq.completeTime ?? 0, "xsd:dateTime"]] },
    toClear,
  );

  return toClear;
}

function revertUploadParameters(
  sessionContext: SessionContext,
  instance: string,
): void {
  const timestamp = sessionContext.timestamp + sessionContext.iteration + 1;
  const lastUploadPath = sessionContext.deviceData.paths.add(
    `Uploads.${instance}.LastUpload`,
  );

  const lastUpload = sessionContext.deviceData.attributes.get(lastUploadPath);

  const toClear = device.set(
    sessionContext.deviceData,
    `Uploads.${instance}.Upload`,
    timestamp,
    {
      value: [timestamp, [lastUpload?.value?.[1]?.[0] || 0, "xsd:dateTime"]],
    },
  );

  if (toClear) {
    for (const c of toClear)
      device.clear(sessionContext.deviceData, c[0], c[1], c[2], c[3]);
  }
}

function revertDownloadParameters(
  sessionContext: SessionContext,
  instance: string,
): void {
  const timestamp = sessionContext.timestamp + sessionContext.iteration + 1;

  const lastDownloadPath = sessionContext.deviceData.paths.add(
    `Downloads.${instance}.LastDownload`,
  );

  const lastDownload =
    sessionContext.deviceData.attributes.get(lastDownloadPath);

  const toClear = device.set(
    sessionContext.deviceData,
    `Downloads.${instance}.Download`,
    timestamp,
    {
      value: [timestamp, [lastDownload?.value?.[1]?.[0] || 0, "xsd:dateTime"]],
    },
  );

  if (toClear) {
    for (const c of toClear)
      device.clear(sessionContext.deviceData, c[0], c[1], c[2], c[3]);
  }
}

export async function timeoutOperations(
  sessionContext: SessionContext,
): Promise<{ faults: Fault[]; operations: Operation[] }> {
  const revision =
    sessionContext.revisions[sessionContext.revisions.length - 1] + 1;
  sessionContext.deviceData.timestamps.revision = revision;
  sessionContext.deviceData.attributes.revision = revision;
  const faults = [];
  const operations = [];

  for (const [commandKey, operation] of Object.entries(
    sessionContext.operations,
  )) {
    if (operation.name === "Download") {
      const DOWNLOAD_TIMEOUT =
        localCache.getConfig(
          sessionContext.cacheSnapshot,
          "cwmp.downloadTimeout",
          3600,
          (e) => configContextCallback(sessionContext, e),
        ) * 1000;

      if (sessionContext.timestamp < operation.timestamp + DOWNLOAD_TIMEOUT)
        continue;

      logger.accessWarn({
        sessionContext: sessionContext,
        message: "Download operation timed out",
        commandKey: commandKey,
      });

      const SUCCESS_ON_TIMEOUT = localCache.getConfig(
        sessionContext.cacheSnapshot,
        "cwmp.downloadSuccessOnTimeout",
        false,
        (e) => configContextCallback(sessionContext, e),
      );

      if (SUCCESS_ON_TIMEOUT) {
        const r = {
          name: "TransferComplete" as const,
          commandKey: commandKey,
          startTime: 0,
          completeTime: 0,
        };

        // Call transferComplete code and keep only its fault
        const { fault } = await transferComplete(sessionContext, r);
        if (fault) {
          faults.push(fault);
          operations.push(operation);
        }
        continue;
      }

      delete sessionContext.operations[commandKey];
      sessionContext.operationsTouched[commandKey] = 1;

      faults.push({
        code: "timeout",
        message: "Download operation timed out",
        timestamp: operation.timestamp,
      });

      operations.push(operation);

      revertDownloadParameters(sessionContext, operation.args.instance);
    } else if (operation.name === "Upload") {
      const UPLOAD_TIMEOUT =
        localCache.getConfig(
          sessionContext.cacheSnapshot,
          "cwmp.uploadTimeout",
          3600,
          (e) => configContextCallback(sessionContext, e),
        ) * 1000;

      if (sessionContext.timestamp >= operation.timestamp + UPLOAD_TIMEOUT) {
        logger.accessWarn({
          sessionContext: sessionContext,
          message: "Upload operation timed out",
          commandKey: commandKey,
        });

        delete sessionContext.operations[commandKey];
        sessionContext.operationsTouched[commandKey] = 1;

        faults.push({
          code: "timeout",
          message: "Upload operation timed out",
          timestamp: operation.timestamp,
        });

        operations.push(operation);

        revertUploadParameters(sessionContext, operation.args.instance);
      }
    } else {
      throw new Error(`Unknown operation name ${operation.name}`);
    }
  }

  return { faults, operations };
}

export function addProvisions(
  sessionContext: SessionContext,
  channel: string,
  provisions: [string, ...Value[]][],
): void {
  // Multiply by two because every iteration is two
  // phases: read and update
  const MAX_ITERATIONS =
    localCache.getConfig(
      sessionContext.cacheSnapshot,
      "cwmp.maxCommitIterations",
      32,
      (e) => configContextCallback(sessionContext, e),
    ) * 2;

  delete sessionContext.syncState;
  delete sessionContext.rpcRequest;
  sessionContext.declarations = [];
  sessionContext.provisionsRet = [];

  if (sessionContext.iteration !== sessionContext.cycle * MAX_ITERATIONS) {
    sessionContext.cycle += 1;
    sessionContext.rpcCount = 0;
    sessionContext.iteration = sessionContext.cycle * MAX_ITERATIONS;
  }

  sessionContext.channels[channel] |= 0;

  for (const provision of provisions) {
    const channels = [channel];
    // Remove duplicate provisions
    const provisionStr = JSON.stringify(provision);
    for (const [j, p] of sessionContext.provisions.entries()) {
      if (JSON.stringify(p) === provisionStr) {
        sessionContext.provisions.splice(j, 1);
        for (const c of Object.keys(sessionContext.channels)) {
          if (sessionContext.channels[c] & (1 << j)) channels.push(c);
          const a = sessionContext.channels[c] >> (j + 1);
          sessionContext.channels[c] &= (1 << j) - 1;
          sessionContext.channels[c] |= a << j;
        }
      }
    }

    for (const c of channels)
      sessionContext.channels[c] |= 1 << sessionContext.provisions.length;

    sessionContext.provisions.push(provision);
  }
}

// End the cycle; returns whether it changed the device data
export function clearProvisions(sessionContext: SessionContext): boolean {
  // Multiply by two because every iteration is two
  // phases: read and update
  const MAX_ITERATIONS =
    +localCache.getConfig(
      sessionContext.cacheSnapshot,
      "cwmp.maxCommitIterations",
      32,
      (e) => configContextCallback(sessionContext, e),
    ) * 2;

  let changed = false;
  // The only place revision 1 changes after the Inform
  if (deviceTooLarge(sessionContext.deviceData)) {
    logger.accessError({
      sessionContext: sessionContext,
      message: "Device data too large, changes discarded",
    });
    sessionContext.deviceData.timestamps.revert(1);
    sessionContext.deviceData.attributes.revert(1);
  } else {
    changed = sessionContext.deviceData.timestamps.collapse(1);
    changed = sessionContext.deviceData.attributes.collapse(1) || changed;
  }

  if (sessionContext.iteration !== sessionContext.cycle * MAX_ITERATIONS) {
    sessionContext.cycle += 1;
    sessionContext.rpcCount = 0;
    sessionContext.iteration = sessionContext.cycle * MAX_ITERATIONS;
  }

  delete sessionContext.syncState;
  delete sessionContext.rpcRequest;
  sessionContext.provisions = [];
  sessionContext.virtualParameters = [];
  sessionContext.channels = {};
  sessionContext.declarations = [];
  sessionContext.provisionsRet = [];
  // Revision 1 holds the state before the next cycle, which writes from
  // revision 2 up so that it can be undone
  sessionContext.revisions = [1];
  sessionContext.extensionsCache = {};
  return changed;
}

async function runProvisions(
  sessionContext: SessionContext,
  provisions: [string, ...Value[]][],
  startRevision: number,
  endRevision: number,
): Promise<ScriptResult> {
  const allProvisions = localCache.getProvisions(sessionContext.cacheSnapshot);

  const res = await Promise.all(
    provisions.map(async (provision) => {
      if (!allProvisions[provision[0] as string]) {
        const defaultProvision =
          defaultProvisions[provision[0] as keyof typeof defaultProvisions];
        if (defaultProvision) {
          const dec: Declaration[] = [];
          let done = true;
          let fault = null;
          try {
            done = defaultProvision(
              sessionContext,
              provision,
              dec,
              startRevision,
              endRevision,
            );
          } catch (err) {
            if (!(err instanceof Error)) throw err;
            fault = {
              code: `script.${err.name}`,
              message: err.message,
              detail: {
                name: err.name,
                message: err.message,
                stack: `${err.name}: ${err.message}\n    at ${provision[0]}`,
              },
            };
          }
          return {
            fault: fault,
            clear: null,
            declare: dec,
            done: done,
            returnValue: null,
          } as ScriptResult;
        }
        return null;
      }

      return sandbox.run(
        allProvisions[provision[0]].script,
        { args: provision.slice(1) },
        sessionContext,
        startRevision,
        endRevision,
      );
    }),
  );

  let done = true;
  let allDeclarations: Declaration[] = [];
  let allClear: Clear[] = [];
  let fault: Fault | null = null;

  for (const r of res) {
    if (!r) continue;
    done = done && r.done;
    if (r.declare) allDeclarations = allDeclarations.concat(r.declare);
    if (r.clear) allClear = allClear.concat(r.clear);
    fault = r.fault || fault;
  }

  if (done) for (const d of allDeclarations) d.defer = false;

  return {
    fault: fault,
    clear: allClear,
    declare: allDeclarations,
    done: done,
    returnValue: null,
  };
}

async function runVirtualParameters(
  sessionContext: SessionContext,
  provisions: [
    string,
    AttributeTimestamps,
    AttributeValues,
    AttributeTimestamps,
    AttributeValues,
  ][],
  startRevision: number,
  endRevision: number,
): Promise<ScriptResult> {
  const allVirtualParameters = localCache.getVirtualParameters(
    sessionContext.cacheSnapshot,
  );

  const res = await Promise.all(
    provisions.map(async (provision) => {
      const globals = {
        args: provision.slice(1),
      };

      const r = await sandbox.run(
        allVirtualParameters[provision[0]].script,
        globals,
        sessionContext,
        startRevision,
        endRevision,
      );

      if (r.done && !r.fault) {
        if (!r.returnValue) {
          r.fault = {
            code: "script",
            message: "Invalid virtual parameter return value",
          };
          return r;
        }

        const ret: {
          writable?: boolean;
          value?: [string | number | boolean, string?];
        } = {};

        if (r.returnValue.writable != null) {
          ret.writable = !!r.returnValue.writable;
        } else if (
          provision[1].writable != null ||
          provision[2].writable != null
        ) {
          r.fault = {
            code: "script",
            message: `Virtual parameter '${provision[0]}' must provide 'writable' attribute`,
          };
          return r;
        }

        if (r.returnValue.value != null) {
          let v: string | number | boolean;
          let t: string | undefined;

          if (Array.isArray(r.returnValue.value)) [v, t] = r.returnValue.value;
          else v = r.returnValue.value;

          if (!t) {
            if (typeof v === "number") t = "xsd:int";
            else if (typeof v === "boolean") t = "xsd:boolean";
            else if ((v as any) instanceof Date) t = "xsd:datetime";
            else t = "xsd:string";
          }

          if (v == null || !VALID_PARAM_TYPES.has(t)) {
            r.fault = {
              code: "script",
              message: "Invalid virtual parameter value attribute",
            };
            return r;
          }

          ret.value = device.sanitizeParameterValue([v, t]) as [
            string | number | boolean,
            string?,
          ];
        } else if (provision[1].value != null || provision[2].value != null) {
          r.fault = {
            code: "script",
            message: `Virtual parameter '${provision[0]}' must provide 'value' attribute`,
          };
          return r;
        }

        r.returnValue = ret;
      }
      return r;
    }),
  );

  let done = true;
  const virtualParameterUpdates: (AttributeValues | null)[] = [];
  let allDeclarations: Declaration[] = [];
  let allClear: Clear[] = [];
  let fault: Fault | null = null;

  for (const r of res) {
    if (!r) {
      virtualParameterUpdates.push(null);
      continue;
    }

    done = done && r.done;
    if (r.declare) allDeclarations = allDeclarations.concat(r.declare);
    if (r.clear) allClear = allClear.concat(r.clear);
    virtualParameterUpdates.push(r.returnValue);
    fault = r.fault || fault;
  }

  if (done) for (const d of allDeclarations) d.defer = false;

  return {
    fault: fault,
    clear: allClear,
    declare: allDeclarations,
    done: done,
    returnValue: done ? virtualParameterUpdates : null,
  };
}

function runDeclarations(
  sessionContext: SessionContext,
  declarations: Declaration[],
): VirtualParameterDeclaration[] {
  ensureSyncState(sessionContext);

  const allDeclareTimestamps = new Map<Path, number>();
  const allDeclareAttributeTimestamps = new Map<Path, AttributeTimestamps>();
  const allDeclareAttributeValues = new Map<Path, AttributeValues>();

  const allVirtualParameters = localCache.getVirtualParameters(
    sessionContext.cacheSnapshot,
  );

  function mergeAttributeTimestamps(p: Path, attrs: AttributeTimestamps): void {
    let cur = allDeclareAttributeTimestamps.get(p);
    if (!cur) {
      allDeclareAttributeTimestamps.set(p, attrs);
    } else {
      cur = Object.assign({}, cur);
      for (const [k, v] of Object.entries(attrs) as [
        keyof AttributeTimestamps,
        number,
      ][])
        cur[k] = Math.max(v, cur[k] || 0);
      allDeclareAttributeTimestamps.set(p, cur);
    }
  }

  function mergeAttributeValues(
    p: Path,
    attrs: AttributeValues,
    defer: boolean,
  ): void {
    let cur = allDeclareAttributeValues.get(p);
    if (!cur) {
      if (!defer) allDeclareAttributeValues.set(p, attrs);
    } else {
      cur = Object.assign({}, cur, attrs);
      allDeclareAttributeValues.set(p, cur);
    }
  }

  for (const declaration of declarations) {
    let path = declaration.path;
    let unpacked: Path[] | undefined;

    // Can't run declarations on root
    if (!path.length) continue;

    if (
      (path.alias | path.wildcard) & 1 ||
      path.segments[0] === "VirtualParameters"
    ) {
      sessionContext.deviceData.paths.add("VirtualParameters");
      if ((path.alias | path.wildcard) & 2) {
        sessionContext.deviceData.paths.add("VirtualParameters.*");
        for (const k of Object.keys(allVirtualParameters)) {
          sessionContext.deviceData.paths.add(`VirtualParameters.${k}`);
        }
      }
    }

    if ((path.alias | path.wildcard) & 1 || path.segments[0] === "Reboot")
      sessionContext.deviceData.paths.add("Reboot");

    if ((path.alias | path.wildcard) & 1 || path.segments[0] === "FactoryReset")
      sessionContext.deviceData.paths.add("FactoryReset");

    if (path.alias) {
      const aliasDecs = device.getAliasDeclarations(
        path,
        declaration.pathGet || 1,
      );
      for (const ad of aliasDecs) {
        const p = sessionContext.deviceData.paths.add(ad.path.toString());
        allDeclareTimestamps.set(
          p,
          Math.max(ad.pathGet || 1, allDeclareTimestamps.get(p) || 0),
        );
        const attrTrackers = ["object"];
        if (ad.attrGet) {
          attrTrackers.push(...Object.keys(ad.attrGet));
          mergeAttributeTimestamps(p, ad.attrGet);
        }

        device.track(
          sessionContext.deviceData,
          p.toString(),
          "prerequisite",
          attrTrackers,
        );
      }

      unpacked = device.unpack(sessionContext.deviceData, path);
      for (const u of unpacked) {
        allDeclareTimestamps.set(
          u,
          Math.max(declaration.pathGet || 1, allDeclareTimestamps.get(u) || 0),
        );
        if (declaration.attrGet)
          mergeAttributeTimestamps(u, declaration.attrGet);
      }
    } else {
      path = sessionContext.deviceData.paths.add(path.toString());
      allDeclareTimestamps.set(
        path,
        Math.max(declaration.pathGet || 1, allDeclareTimestamps.get(path) || 0),
      );
      if (declaration.attrGet)
        mergeAttributeTimestamps(path, declaration.attrGet);
      device.track(sessionContext.deviceData, path.toString(), "prerequisite", [
        "object",
      ]);
    }

    if (declaration.attrSet) {
      if (path.alias | path.wildcard) {
        if (!unpacked)
          unpacked = device.unpack(sessionContext.deviceData, path);

        for (const u of unpacked) {
          mergeAttributeValues(u, declaration.attrSet, declaration.defer);
          // Ensure writable attr is available
          mergeAttributeTimestamps(u, { writable: 1 });
        }
      } else {
        mergeAttributeValues(path, declaration.attrSet, declaration.defer);
        // Ensure writable attr is available
        mergeAttributeTimestamps(path, { writable: 1 });
      }
    }

    if (declaration.pathSet != null && path.length > 1) {
      let minInstances: number, maxInstances: number;
      if (Array.isArray(declaration.pathSet)) {
        minInstances = declaration.pathSet[0];
        maxInstances = declaration.pathSet[1];
      } else {
        minInstances = maxInstances = declaration.pathSet;
      }

      let parent = path.parent!;

      const keys: Record<string, string> = {};
      if (path.segments[path.length - 1] instanceof Expression) {
        for (const [p, v] of device.expressionToAlias(
          path.segments[path.length - 1] as Expression,
        ))
          keys[p.toString()] = v as string;
      }

      if (!parent.wildcard && !parent.alias) {
        parent = sessionContext.deviceData.paths.add(parent.toString());
        if (!unpacked)
          unpacked = device.unpack(sessionContext.deviceData, path);

        // Ensure writable attr is available
        mergeAttributeTimestamps(parent, { writable: 1 });
        for (const u of unpacked) mergeAttributeTimestamps(u, { writable: 1 });

        processInstances(
          sessionContext,
          parent,
          unpacked,
          keys,
          minInstances,
          maxInstances,
          declaration.defer,
        );
      } else {
        const parentsUnpacked = device.unpack(
          sessionContext.deviceData,
          parent,
        );
        for (const par of parentsUnpacked) {
          const up = device.unpack(
            sessionContext.deviceData,
            par.concat(path.slice(-1)),
          );

          // Ensure writable attr is available
          mergeAttributeTimestamps(par, { writable: 1 });
          for (const u of up) mergeAttributeTimestamps(u, { writable: 1 });

          processInstances(
            sessionContext,
            par,
            up,
            keys,
            minInstances,
            maxInstances,
            declaration.defer,
          );
        }
      }
    }
  }

  return processDeclarations(
    sessionContext,
    allDeclareTimestamps,
    allDeclareAttributeTimestamps,
    allDeclareAttributeValues,
  );
}

// No RPC and no fault means the cycle has finished; callers then end it
export async function rpcRequest(
  sessionContext: SessionContext,
  _declarations: Declaration[] | null,
): Promise<{
  fault: Fault | null;
  rpcId: string | null;
  rpc: AcsRequest | null;
}> {
  // Fault the cycle that went over; recordFault needs its channels to blame
  if (
    deviceTooLarge(sessionContext.deviceData) &&
    Object.keys(sessionContext.channels).length
  ) {
    return {
      fault: {
        code: "device_too_large",
        message: "Device data would exceed CWMP_MAX_DEVICE_SIZE",
        timestamp: sessionContext.timestamp,
      },
      rpcId: null,
      rpc: null,
    };
  }

  if (sessionContext.rpcRequest != null) {
    return {
      fault: null,
      rpcId: generateRpcId(sessionContext),
      rpc: sessionContext.rpcRequest,
    };
  }

  if (
    !sessionContext.virtualParameters.length &&
    !sessionContext.declarations.length &&
    !_declarations?.length &&
    !sessionContext.provisions.length
  )
    return { fault: null, rpcId: null, rpc: null };

  if (
    sessionContext.declarations.length <=
    sessionContext.virtualParameters.length
  ) {
    const inception = sessionContext.declarations.length;
    const revision = sessionContext.revisions[inception] + 1;
    sessionContext.deviceData.timestamps.revision = revision;
    sessionContext.deviceData.attributes.revision = revision;

    const startRev = sessionContext.revisions[inception - 1] ?? 1;
    const endRev = sessionContext.revisions[inception];
    const {
      fault,
      clear: toClear,
      declare: decs,
      done: done,
      returnValue: ret,
    } = await (inception === 0
      ? runProvisions(
          sessionContext,
          sessionContext.provisions,
          startRev,
          endRev,
        )
      : runVirtualParameters(
          sessionContext,
          sessionContext.virtualParameters[inception - 1],
          startRev,
          endRev,
        ));

    if (fault) {
      fault.timestamp = sessionContext.timestamp;
      return { fault: fault, rpcId: null, rpc: null };
    }

    const cleared = toClear ?? [];
    const declares = decs ?? [];

    // Enforce max clear timestamp
    for (const c of cleared) {
      if (c[1] > sessionContext.timestamp) c[1] = sessionContext.timestamp;

      if (c[2]) {
        for (const [k, v] of Object.entries(c[2]) as [
          keyof AttributeTimestamps,
          number,
        ][])
          if (v > sessionContext.timestamp) c[2][k] = sessionContext.timestamp;
      }
    }

    sessionContext.declarations.push(declares);
    if (!sessionContext.provisionsRet) sessionContext.provisionsRet = [];
    sessionContext.provisionsRet[inception] = inception ? ret : done;

    for (const d of declares) {
      // Enforce max timestamp
      if (d.pathGet > sessionContext.timestamp)
        d.pathGet = sessionContext.timestamp;

      if (d.attrGet) {
        for (const [k, v] of Object.entries(d.attrGet) as [
          keyof AttributeTimestamps,
          number,
        ][]) {
          if (v > sessionContext.timestamp)
            d.attrGet[k] = sessionContext.timestamp;
        }
      }
    }

    for (const c of cleared)
      device.clear(sessionContext.deviceData, c[0], c[1], c[2], c[3]);

    return rpcRequest(sessionContext, _declarations);
  }

  if (_declarations?.length) {
    delete sessionContext.syncState;
    if (!sessionContext.declarations[0]) sessionContext.declarations[0] = [];
    sessionContext.declarations[0] =
      sessionContext.declarations[0].concat(_declarations);
    return rpcRequest(sessionContext, null);
  }

  if (sessionContext.rpcCount >= 255) {
    return {
      fault: {
        code: "too_many_rpcs",
        message: "Too many RPC requests",
        timestamp: sessionContext.timestamp,
      },
      rpcId: null,
      rpc: null,
    };
  }

  if (sessionContext.revisions.length >= 8) {
    return {
      fault: {
        code: "deeply_nested_vparams",
        message:
          "Virtual parameters are referencing other virtual parameters in a deeply nested manner",
        timestamp: sessionContext.timestamp,
      },
      rpcId: null,
      rpc: null,
    };
  }

  if (sessionContext.cycle >= 255) {
    return {
      fault: {
        code: "too_many_cycles",
        message: "Too many provision cycles",
        timestamp: sessionContext.timestamp,
      },
      rpcId: null,
      rpc: null,
    };
  }

  // Multiply by two because every iteration is two
  // phases: read and update
  const MAX_ITERATIONS =
    +localCache.getConfig(
      sessionContext.cacheSnapshot,
      "cwmp.maxCommitIterations",
      32,
      (e) => configContextCallback(sessionContext, e),
    ) * 2;

  if (sessionContext.iteration >= MAX_ITERATIONS * (sessionContext.cycle + 1)) {
    return {
      fault: {
        code: "too_many_commits",
        message: "Too many commit iterations",
        timestamp: sessionContext.timestamp,
      },
      rpcId: null,
      rpc: null,
    };
  }

  if (
    !(
      sessionContext.syncState &&
      sessionContext.syncState.virtualParameterDeclarations &&
      sessionContext.syncState.virtualParameterDeclarations.length >=
        sessionContext.declarations.length
    )
  ) {
    const inception =
      sessionContext.syncState &&
      sessionContext.syncState.virtualParameterDeclarations
        ? sessionContext.syncState.virtualParameterDeclarations.length
        : 0;

    // Fault alias paths that can't be expanded rather than match nothing
    for (const declaration of sessionContext.declarations[inception]) {
      if (!declaration.path.alias) continue;
      try {
        device.getAliasDeclarations(declaration.path, 0);
      } catch (err) {
        return {
          fault: {
            code: "invalid_path",
            message: `${(err as Error).message}: ${declaration.path.toString()}`,
            timestamp: sessionContext.timestamp,
          },
          rpcId: null,
          rpc: null,
        };
      }
    }

    // Avoid unnecessary increment of iteration when using vparams
    if (inception === sessionContext.declarations.length - 1)
      sessionContext.iteration += 2;

    let vpd = runDeclarations(
      sessionContext,
      sessionContext.declarations[inception],
    );
    const syncState = ensureSyncState(sessionContext);
    const timestamp = sessionContext.timestamp + sessionContext.iteration;

    let toClear: Clear[] | undefined;

    const allVirtualParameters = localCache.getVirtualParameters(
      sessionContext.cacheSnapshot,
    );

    vpd = vpd.filter((declaration) => {
      if (Object.keys(allVirtualParameters).length) {
        if (declaration[0].length === 1) {
          // Avoid setting on every inform as "exist" timestamp
          // is not saved in DB
          if (!sessionContext.deviceData.attributes.has(declaration[0])) {
            toClear = device.set(
              sessionContext.deviceData,
              declaration[0].toString(),
              timestamp,
              { object: [timestamp, 1], writable: [timestamp, 0] },
              toClear,
            );
          }

          return false;
        } else if (declaration[0].length === 2) {
          if (declaration[0].segments[1] === "*") {
            for (const k of Object.keys(allVirtualParameters)) {
              toClear = device.set(
                sessionContext.deviceData,
                `VirtualParameters.${k}`,
                timestamp,
                {
                  object: [timestamp, 0],
                },
                toClear,
              );
            }
            toClear = device.set(
              sessionContext.deviceData,
              declaration[0].toString(),
              timestamp,
              undefined,
              toClear,
            );
            return false;
          } else if (
            allVirtualParameters[declaration[0].segments[1] as string]
          ) {
            // Avoid setting on every inform as "exist" timestamp
            // is not saved in DB
            if (!sessionContext.deviceData.attributes.has(declaration[0])) {
              toClear = device.set(
                sessionContext.deviceData,
                declaration[0].toString(),
                timestamp,
                { object: [timestamp, 0] },
                toClear,
              );
            }

            return true;
          }
        }
      }

      for (const p of sessionContext.deviceData.paths.findCompat(
        declaration[0],
        false,
        true,
      )) {
        if (sessionContext.deviceData.attributes.has(p)) {
          if (!toClear) toClear = [];
          toClear.push([declaration[0], timestamp]);
          break;
        }
      }
      return false;
    });

    if (toClear) {
      for (const c of toClear)
        device.clear(sessionContext.deviceData, c[0], c[1], c[2], c[3]);
    }

    syncState.virtualParameterDeclarations[inception] = vpd;
    return rpcRequest(sessionContext, null);
  }

  // Set by the block above, which returns unless it already was
  const syncState = sessionContext.syncState!;

  const inception = sessionContext.declarations.length - 1;

  let provisions = generateGetVirtualParameterProvisions(
    sessionContext,
    syncState.virtualParameterDeclarations[inception],
  );

  if (!provisions) {
    sessionContext.rpcRequest =
      generateGetRpcRequest(sessionContext) ?? undefined;
    if (!sessionContext.rpcRequest) {
      // Only check after read stage is complete to minimize reprocessing of
      // declarations especially during initial discovery of data model
      if (sessionContext.deviceData.changes.has("prerequisite")) {
        delete sessionContext.syncState;
        device.clearTrackers(sessionContext.deviceData, "prerequisite");
        return rpcRequest(sessionContext, null);
      }

      let toClear: Clear[] | undefined;
      const timestamp = sessionContext.timestamp + sessionContext.iteration + 1;

      // Update tags
      for (const [p, v] of syncState.tags) {
        const c = sessionContext.deviceData.attributes.get(p);
        if (v && !c) {
          toClear = device.set(
            sessionContext.deviceData,
            p.toString(),
            timestamp,
            {
              object: [timestamp, 0],
              writable: [timestamp, 1],
              value: [timestamp, [true, "xsd:boolean"]],
            },
            toClear,
          );
        } else if (c && !v) {
          toClear = device.set(
            sessionContext.deviceData,
            p.toString(),
            timestamp,
            undefined,
            toClear,
          );
        }
      }

      // Downloads
      let index = 0;
      let indexInited = false;
      for (const instance of syncState.downloadsToCreate) {
        if (!indexInited) {
          indexInited = true;
          for (const p of sessionContext.deviceData.paths.findCompat(
            Path.parse("Downloads.*"),
            false,
            true,
          )) {
            if (
              +p.segments[1] > index &&
              sessionContext.deviceData.attributes.has(p)
            )
              index = +p.segments[1];
          }
        }

        ++index;

        toClear = device.set(
          sessionContext.deviceData,
          "Downloads",
          timestamp,
          { object: [timestamp, 1], writable: [timestamp, 1] },
          toClear,
        );

        toClear = device.set(
          sessionContext.deviceData,
          `Downloads.${index}`,
          timestamp,
          { object: [timestamp, 1], writable: [timestamp, 1] },
          toClear,
        );

        const params = {
          FileType: {
            writable: 1,
            value: [instance.FileType || "", "xsd:string"],
          },
          FileName: {
            writable: 1,
            value: [instance.FileName || "", "xsd:string"],
          },
          TargetFileName: {
            writable: 1,
            value: [instance.TargetFileName || "", "xsd:string"],
          },
          Download: {
            writable: 1,
            value: [instance.Download || 0, "xsd:dateTime"],
          },
          LastFileType: { writable: 0, value: ["", "xsd:string"] },
          LastFileName: { writable: 0, value: ["", "xsd:string"] },
          LastTargetFileName: { writable: 0, value: ["", "xsd:string"] },
          LastDownload: { writable: 0, value: [0, "xsd:dateTime"] },
          StartTime: { writable: 0, value: [0, "xsd:dateTime"] },
          CompleteTime: { writable: 0, value: [0, "xsd:dateTime"] },
        };

        for (const [k, v] of Object.entries(params)) {
          toClear = device.set(
            sessionContext.deviceData,
            `Downloads.${index}.${k}`,
            timestamp,
            {
              object: [timestamp, 0],
              writable: [timestamp, v.writable as 0 | 1],
              value: [
                timestamp,
                v.value as [string | number | boolean, string],
              ],
            },
            toClear,
          );
        }

        toClear = device.set(
          sessionContext.deviceData,
          `Downloads.${index}.*`,
          timestamp,
          undefined,
          toClear,
        );
      }

      syncState.downloadsToCreate.clear();

      for (const instance of syncState.downloadsToDelete) {
        toClear = device.set(
          sessionContext.deviceData,
          instance.toString(),
          timestamp,
          undefined,
          toClear,
        );
        for (const p of syncState.downloadsValues.keys()) {
          if (p.segments[1] === instance.segments[1])
            syncState.downloadsValues.delete(p);
        }
      }

      syncState.downloadsToDelete.clear();

      for (const [p, v] of syncState.downloadsValues) {
        const attrs = sessionContext.deviceData.attributes.get(p);
        if (attrs) {
          if (attrs.writable?.[1] && attrs.value) {
            const val = device.sanitizeParameterValue([
              v,
              attrs.value[1][1],
            ]) as [string | number | boolean, string];
            if (val[0] !== attrs.value[1][0]) {
              toClear = device.set(
                sessionContext.deviceData,
                p.toString(),
                timestamp,
                { value: [timestamp, val] },
                toClear,
              );
            }
          }
        }
      }

      // Uploads
      let upIdx = 0;
      let uploadIndexInit = false;
      for (const instance of syncState.uploadsToCreate) {
        if (!uploadIndexInit) {
          uploadIndexInit = true;
          for (const p of sessionContext.deviceData.paths.findCompat(
            Path.parse("Uploads.*"),
            false,
            true,
          )) {
            if (
              +p.segments[1] > upIdx &&
              sessionContext.deviceData.attributes.has(p)
            )
              upIdx = +p.segments[1];
          }
        }

        ++upIdx;

        toClear = device.set(
          sessionContext.deviceData,
          "Uploads",
          timestamp,
          { object: [timestamp, 1], writable: [timestamp, 1] },
          toClear,
        );

        toClear = device.set(
          sessionContext.deviceData,
          `Uploads.${upIdx}`,
          timestamp,
          { object: [timestamp, 1], writable: [timestamp, 1] },
          toClear,
        );

        const params = {
          FileType: {
            writable: 1,
            value: [instance.FileType || "", "xsd:string"],
          },
          FileName: {
            writable: 1,
            value: [instance.FileName || "", "xsd:string"],
          },
          Upload: {
            writable: 1,
            value: [instance.Upload || 0, "xsd:dateTime"],
          },
          LastFileType: { writable: 0, value: ["", "xsd:string"] },
          LastFileName: { writable: 0, value: ["", "xsd:string"] },
          LastUpload: { writable: 0, value: [0, "xsd:dateTime"] },
          StartTime: { writable: 0, value: [0, "xsd:dateTime"] },
          CompleteTime: { writable: 0, value: [0, "xsd:dateTime"] },
        };

        for (const [k, v] of Object.entries(params)) {
          toClear = device.set(
            sessionContext.deviceData,
            `Uploads.${upIdx}.${k}`,
            timestamp,
            {
              object: [timestamp, 0],
              writable: [timestamp, v.writable as 0 | 1],
              value: [
                timestamp,
                v.value as [string | number | boolean, string],
              ],
            },
            toClear,
          );
        }

        toClear = device.set(
          sessionContext.deviceData,
          `Uploads.${upIdx}.*`,
          timestamp,
          undefined,
          toClear,
        );
      }

      syncState.uploadsToCreate.clear();

      for (const instance of syncState.uploadsToDelete) {
        toClear = device.set(
          sessionContext.deviceData,
          instance.toString(),
          timestamp,
          undefined,
          toClear,
        );
        for (const p of syncState.uploadsValues.keys()) {
          if (p.segments[1] === instance.segments[1])
            syncState.uploadsValues.delete(p);
        }
      }

      syncState.uploadsToDelete.clear();

      for (const [p, v] of syncState.uploadsValues) {
        const attrs = sessionContext.deviceData.attributes.get(p);
        if (attrs) {
          if (attrs.writable && attrs.writable[1] && attrs.value) {
            const val = device.sanitizeParameterValue([
              v,
              attrs.value[1][1],
            ]) as [string | number | boolean, string];
            if (val[0] !== attrs.value[1][0]) {
              toClear = device.set(
                sessionContext.deviceData,
                p.toString(),
                timestamp,
                { value: [timestamp, val] },
                toClear,
              );
            }
          }
        }
      }

      if (toClear || sessionContext.deviceData.changes.has("prerequisite")) {
        if (toClear) {
          for (const c of toClear)
            device.clear(sessionContext.deviceData, c[0], c[1], c[2], c[3]);
        }
        return rpcRequest(sessionContext, null);
      }

      provisions = generateSetVirtualParameterProvisions(
        sessionContext,
        syncState.virtualParameterDeclarations[inception],
      );
      if (!provisions)
        sessionContext.rpcRequest =
          generateSetRpcRequest(sessionContext) ?? undefined;
    }
  }

  if (provisions) {
    sessionContext.virtualParameters.push(provisions);
    sessionContext.revisions.push(sessionContext.revisions[inception]);
    return rpcRequest(sessionContext, null);
  }

  if (sessionContext.rpcRequest) {
    return {
      fault: null,
      rpcId: generateRpcId(sessionContext),
      rpc: sessionContext.rpcRequest,
    };
  }

  ++sessionContext.revisions[inception];
  sessionContext.declarations.pop();
  syncState.virtualParameterDeclarations.pop();

  const ret = sessionContext.provisionsRet?.splice(inception)[0];
  if (!ret) return rpcRequest(sessionContext, null);

  // None left means the cycle has finished
  const vparams = sessionContext.virtualParameters.pop();
  if (!vparams) return { fault: null, rpcId: null, rpc: null };

  sessionContext.revisions.pop();
  const rev = sessionContext.revisions[sessionContext.revisions.length - 1];
  sessionContext.deviceData.timestamps.collapse(rev + 1);
  sessionContext.deviceData.attributes.collapse(rev + 1);
  sessionContext.deviceData.timestamps.revision = rev + 1;
  sessionContext.deviceData.attributes.revision = rev + 1;

  for (const k of Object.keys(sessionContext.extensionsCache)) {
    if (rev < Number(k.split(":", 1)[0]))
      delete sessionContext.extensionsCache[k];
  }

  const timestamp = sessionContext.timestamp + sessionContext.iteration;
  let toClear;
  for (const [i, vpu] of ret.entries()) {
    for (const [k, v] of Object.entries(vpu) as [keyof AttributeValues, any][])
      vpu[k] = [
        timestamp + ((vparams[i][2] as AttributeValues)[k] != null ? 1 : 0),
        v,
      ];

    toClear = device.set(
      sessionContext.deviceData,
      `VirtualParameters.${vparams[i][0]}`,
      timestamp,
      vpu,
      toClear,
    );
  }

  if (toClear) {
    for (const c of toClear)
      device.clear(sessionContext.deviceData, c[0], c[1], c[2], c[3]);
  }

  return rpcRequest(sessionContext, null);
}

function generateGetRpcRequest(
  sessionContext: SessionContext,
): GetParameterNames | GetParameterValues | GetParameterAttributes | null {
  const syncState = sessionContext.syncState;
  if (!syncState) return null;

  for (const path of syncState.refreshAttributes.exist) {
    let found = false;
    for (const p of sessionContext.deviceData.paths.findCompat(
      path,
      false,
      true,
      99,
    )) {
      if (
        syncState.refreshAttributes.value.has(p) ||
        syncState.refreshAttributes.object.has(p) ||
        syncState.refreshAttributes.writable.has(p) ||
        syncState.refreshAttributes.notification.has(p) ||
        syncState.refreshAttributes.accessList.has(p) ||
        syncState.gpn.has(p)
      ) {
        found = true;
        break;
      }
    }

    if (!found) {
      const parent = path.parent!;
      if (parent.length) {
        const p = sessionContext.deviceData.paths.add(parent.toString());
        syncState.gpn.add(p);
        const f = 1 << p.length;
        syncState.gpnPatterns.set(p, f | (syncState.gpnPatterns.get(p) ?? 0));
      } else {
        syncState.gpn.add(Path.root);
      }
    }
  }
  syncState.refreshAttributes.exist.clear();

  for (const path of syncState.refreshAttributes.object) {
    let found = false;
    for (const p of sessionContext.deviceData.paths.findCompat(
      path,
      false,
      true,
      99,
    )) {
      if (
        syncState.refreshAttributes.value.has(p) ||
        (p.length > path.length &&
          (syncState.refreshAttributes.object.has(p) ||
            syncState.refreshAttributes.writable.has(p) ||
            syncState.refreshAttributes.notification.has(p) ||
            syncState.refreshAttributes.accessList.has(p)))
      ) {
        found = true;
        break;
      }
    }

    if (!found) {
      const parent = path.parent!;
      if (parent.length) {
        const p = sessionContext.deviceData.paths.add(parent.toString());
        syncState.gpn.add(p);
        const f = 1 << p.length;
        syncState.gpnPatterns.set(p, f | (syncState.gpnPatterns.get(p) ?? 0));
      } else {
        syncState.gpn.add(Path.root);
      }
    }
  }
  syncState.refreshAttributes.object.clear();

  for (const path of syncState.refreshAttributes.writable) {
    const parent = path.parent!;
    if (parent.length) {
      const p = sessionContext.deviceData.paths.add(parent.toString());
      syncState.gpn.add(p);
      const f = 1 << p.length;
      syncState.gpnPatterns.set(p, f | (syncState.gpnPatterns.get(p) ?? 0));
    } else {
      syncState.gpn.add(Path.root);
    }
  }
  syncState.refreshAttributes.writable.clear();

  if (syncState.gpn.size) {
    const GPN_NEXT_LEVEL = localCache.getConfig(
      sessionContext.cacheSnapshot,
      "cwmp.gpnNextLevel",
      0,
      (e) => configContextCallback(sessionContext, e),
    ) as number;

    const paths = Array.from(syncState.gpn.keys()).sort(
      (a, b) => b.length - a.length,
    );
    let path = paths.pop();

    // Skip root GPN workaround
    if (path && !path.length) {
      const SKIP_ROOT_GPN = localCache.getConfig(
        sessionContext.cacheSnapshot,
        "cwmp.skipRootGpn",
        false,
        (e) => configContextCallback(sessionContext, e),
      );

      if (SKIP_ROOT_GPN) path = paths.pop();
    }

    while (
      path &&
      path.length &&
      !sessionContext.deviceData.attributes.has(path)
    ) {
      syncState.gpn.delete(path);
      path = paths.pop();
    }

    if (path) {
      let est = 0;
      if (path.length >= GPN_NEXT_LEVEL) {
        const patterns: [Path, number][] = [[path, 0]];
        for (const p of sessionContext.deviceData.paths.findCompat(
          path,
          true,
          false,
          99,
        )) {
          const v = syncState.gpnPatterns.get(p);
          if (v) patterns.push([p, (v >> path.length) << path.length]);
        }
        est = estimateGpnCount(patterns);
      }

      syncState.gpn.delete(path);

      const nextLevel = est < Math.pow(2, Math.max(0, 8 - path.length));

      if (!nextLevel) {
        if (!path.length) syncState.gpn.clear();
        else {
          const prefix = path.toString() + ".";
          for (const p of syncState.gpn)
            if (p.length && p.toString().startsWith(prefix))
              syncState.gpn.delete(p);
        }
      }

      return {
        name: "GetParameterNames",
        parameterPath: path.length ? path.toString() + "." : "",
        nextLevel: nextLevel,
      };
    }
  }

  if (syncState.refreshAttributes.value.size) {
    const GPV_BATCH_SIZE = localCache.getConfig(
      sessionContext.cacheSnapshot,
      "cwmp.gpvBatchSize",
      32,
      (e) => configContextCallback(sessionContext, e),
    ) as number;

    const parameterNames: string[] = [];
    for (const path of syncState.refreshAttributes.value) {
      syncState.refreshAttributes.value.delete(path);
      // Need to check in case param is deleted or changed to object
      const attrs = sessionContext.deviceData.attributes.get(path);
      if (attrs?.object?.[1] === 0) {
        parameterNames.push(path.toString());
        if (parameterNames.length >= GPV_BATCH_SIZE) break;
      }
    }

    if (parameterNames.length) {
      return {
        name: "GetParameterValues",
        parameterNames: parameterNames,
      };
    }
  }

  if (
    syncState.refreshAttributes.notification.size ||
    syncState.refreshAttributes.accessList.size
  ) {
    const GPV_BATCH_SIZE = localCache.getConfig(
      sessionContext.cacheSnapshot,
      "cwmp.gpvBatchSize",
      32,
      (e) => configContextCallback(sessionContext, e),
    ) as number;

    const parameterNames: string[] = [];
    for (const path of syncState.refreshAttributes.notification) {
      syncState.refreshAttributes.notification.delete(path);
      syncState.refreshAttributes.accessList.delete(path);
      // Need to check in case param is deleted
      const attrs = sessionContext.deviceData.attributes.get(path);
      if (attrs) {
        parameterNames.push(path.toString());
        if (parameterNames.length >= GPV_BATCH_SIZE) break;
      }
    }

    if (parameterNames.length < GPV_BATCH_SIZE) {
      for (const path of syncState.refreshAttributes.accessList) {
        syncState.refreshAttributes.accessList.delete(path);
        const attrs = sessionContext.deviceData.attributes.get(path);
        if (attrs) {
          parameterNames.push(path.toString());
          if (parameterNames.length >= GPV_BATCH_SIZE) break;
        }
      }
    }

    if (parameterNames.length) {
      return {
        name: "GetParameterAttributes",
        parameterNames: parameterNames,
      };
    }
  }

  return null;
}

function compareAccessLists(list1: string[], list2: string[]): boolean {
  if (list1.length !== list2.length) return false;
  for (const [i, v] of list1.entries()) if (v !== list2[i]) return false;
  return true;
}

function generateSetRpcRequest(
  sessionContext: SessionContext,
):
  | ((
      | SetParameterValues
      | SetParameterAttributes
      | AddObject
      | DeleteObject
      | FactoryReset
      | Reboot
      | Download
      | Upload
    ) & { next?: string })
  | null {
  const syncState = sessionContext.syncState;
  if (!syncState) return null;

  const deviceData = sessionContext.deviceData;

  const SKIP_WRITABLE_CHECK = localCache.getConfig(
    sessionContext.cacheSnapshot,
    "cwmp.skipWritableCheck",
    false,
    (e) => configContextCallback(sessionContext, e),
  );

  const canWrite = (attrs: Attributes): boolean =>
    !!SKIP_WRITABLE_CHECK || (!!attrs.writable && !!attrs.writable[1]);

  // Delete instance
  for (const instances of syncState.instancesToDelete.values()) {
    for (const instance of instances) {
      const attrs = sessionContext.deviceData.attributes.get(instance);
      if (attrs && canWrite(attrs)) {
        instances.delete(instance);
        return {
          name: "DeleteObject",
          objectName: instance.toString() + ".",
        };
      }
    }
  }

  // Create instance
  for (const [param, instances] of syncState.instancesToCreate) {
    const attrs = sessionContext.deviceData.attributes.get(param);
    if (attrs && canWrite(attrs)) {
      for (const instance of instances.values()) {
        instances.delete(instance);
        const instanceValues: Record<string, string> = {};
        let keyLength = 0;
        for (const [k, v] of Object.entries(instance)) {
          const p = Path.parse(k);
          // Keys go to the CPE as parameter names after AddObject
          if (p.alias || p.wildcard || p.attrLength) continue;
          instanceValues[k] = v;
          keyLength = Math.max(keyLength, p.length);
        }
        // The new instance or its keys would be too long to store
        if (param.length + 1 + keyLength > MAX_PARAM_LENGTH) {
          logger.accessWarn({
            sessionContext: sessionContext,
            message: "Cannot add instance, path too long",
            parameter: param.toString(),
          });
          continue;
        }
        return {
          name: "AddObject",
          objectName: param.toString() + ".",
          instanceValues: instanceValues,
          next: "getInstanceKeys",
        };
      }
    }
  }

  // Set values
  const GPV_BATCH_SIZE = localCache.getConfig(
    sessionContext.cacheSnapshot,
    "cwmp.gpvBatchSize",
    32,
    (e) => configContextCallback(sessionContext, e),
  ) as number;

  const DATETIME_MILLISECONDS = localCache.getConfig(
    sessionContext.cacheSnapshot,
    "cwmp.datetimeMilliseconds",
    true,
    (e) => configContextCallback(sessionContext, e),
  );

  const BOOLEAN_LITERAL = localCache.getConfig(
    sessionContext.cacheSnapshot,
    "cwmp.booleanLiteral",
    true,
    (e) => configContextCallback(sessionContext, e),
  );

  const parameterValues: [string, string | number | boolean, string][] = [];
  for (const [k, v] of syncState.spv) {
    syncState.spv.delete(k);
    const attrs = sessionContext.deviceData.attributes.get(k);
    if (!attrs) continue;
    const curVal = attrs.value?.[1];
    if (curVal && canWrite(attrs)) {
      const val = v.slice() as [string | number | boolean, string];
      if (!val[1]) val[1] = curVal[1];
      device.sanitizeParameterValue(val);

      // Strip milliseconds
      if (
        val[1] === "xsd:dateTime" &&
        !DATETIME_MILLISECONDS &&
        typeof val[0] === "number"
      )
        val[0] -= val[0] % 1000;

      if (val[0] !== curVal[0] || val[1] !== curVal[1])
        parameterValues.push([k.toString(), val[0], val[1]]);

      if (parameterValues.length >= GPV_BATCH_SIZE) break;
    }
  }

  if (parameterValues.length) {
    return {
      name: "SetParameterValues",
      parameterList: parameterValues,
      DATETIME_MILLISECONDS: DATETIME_MILLISECONDS,
      BOOLEAN_LITERAL: BOOLEAN_LITERAL,
    };
  }

  // Set attributes
  const parameterAttributes: [string, number | null, string[] | null][] = [];
  for (const [k, v] of syncState.spa) {
    syncState.spa.delete(k);
    const attrs = sessionContext.deviceData.attributes.get(k);
    if (!attrs) continue;

    if (
      v.notification != null &&
      (!attrs.notification || v.notification === attrs.notification[1])
    )
      v.notification = null;

    if (
      v.accessList != null &&
      (!attrs.accessList ||
        compareAccessLists(v.accessList, attrs.accessList[1]))
    )
      v.accessList = null;

    if (v.notification != null || v.accessList != null)
      parameterAttributes.push([k.toString(), v.notification, v.accessList]);

    if (parameterAttributes.length >= GPV_BATCH_SIZE) break;
  }

  if (parameterAttributes.length) {
    return {
      name: "SetParameterAttributes",
      parameterList: parameterAttributes,
    };
  }

  // Downloads
  for (const [p, t] of syncState.downloadsDownload) {
    if (!(t > 0 && t <= sessionContext.timestamp)) continue;
    const attrs = deviceData.attributes.get(p);
    const t2 = attrs?.value?.[1]?.[0] as number;
    if (!(t <= t2)) {
      const base = p.parent!.toString();
      const fileTypePath = deviceData.paths.get(`${base}.FileType`);
      const fileNamePath = deviceData.paths.get(`${base}.FileName`);
      const targetFileNamePath = deviceData.paths.get(`${base}.TargetFileName`);
      const fileTypeAttrs = fileTypePath
        ? deviceData.attributes.get(fileTypePath)
        : undefined;
      const fileNameAttrs = fileNamePath
        ? deviceData.attributes.get(fileNamePath)
        : undefined;
      const targetFileNameAttrs = targetFileNamePath
        ? deviceData.attributes.get(targetFileNamePath)
        : undefined;

      return {
        name: "Download",
        commandKey: generateRpcId(sessionContext),
        instance: p.segments[1] as string,
        fileType: fileTypeAttrs?.value?.[1][0] as string,
        fileName: fileNameAttrs?.value?.[1][0] as string,
        targetFileName: targetFileNameAttrs?.value?.[1][0] as string,
      };
    }
  }

  // Uploads
  for (const [p, t] of syncState.uploadsUpload) {
    if (!(t > 0 && t <= sessionContext.timestamp)) continue;
    const attrs = deviceData.attributes.get(p);
    const t2 = attrs?.value?.[1]?.[0] as number;
    if (!(t <= t2)) {
      const base = p.parent!.toString();
      const fileTypePath = deviceData.paths.get(`${base}.FileType`);
      const fileNamePath = deviceData.paths.get(`${base}.FileName`);
      const fileTypeAttrs = fileTypePath
        ? deviceData.attributes.get(fileTypePath)
        : undefined;
      const fileNameAttrs = fileNamePath
        ? deviceData.attributes.get(fileNamePath)
        : undefined;
      return {
        name: "Upload",
        commandKey: generateRpcId(sessionContext),
        instance: p.segments[1] as string,
        fileType: fileTypeAttrs?.value?.[1][0] as string,
        fileName:
          sessionContext.deviceId +
          "/" +
          (fileNameAttrs?.value?.[1][0] as string),
        // Defer upload past session end; the fs PUT gate rejects
        // same-session uploads as operations are persisted at endSession
        delaySeconds: 1,
      };
    }
  }

  // Reboot
  if (syncState.reboot > 0 && syncState.reboot <= sessionContext.timestamp) {
    const p = sessionContext.deviceData.paths.get("Reboot");
    const attrs = p ? sessionContext.deviceData.attributes.get(p) : null;
    const t = attrs?.value?.[1][0] as number;
    if (!(t >= syncState.reboot)) {
      syncState.reboot = 0;
      return { name: "Reboot" };
    }
  }

  // Factory reset
  if (
    syncState.factoryReset > 0 &&
    syncState.factoryReset <= sessionContext.timestamp
  ) {
    const p = sessionContext.deviceData.paths.get("FactoryReset");
    const attrs = p ? sessionContext.deviceData.attributes.get(p) : null;
    const t = attrs?.value?.[1][0] as number;
    if (!(t >= syncState.factoryReset)) {
      syncState.factoryReset = 0;
      return { name: "FactoryReset" };
    }
  }

  return null;
}

function generateGetVirtualParameterProvisions(
  sessionContext: SessionContext,
  virtualParameterDeclarations: VirtualParameterDeclaration[],
):
  | [
      string,
      AttributeTimestamps,
      AttributeValues,
      AttributeTimestamps,
      AttributeValues,
    ][]
  | null {
  let provisions:
    | [
        string,
        AttributeTimestamps,
        AttributeValues,
        AttributeTimestamps,
        AttributeValues,
      ][]
    | null = null;
  if (virtualParameterDeclarations) {
    for (const declaration of virtualParameterDeclarations) {
      if (declaration[1]) {
        const currentTimestamps: AttributeTimestamps = {};
        const currentValues: AttributeValues = {};
        const dec: AttributeTimestamps = {};
        const attrs =
          sessionContext.deviceData.attributes.get(declaration[0]) || {};

        for (const [k, v] of Object.entries(declaration[1])) {
          if (k !== "value" && k !== "writable") continue;
          const attr = attrs[k as "value" | "writable"];
          if (!attr || v > attr[0]) dec[k] = v;
        }

        for (const [k, v] of Object.entries(attrs) as [
          keyof Attributes,
          any,
        ][]) {
          currentTimestamps[k] = v[0];
          (currentValues as Record<string, unknown>)[k] = v[1];
        }

        if (Object.keys(dec).length) {
          if (!provisions) provisions = [];
          provisions.push([
            declaration[0].segments[1] as string,
            dec,
            {},
            currentTimestamps,
            currentValues,
          ]);
        }
      }
    }
  }
  return provisions;
}

function generateSetVirtualParameterProvisions(
  sessionContext: SessionContext,
  virtualParameterDeclarations: VirtualParameterDeclaration[],
):
  | [
      string,
      AttributeTimestamps,
      AttributeValues,
      AttributeTimestamps,
      AttributeValues,
    ][]
  | null {
  let provisions:
    | [
        string,
        AttributeTimestamps,
        AttributeValues,
        AttributeTimestamps,
        AttributeValues,
      ][]
    | null = null;
  if (virtualParameterDeclarations) {
    for (const declaration of virtualParameterDeclarations) {
      if (declaration[2]?.value != null) {
        const attrs = sessionContext.deviceData.attributes.get(declaration[0]);
        if (
          attrs &&
          attrs.writable &&
          attrs.writable[1] &&
          attrs.value &&
          attrs.value[1] != null
        ) {
          const val = declaration[2].value.slice() as [
            string | number | boolean,
            string,
          ];
          if (val[1] == null) val[1] = attrs.value[1][1];

          device.sanitizeParameterValue(val);

          if (val[0] !== attrs.value[1][0] || val[1] !== attrs.value[1][1]) {
            if (!provisions) provisions = [];
            const currentTimestamps: AttributeTimestamps = {};
            const currentValues: AttributeValues = {};
            for (const [k, v] of Object.entries(attrs) as [
              keyof Attributes,
              any,
            ][]) {
              currentTimestamps[k] = v[0];
              (currentValues as Record<string, unknown>)[k] = v[1];
            }

            provisions.push([
              declaration[0].segments[1] as string,
              {},
              { value: val },
              currentTimestamps,
              currentValues,
            ]);
          }
        }
      }
    }
  }

  return provisions;
}

function processDeclarations(
  sessionContext: SessionContext,
  allDeclareTimestamps: Map<Path, number>,
  allDeclareAttributeTimestamps: Map<Path, AttributeTimestamps>,
  allDeclareAttributeValues: Map<Path, AttributeValues>,
): VirtualParameterDeclaration[] {
  const deviceData = sessionContext.deviceData;
  const syncState = ensureSyncState(sessionContext);

  const paths = deviceData.paths.findCompat(Path.root, false, true, 99);
  paths.sort((a, b): number =>
    a.wildcard === b.wildcard
      ? a.length - b.length
      : (a.wildcard >>> 0) - (b.wildcard >>> 0),
  );

  const virtualParameterDeclarations = [] as VirtualParameterDeclaration[];

  function func(
    leafParam: Path,
    leafIsObject: number,
    leafTimestamp: number,
    _paths: Path[],
  ): void {
    const currentPath = _paths[0];
    const children = new Map<string, Path[]>();
    let declareTimestamp = 0;
    let declareAttributeTimestamps;
    let declareAttributeValues;

    let currentTimestamp = 0;
    let currentAttributes;
    if (currentPath.wildcard === 0)
      currentAttributes = deviceData.attributes.get(currentPath);

    for (const path of _paths) {
      if (path.length > currentPath.length) {
        const fragment = path.segments[currentPath.length] as string;
        let child = children.get(fragment);
        if (!child) {
          if (path.length > currentPath.length + 1) {
            // This is to ensure we don't descend more than one step at a time
            const p = path.slice(0, currentPath.length + 1);
            child = [p];
          } else {
            child = [];
          }
          children.set(fragment, child);
        }
        child.push(path);
        continue;
      }

      currentTimestamp = Math.max(
        currentTimestamp,
        deviceData.timestamps.get(path) || 0,
      );
      declareTimestamp = Math.max(
        declareTimestamp,
        allDeclareTimestamps.get(path) || 0,
      );

      if (currentPath.wildcard === 0) {
        const attrs = allDeclareAttributeTimestamps.get(path);
        if (attrs) {
          if (declareAttributeTimestamps) {
            const merged: AttributeTimestamps = Object.assign(
              {},
              declareAttributeTimestamps,
            );
            for (const [k, v] of Object.entries(attrs) as [
              keyof AttributeTimestamps,
              number,
            ][]) {
              merged[k] = Math.max(v, merged[k] || 0);
            }
            declareAttributeTimestamps = merged;
          } else {
            declareAttributeTimestamps = attrs;
          }
        }

        declareAttributeValues =
          allDeclareAttributeValues.get(path) || declareAttributeValues;
      }
    }

    if (currentAttributes) {
      leafParam = currentPath;
      const obj = currentAttributes.object;
      leafIsObject = obj?.[1] ?? 0;
      // Possible V8 bug causes null === 0
      if (obj && leafIsObject === 0)
        leafTimestamp = Math.max(leafTimestamp, obj[0]);
    } else {
      leafTimestamp = Math.max(leafTimestamp, currentTimestamp);
    }

    switch (
      currentPath.segments[0] !== "*"
        ? currentPath.segments[0]
        : leafParam.segments[0]
    ) {
      case "Reboot":
        if (currentPath.length === 1) {
          if (declareAttributeValues?.value)
            syncState.reboot = +new Date(
              declareAttributeValues.value[0] as string | number,
            );
        }
        break;
      case "FactoryReset":
        if (currentPath.length === 1) {
          if (declareAttributeValues?.value)
            syncState.factoryReset = +new Date(
              declareAttributeValues.value[0] as string | number,
            );
        }
        break;
      case "Tags":
        if (
          currentPath.length === 2 &&
          currentPath.wildcard === 0 &&
          declareAttributeValues &&
          declareAttributeValues.value
        ) {
          syncState.tags.set(
            currentPath,
            device.sanitizeParameterValue([
              declareAttributeValues.value[0],
              "xsd:boolean",
            ])[0] as boolean,
          );
        }

        break;
      case "Events":
      case "DeviceID":
        // Do nothing
        break;
      case "Downloads":
        if (
          currentPath.length === 3 &&
          currentPath.wildcard === 0 &&
          declareAttributeValues &&
          declareAttributeValues.value
        ) {
          if (currentPath.segments[2] === "Download") {
            syncState.downloadsDownload.set(
              currentPath,
              declareAttributeValues.value[0] as number,
            );
          } else {
            syncState.downloadsValues.set(
              currentPath,
              declareAttributeValues.value[0] as string | number,
            );
          }
        }
        break;

      case "Uploads":
        if (
          currentPath.length === 3 &&
          currentPath.wildcard === 0 &&
          declareAttributeValues &&
          declareAttributeValues.value
        ) {
          if (currentPath.segments[2] === "Upload") {
            syncState.uploadsUpload.set(
              currentPath,
              declareAttributeValues.value[0] as number,
            );
          } else {
            syncState.uploadsValues.set(
              currentPath,
              declareAttributeValues.value[0] as string | number,
            );
          }
        }
        break;
      case "VirtualParameters":
        if (currentPath.length <= 2) {
          let d: VirtualParameterDeclaration | undefined;
          if (!(declareTimestamp <= currentTimestamp))
            d = [currentPath] as unknown as VirtualParameterDeclaration;

          if (currentPath.wildcard === 0) {
            if (declareAttributeTimestamps) {
              for (const [attrName, attrTimestamp] of Object.entries(
                declareAttributeTimestamps,
              ) as [keyof Attributes, number][]) {
                if (
                  !(
                    currentAttributes &&
                    currentAttributes[attrName] &&
                    attrTimestamp <= currentAttributes[attrName][0]
                  )
                ) {
                  if (!d)
                    d = [currentPath] as unknown as VirtualParameterDeclaration;
                  if (!d[1]) d[1] = {};
                  d[1][attrName] = attrTimestamp;
                }
              }
            }

            if (declareAttributeValues) {
              if (!d)
                d = [currentPath] as unknown as VirtualParameterDeclaration;
              d[2] = declareAttributeValues;
            }
          }

          if (d) virtualParameterDeclarations.push(d);
        }
        break;
      default:
        if (
          declareTimestamp > currentTimestamp &&
          declareTimestamp > leafTimestamp
        ) {
          if (currentPath === leafParam) {
            syncState.refreshAttributes.exist.add(leafParam);
          } else if (leafIsObject) {
            syncState.gpn.add(leafParam);
            if (leafTimestamp > 0) {
              const f = 1 << leafParam.length;
              syncState.gpnPatterns.set(
                leafParam,
                f | (syncState.gpnPatterns.get(leafParam) ?? 0),
              );
            } else {
              const f =
                (-1 << leafParam.length) & (-1 >>> (32 - currentPath.length));
              syncState.gpnPatterns.set(
                currentPath,
                f | (syncState.gpnPatterns.get(currentPath) ?? 0),
              );
            }
          } else {
            syncState.refreshAttributes.object.add(leafParam);
          }
        }

        if (currentAttributes) {
          if (declareAttributeTimestamps) {
            for (const [attrName, attrTimestamp] of Object.entries(
              declareAttributeTimestamps,
            ) as [keyof Attributes, number][]) {
              if (
                !(
                  currentAttributes[attrName] &&
                  attrTimestamp <= currentAttributes[attrName][0]
                )
              ) {
                if (attrName === "value") {
                  if (
                    !(
                      currentAttributes.object &&
                      currentAttributes.object[1] != null
                    )
                  )
                    syncState.refreshAttributes.object.add(currentPath);
                  else if (currentAttributes.object[1] === 0)
                    syncState.refreshAttributes.value.add(currentPath);
                } else if (attrName in syncState.refreshAttributes) {
                  syncState.refreshAttributes[attrName].add(currentPath);
                }
              }
            }
          }
          if (declareAttributeValues) {
            if (declareAttributeValues.value != null)
              syncState.spv.set(
                currentPath,
                declareAttributeValues.value as [
                  string | number | boolean,
                  string,
                ],
              );

            if (declareAttributeValues.notification != null) {
              const spa = syncState.spa.get(currentPath);
              if (spa) {
                spa.notification = declareAttributeValues.notification;
              } else {
                syncState.spa.set(currentPath, {
                  notification: declareAttributeValues.notification,
                  accessList: null,
                });
              }
            }

            if (declareAttributeValues.accessList != null) {
              const spa = syncState.spa.get(currentPath);
              if (spa) {
                spa.accessList = declareAttributeValues.accessList;
              } else {
                syncState.spa.set(currentPath, {
                  notification: null,
                  accessList: declareAttributeValues.accessList,
                });
              }
            }
          }
        }
    }

    for (let [fragment, child] of children) {
      // This fine expression avoids duplicate visits, don't ask.
      if (
        ((currentPath.wildcard ^ child[0].wildcard) &
          ((1 << currentPath.length) - 1)) >>
          leafParam.length ===
        0
      ) {
        if (fragment !== "*") {
          const wildcardChild = children.get("*");
          if (wildcardChild) child = child.concat(wildcardChild);
        }
        func(leafParam, leafIsObject, leafTimestamp, child);
      }
    }
  }

  if (
    allDeclareTimestamps.size ||
    allDeclareAttributeTimestamps.size ||
    allDeclareAttributeValues.size
  )
    func(Path.root, 1, 0, [Path.root, ...paths]);

  return virtualParameterDeclarations;
}

function processInstances(
  sessionContext: SessionContext,
  parent: Path,
  parameters: Path[],
  keys: Record<string, string>,
  minInstances: number,
  maxInstances: number,
  defer: boolean,
): void {
  parent = sessionContext.deviceData.paths.add(parent.toString());
  const syncState = ensureSyncState(sessionContext);
  let instancesToCreate: InstanceSet;
  let instancesToDelete: Set<Path>;
  if (parent.segments[0] === "Downloads") {
    if (parent.length !== 1) return;
    instancesToDelete = syncState.downloadsToDelete;
    instancesToCreate = syncState.downloadsToCreate;
  } else if (parent.segments[0] === "Uploads") {
    if (parent.length !== 1) return;
    instancesToDelete = syncState.uploadsToDelete;
    instancesToCreate = syncState.uploadsToCreate;
  } else {
    let existingDelete = syncState.instancesToDelete.get(parent);
    if (existingDelete == null) {
      existingDelete = new Set();
      syncState.instancesToDelete.set(parent, existingDelete);
    }
    instancesToDelete = existingDelete;

    let existingCreate = syncState.instancesToCreate.get(parent);
    if (existingCreate == null) {
      existingCreate = new InstanceSet();
      syncState.instancesToCreate.set(parent, existingCreate);
    }
    instancesToCreate = existingCreate;
  }

  if (defer && instancesToCreate.size === 0 && instancesToDelete.size === 0)
    return;

  let counter = 0;
  for (const p of parameters) {
    ++counter;
    if (counter > maxInstances) instancesToDelete.add(p);
    else if (counter <= minInstances) instancesToDelete.delete(p);
  }

  // Key is null if deleting a particular instance rather than use alias
  if (!keys) return;

  for (const inst of instancesToCreate.superset(keys)) {
    ++counter;
    if (counter > maxInstances) instancesToCreate.delete(inst);
  }

  for (const inst of instancesToCreate.subset(keys)) {
    ++counter;
    if (counter <= minInstances) {
      instancesToCreate.delete(inst);
      instancesToCreate.add(JSON.parse(JSON.stringify(keys)));
    }
  }

  while (counter < minInstances) {
    ++counter;
    instancesToCreate.add(JSON.parse(JSON.stringify(keys)));
  }
}

export async function rpcResponse(
  sessionContext: SessionContext,
  id: string,
  _rpcRes: CpeResponse,
): Promise<Fault | null> {
  function invalidResponse(message: string): Fault {
    return {
      code: "invalid_response",
      message: message,
    };
  }

  if (id !== generateRpcId(sessionContext))
    return invalidResponse("Request ID not recognized");

  ++sessionContext.rpcCount;

  const rpcRes = _rpcRes;
  const rpcReq = sessionContext.rpcRequest as
    | (AcsRequest & { next?: string })
    | undefined;
  if (!rpcReq) return invalidResponse("No outstanding request");

  if (!rpcReq.next) {
    sessionContext.rpcRequest = undefined;
  } else if (rpcReq.next === "getInstanceKeys") {
    if (rpcRes.name !== "AddObjectResponse")
      return invalidResponse("Response name does not match request name");
    const parameterNames = [];
    const instanceValues: Record<string, string> = {};
    const req = rpcReq as AddObject;
    for (const [k, v] of Object.entries(req.instanceValues)) {
      const n = `${req.objectName}${rpcRes.instanceNumber}.${k}`;
      parameterNames.push(n);
      instanceValues[n] = v;
    }

    if (!parameterNames.length) {
      sessionContext.rpcRequest = undefined;
    } else {
      const r: GetParameterValues & {
        next: "setInstanceKeys";
        instanceValues: Record<string, string>;
      } = {
        name: "GetParameterValues",
        parameterNames: parameterNames,
        next: "setInstanceKeys",
        instanceValues: instanceValues,
      };
      sessionContext.rpcRequest = r;
    }
  } else if (rpcReq.next === "setInstanceKeys") {
    if (rpcRes.name !== "GetParameterValuesResponse")
      return invalidResponse("Response name does not match request name");
    const req = rpcReq as GetParameterValues & {
      instanceValues: Record<string, string>;
    };
    const parameterList: [string, string | number | boolean, string][] = [];
    for (const p of rpcRes.parameterList) {
      if (!Object.hasOwn(req.instanceValues, p[0].toString())) continue;
      if (p[1] !== req.instanceValues[p[0].toString()]) {
        const v = device.sanitizeParameterValue([
          req.instanceValues[p[0].toString()],
          p[2] as string,
        ]);
        if (v[0] != null) parameterList.push([p[0].toString(), v[0], v[1]]);
      }
    }

    if (!parameterList.length) {
      sessionContext.rpcRequest = undefined;
    } else {
      const DATETIME_MILLISECONDS = localCache.getConfig(
        sessionContext.cacheSnapshot,
        "cwmp.datetimeMilliseconds",
        true,
        (e) => configContextCallback(sessionContext, e),
      );

      const BOOLEAN_LITERAL = localCache.getConfig(
        sessionContext.cacheSnapshot,
        "cwmp.booleanLiteral",
        true,
        (e) => configContextCallback(sessionContext, e),
      );

      const r: SetParameterValues = {
        name: "SetParameterValues",
        parameterList: parameterList,
        DATETIME_MILLISECONDS: DATETIME_MILLISECONDS,
        BOOLEAN_LITERAL: BOOLEAN_LITERAL,
      };
      sessionContext.rpcRequest = r;
    }
  }

  const timestamp = sessionContext.timestamp + sessionContext.iteration;

  const revision =
    sessionContext.revisions[sessionContext.revisions.length - 1] + 1;
  sessionContext.deviceData.timestamps.revision = revision;
  sessionContext.deviceData.attributes.revision = revision;

  let toClear: Clear[] | undefined;

  if (rpcRes.name === "GetParameterValuesResponse") {
    if (rpcReq.name !== "GetParameterValues")
      return invalidResponse("Response name does not match request name");

    const requested = new Set(rpcReq.parameterNames);

    for (const [path, value, type] of rpcRes.parameterList) {
      if (!requested.delete(path.toString())) {
        logger.accessWarn({
          sessionContext: sessionContext,
          message: "Unexpected parameter in response",
          parameter: path.toString(),
        });
        continue;
      }
      toClear = device.set(
        sessionContext.deviceData,
        path.toString(),
        timestamp,
        {
          object: [timestamp, 0],
          value: [timestamp, [value, type]],
        },
        toClear,
      );
    }

    if (requested.size) {
      for (const p of requested) {
        logger.accessWarn({
          sessionContext: sessionContext,
          message: "Missing parameter in response",
          parameter: p,
        });
        toClear = device.set(
          sessionContext.deviceData,
          p,
          timestamp,
          {
            object: [timestamp, 0],
            value: [timestamp, ["", "xsd:string"]],
          },
          toClear,
        );
      }
    }
  } else if (rpcRes.name === "GetParameterAttributesResponse") {
    if (rpcReq.name !== "GetParameterAttributes")
      return invalidResponse("Response name does not match request name");

    const requested = new Set(rpcReq.parameterNames);

    for (const [path, notification, accessList] of rpcRes.parameterList) {
      if (!requested.delete(path.toString())) {
        logger.accessWarn({
          sessionContext: sessionContext,
          message: "Unexpected parameter in response",
          parameter: path.toString(),
        });
        continue;
      }
      toClear = device.set(
        sessionContext.deviceData,
        path.toString(),
        timestamp,
        {
          notification: [timestamp, notification],
          accessList: [timestamp, accessList],
        },
        toClear,
      );
    }

    if (requested.size) {
      for (const p of requested) {
        logger.accessWarn({
          sessionContext: sessionContext,
          message: "Missing parameter in response",
          parameter: p,
        });
        toClear = device.set(
          sessionContext.deviceData,
          p,
          timestamp,
          {
            notification: [timestamp, 0],
            accessList: [timestamp, []],
          },
          toClear,
        );
      }
    }
  } else if (rpcRes.name === "GetParameterNamesResponse") {
    if (rpcReq.name !== "GetParameterNames")
      return invalidResponse("Response name does not match request name");

    let root: Path;
    if (!rpcReq.parameterPath) root = Path.root;
    else if (rpcReq.parameterPath.endsWith("."))
      root = Path.parse(rpcReq.parameterPath.slice(0, -1));
    else root = Path.parse(rpcReq.parameterPath);

    // Sort to help fill in missing params
    rpcRes.parameterList.sort((a, b) => {
      const pa = a[0];
      const pb = b[0];
      const l = Math.min(pa.length, pb.length);
      for (let i = 0; i < l; ++i) {
        if (pa.segments[i] > pb.segments[i]) return 1;
        if (pa.segments[i] < pb.segments[i]) return -1;
      }
      return pa.length - pb.length;
    });

    // Fill in missing unreported parent params
    for (let idx = 1; idx < rpcRes.parameterList.length; ++idx) {
      const prev = rpcRes.parameterList[idx - 1][0];
      const cur = rpcRes.parameterList[idx][0];
      let offset = 0;
      for (let i = cur.length - 2; i >= 0; --i) {
        if (i < prev.length && prev.segments[i] === cur.segments[i]) {
          // Set object to true in case CPE didn't indicate that it's an object
          if (i === prev.length - 1) rpcRes.parameterList[idx - 1][1] = true;
          break;
        }
        // TODO consider showing a warning
        rpcRes.parameterList.splice(idx, 0, [cur.slice(0, i + 1), true, true]);
        ++offset;
      }
      idx += offset;
    }

    if (!root.length) {
      for (const n of RESERVED_ROOTS) {
        const p = sessionContext.deviceData.paths.get(n);
        if (p && sessionContext.deviceData.attributes.has(p))
          sessionContext.deviceData.timestamps.set(p, timestamp);
      }
    }

    const wildcardPath = Path.parse("*");
    const wildcardParams: Path[] = [root.concat(wildcardPath)];

    for (const [path, object, writable] of rpcRes.parameterList) {
      if (
        isReservedPath(path) ||
        (!path.toString().startsWith(rpcReq.parameterPath) &&
          !(
            `${path.toString()}.` === rpcReq.parameterPath && !rpcReq.nextLevel
          ))
      ) {
        logger.accessWarn({
          sessionContext: sessionContext,
          message: "Unexpected parameter in response",
          parameter: path.toString(),
        });
        continue;
      }
      if (object && !rpcReq.nextLevel)
        wildcardParams.push(path.concat(wildcardPath));

      toClear = device.set(
        sessionContext.deviceData,
        path.toString(),
        timestamp,
        {
          object: [timestamp, object ? 1 : 0],
          writable: [timestamp, writable ? 1 : 0],
        },
        toClear,
      );
    }

    for (const path of wildcardParams) {
      toClear = device.set(
        sessionContext.deviceData,
        path.toString(),
        timestamp,
        undefined,
        toClear,
      );
    }
  } else if (rpcRes.name === "SetParameterValuesResponse") {
    if (rpcReq.name !== "SetParameterValues")
      return invalidResponse("Response name does not match request name");

    for (const p of rpcReq.parameterList) {
      toClear = device.set(
        sessionContext.deviceData,
        p[0],
        timestamp + 1,
        {
          object: [timestamp + 1, 0],
          value: [
            timestamp + 1,
            p.slice(1) as [string | number | boolean, string],
          ],
        },
        toClear,
      );
    }
  } else if (rpcRes.name === "SetParameterAttributesResponse") {
    if (rpcReq.name !== "SetParameterAttributes")
      return invalidResponse("Response name does not match request name");

    for (const p of rpcReq.parameterList) {
      let attrs: Attributes | undefined;

      if (p[1] != null && p[2] != null) {
        attrs = {
          notification: [timestamp + 1, p[1]],
          accessList: [timestamp + 1, p[2]],
        };
      } else if (p[1] != null) {
        attrs = {
          notification: [timestamp + 1, p[1]],
        };
      } else if (p[2] != null) {
        attrs = {
          accessList: [timestamp + 1, p[2]],
        };
      }

      toClear = device.set(
        sessionContext.deviceData,
        p[0],
        timestamp + 1,
        attrs,
        toClear,
      );
    }
  } else if (rpcRes.name === "AddObjectResponse") {
    if (rpcReq.name !== "AddObject")
      return invalidResponse("Response name does not match request name");

    toClear = device.set(
      sessionContext.deviceData,
      rpcReq.objectName + rpcRes.instanceNumber,
      timestamp + 1,
      { object: [timestamp + 1, 1] },
      toClear,
    );
  } else if (rpcRes.name === "DeleteObjectResponse") {
    if (rpcReq.name !== "DeleteObject")
      return invalidResponse("Response name does not match request name");

    toClear = device.set(
      sessionContext.deviceData,
      rpcReq.objectName.slice(0, -1),
      timestamp + 1,
      undefined,
      toClear,
    );
  } else if (rpcRes.name === "RebootResponse") {
    if (rpcReq.name !== "Reboot")
      return invalidResponse("Response name does not match request name");

    toClear = device.set(
      sessionContext.deviceData,
      "Reboot",
      timestamp + 1,
      { value: [timestamp + 1, [sessionContext.timestamp, "xsd:dateTime"]] },
      toClear,
    );
  } else if (rpcRes.name === "FactoryResetResponse") {
    if (rpcReq.name !== "FactoryReset")
      return invalidResponse("Response name does not match request name");

    toClear = device.set(
      sessionContext.deviceData,
      "FactoryReset",
      timestamp + 1,
      { value: [timestamp + 1, [sessionContext.timestamp, "xsd:dateTime"]] },
      toClear,
    );
  } else if (rpcRes.name === "DownloadResponse") {
    if (rpcReq.name !== "Download")
      return invalidResponse("Response name does not match request name");

    toClear = device.set(
      sessionContext.deviceData,
      `Downloads.${rpcReq.instance}.Download`,
      timestamp + 1,
      { value: [timestamp + 1, [sessionContext.timestamp, "xsd:dateTime"]] },
      toClear,
    );

    if (rpcRes.status === 0) {
      toClear = device.set(
        sessionContext.deviceData,
        `Downloads.${rpcReq.instance}.LastDownload`,
        timestamp + 1,
        {
          value: [timestamp + 1, [sessionContext.timestamp, "xsd:dateTime"]],
        },
        toClear,
      );

      toClear = device.set(
        sessionContext.deviceData,
        `Downloads.${rpcReq.instance}.LastFileType`,
        timestamp + 1,
        { value: [timestamp + 1, [rpcReq.fileType, "xsd:string"]] },
        toClear,
      );

      toClear = device.set(
        sessionContext.deviceData,
        `Downloads.${rpcReq.instance}.LastFileName`,
        timestamp + 1,
        { value: [timestamp + 1, [rpcReq.fileName ?? "", "xsd:string"]] },
        toClear,
      );

      toClear = device.set(
        sessionContext.deviceData,
        `Downloads.${rpcReq.instance}.LastTargetFileName`,
        timestamp + 1,
        { value: [timestamp + 1, [rpcReq.targetFileName ?? "", "xsd:string"]] },
        toClear,
      );

      toClear = device.set(
        sessionContext.deviceData,
        `Downloads.${rpcReq.instance}.StartTime`,
        timestamp + 1,
        { value: [timestamp + 1, [+(rpcRes.startTime ?? 0), "xsd:dateTime"]] },
        toClear,
      );

      toClear = device.set(
        sessionContext.deviceData,
        `Downloads.${rpcReq.instance}.CompleteTime`,
        timestamp + 1,
        {
          value: [timestamp + 1, [+(rpcRes.completeTime ?? 0), "xsd:dateTime"]],
        },
        toClear,
      );
    } else {
      const operation: Operation = {
        name: "Download",
        timestamp: sessionContext.timestamp,
        provisions: sessionContext.provisions,
        channels: sessionContext.channels,
        retries: {},
        args: {
          instance: rpcReq.instance,
          fileType: rpcReq.fileType,
          fileName: rpcReq.fileName ?? "",
          targetFileName: rpcReq.targetFileName ?? "",
        },
      };
      for (const channel of Object.keys(sessionContext.channels)) {
        if (sessionContext.retries[channel] != null)
          operation.retries[channel] = sessionContext.retries[channel];
      }

      sessionContext.operations[rpcReq.commandKey] = operation;
      sessionContext.operationsTouched[rpcReq.commandKey] = 1;
    }
  } else if (rpcRes.name === "UploadResponse") {
    if (rpcReq.name !== "Upload")
      return invalidResponse("Response name does not match request name");

    toClear = device.set(
      sessionContext.deviceData,
      `Uploads.${rpcReq.instance}.Upload`,
      timestamp + 1,
      { value: [timestamp + 1, [sessionContext.timestamp, "xsd:dateTime"]] },
      toClear,
    );

    if (rpcRes.status === 0) {
      toClear = device.set(
        sessionContext.deviceData,
        `Uploads.${rpcReq.instance}.LastUpload`,
        timestamp + 1,
        {
          value: [timestamp + 1, [sessionContext.timestamp, "xsd:dateTime"]],
        },
        toClear,
      );

      toClear = device.set(
        sessionContext.deviceData,
        `Uploads.${rpcReq.instance}.LastFileType`,
        timestamp + 1,
        { value: [timestamp + 1, [rpcReq.fileType, "xsd:string"]] },
        toClear,
      );

      toClear = device.set(
        sessionContext.deviceData,
        `Uploads.${rpcReq.instance}.LastFileName`,
        timestamp + 1,
        { value: [timestamp + 1, [rpcReq.fileName ?? "", "xsd:string"]] },
        toClear,
      );

      toClear = device.set(
        sessionContext.deviceData,
        `Uploads.${rpcReq.instance}.StartTime`,
        timestamp + 1,
        { value: [timestamp + 1, [+(rpcRes.startTime ?? 0), "xsd:dateTime"]] },
        toClear,
      );

      toClear = device.set(
        sessionContext.deviceData,
        `Uploads.${rpcReq.instance}.CompleteTime`,
        timestamp + 1,
        {
          value: [timestamp + 1, [+(rpcRes.completeTime ?? 0), "xsd:dateTime"]],
        },
        toClear,
      );
    } else {
      const operation: Operation = {
        name: "Upload",
        timestamp: sessionContext.timestamp,
        provisions: sessionContext.provisions,
        channels: sessionContext.channels,
        retries: {},
        args: {
          instance: rpcReq.instance,
          fileType: rpcReq.fileType,
          fileName: rpcReq.fileName ?? "",
        },
      };

      for (const channel of Object.keys(sessionContext.channels)) {
        if (sessionContext.retries[channel] != null)
          operation.retries[channel] = sessionContext.retries[channel];
      }

      sessionContext.operations[rpcReq.commandKey] = operation;
      sessionContext.operationsTouched[rpcReq.commandKey] = 1;
    }
  } else {
    return invalidResponse("Response name not recognized");
  }

  if (toClear) {
    for (const c of toClear)
      device.clear(sessionContext.deviceData, c[0], c[1], c[2], c[3]);
  }

  return null;
}

export async function rpcFault(
  sessionContext: SessionContext,
  id: string,
  faultResponse: CpeFault,
): Promise<Fault | null> {
  const rpcReq = sessionContext.rpcRequest;
  delete sessionContext.syncState;
  delete sessionContext.rpcRequest;
  ++sessionContext.rpcCount;

  // Recover from invalid parameter name faults
  if (rpcReq && faultResponse.detail?.faultCode === "9005") {
    const timestamp = sessionContext.timestamp + sessionContext.iteration + 1;
    const revision =
      sessionContext.revisions[sessionContext.revisions.length - 1] + 1;
    sessionContext.deviceData.timestamps.revision = revision;
    sessionContext.deviceData.attributes.revision = revision;

    let toClear: Clear[] | undefined;
    if (rpcReq.name === "GetParameterNames") {
      if (rpcReq.parameterPath) {
        toClear = [
          [Path.parse(rpcReq.parameterPath.replace(/\.$/, "")), timestamp],
        ];
      }
    } else if (rpcReq.name === "GetParameterValues") {
      toClear = rpcReq.parameterNames.map(
        (p) => [Path.parse(p.replace(/\.$/, "")), timestamp] as Clear,
      );
    } else if (rpcReq.name === "SetParameterValues") {
      toClear = (
        rpcReq.parameterList as [string, string | number | boolean, string][]
      ).map((p) => [Path.parse(p[0].replace(/\.$/, "")), timestamp] as Clear);
    } else if (rpcReq.name === "AddObject") {
      toClear = [[Path.parse(rpcReq.objectName.replace(/\.$/, "")), timestamp]];
    } else if (rpcReq.name === "DeleteObject") {
      toClear = [[Path.parse(rpcReq.objectName.replace(/\.$/, "")), timestamp]];
    } else if (rpcReq.name === "GetParameterAttributes") {
      toClear = rpcReq.parameterNames.map(
        (p) => [Path.parse(p.replace(/\.$/, "")), timestamp] as Clear,
      );
    } else if (rpcReq.name === "SetParameterAttributes") {
      toClear = (
        rpcReq.parameterList as [string, number | null, string[] | null][]
      ).map((p) => [Path.parse(p[0].replace(/\.$/, "")), timestamp] as Clear);
    }

    if (toClear) {
      for (const c of toClear)
        device.clear(sessionContext.deviceData, c[0], c[1], c[2], c[3]);
      return null;
    }
  }

  const fault: Fault = {
    code: `cwmp.${faultResponse.detail?.faultCode ?? ""}`,
    message: faultResponse.detail?.faultString ?? "",
    detail: faultResponse.detail,
  };

  return fault;
}

export async function deserialize(
  sessionContextString: string,
): Promise<SessionContext> {
  const sessionContext = JSON.parse(sessionContextString) as SessionContext;

  for (const decs of sessionContext.declarations)
    for (const d of decs) d.path = Path.parse(d.path as unknown as string);

  const deviceData = initDeviceData();
  for (const r of sessionContext.deviceData as unknown as any[]) {
    const path = deviceData.paths.add(r[0]);

    if (r[1]) deviceData.trackers.set(path, r[1]);

    if (r[2]) {
      deviceData.timestamps.setRevisions(path, r[2]);
      if (r[3]) deviceData.attributes.setRevisions(path, r[3]);
    }
  }

  sessionContext.deviceData = deviceData;
  // Ensure cache is populated
  await localCache.getRevision();

  return sessionContext;
}

export async function serialize(
  sessionContext: SessionContext,
): Promise<string> {
  const deviceData = [];

  for (const path of sessionContext.deviceData.paths.findCompat(
    Path.root,
    false,
    false,
    99,
  )) {
    const e = [
      path.toString(),
      sessionContext.deviceData.trackers.get(path) || null,
      sessionContext.deviceData.timestamps.getRevisions(path) || null,
      sessionContext.deviceData.attributes.getRevisions(path) || null,
    ];
    deviceData.push(e);
  }

  const declarations = sessionContext.declarations.map((decs) => {
    return decs.map((d) => Object.assign({}, d, { path: d.path.toString() }));
  });

  const jsonSessionContext = Object.assign({}, sessionContext, {
    deviceData: deviceData,
    declarations: declarations,
    syncState: null,
    toLoad: null,
    httpRequest: null,
    httpResponse: null,
  });

  const sessionContextString = JSON.stringify(jsonSessionContext);

  return sessionContextString;
}
