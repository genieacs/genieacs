import * as zlib from "node:zlib";
import * as crypto from "node:crypto";
import { Socket } from "node:net";
import { IncomingMessage, ServerResponse } from "node:http";
import { pipeline, Readable } from "node:stream";
import { promisify } from "node:util";
import { decode, encodingExists } from "iconv-lite";
import * as auth from "./auth.ts";
import * as config from "./config.ts";
import { generateDeviceId, once, setTimeoutPromise } from "./util.ts";
import * as soap from "./soap.ts";
import * as session from "./session.ts";
import Expression, { Value } from "./common/expression.ts";
import * as cache from "./cache.ts";
import * as lock from "./lock.ts";
import * as localCache from "./cwmp/local-cache.ts";
import {
  clearTasks,
  deleteFault,
  deleteOperation,
  fetchDevice,
  getDueTasks,
  getFaults,
  getLastInform,
  getOperations,
  saveDevice,
  saveFault,
  saveOperation,
} from "./cwmp/db.ts";
import * as logger from "./logger.ts";
import * as scheduling from "./scheduling.ts";
import Path from "./common/path.ts";
import * as extensions from "./extensions.ts";
import {
  SessionContext,
  AcsRequest,
  SessionFault,
  Fault,
  SoapMessage,
  InformRequest,
  Preset,
  GetRPCMethodsResponse,
  CpeFault,
  Declaration,
  TransferCompleteRequest,
} from "./types.ts";
import { parseXmlDeclaration } from "./xml-parser.ts";
import * as debug from "./debug.ts";
import { getRequestOrigin } from "./forwarded.ts";
import { getSocketEndpoints } from "./server.ts";

const gzipPromisified = promisify(zlib.gzip);
const deflatePromisified = promisify(zlib.deflate);

const REALM = "GenieACS";
const MAX_CYCLES = 4;
const MAX_CONCURRENT_REQUESTS = Number(config.get("MAX_CONCURRENT_REQUESTS"));
const MAX_BODY_SIZE = Number(config.get("CWMP_MAX_BODY_SIZE"));

const MAX_SESSION_DURATION = 300000;
const LOCK_REFRESH_INTERVAL = 10000;
export const REQUEST_TIMEOUT = 10000;

const currentSessions = new WeakMap<Socket, SessionContext>();
const sessionsNonces = new WeakMap<Socket, string>();

const stats = {
  concurrentRequests: 0,
  totalRequests: 0,
  droppedRequests: 0,
  initiatedSessions: 0,
};

async function authenticate(
  sessionContext: SessionContext,
  body: string,
): Promise<boolean> {
  const authExpression: Expression = localCache.getConfigExpression(
    sessionContext.cacheSnapshot,
    "cwmp.auth",
  );
  if (!authExpression) return true;

  let authentication: auth.AuthorizationHeader | undefined;

  if (sessionContext.httpRequest.headers["authorization"]) {
    try {
      authentication = auth.parseAuthorizationHeader(
        sessionContext.httpRequest.headers["authorization"],
      );
    } catch {
      return false;
    }
  }

  if (authentication?.method === "digest") {
    const sessionNonce = sessionsNonces.get(sessionContext.httpRequest.socket);

    if (
      !sessionNonce ||
      authentication.nonce !== sessionNonce ||
      (authentication.qop && (!authentication.cnonce || !authentication.nc))
    )
      return false;

    authentication["body"] = body;
  }

  const res = await authExpression.evaluateAsync(
    async (e: Expression): Promise<Expression> => {
      if (
        !(e instanceof Expression.FunctionCall) ||
        (e.name !== "EXT" && e.name !== "AUTH")
      )
        return session.configContextCallback(sessionContext, e);

      if (e.name === "EXT") {
        if (!e.args.every((a) => a instanceof Expression.Literal))
          return new Expression.Literal(null);

        const args = e.args.map((a) => a.value?.toString() ?? "");
        if (typeof args[0] !== "string" || typeof args[1] !== "string")
          return new Expression.Literal(null);

        const { fault, value } = await extensions.run(args);
        if (fault) return new Expression.Literal(null);
        return new Expression.Literal(value);
      }

      if (e.args.every((a) => a instanceof Expression.Literal)) {
        const username = e.args[0].value;
        const password = e.args[1].value;
        if (username != null && password != null && authentication) {
          if (authentication["method"] === "basic") {
            return new Expression.Literal(
              authentication["username"] === username.toString() &&
                authentication["password"] === password.toString(),
            );
          }

          if (authentication["method"] === "digest") {
            const expected = auth.digest(
              username.toString(),
              REALM,
              password.toString(),
              authentication["nonce"] ?? "",
              "POST",
              authentication["uri"] ?? "",
              authentication["qop"],
              body,
              authentication["cnonce"],
              authentication["nc"],
            );
            return new Expression.Literal(
              expected === authentication["response"],
            );
          }
        }
      }
      return new Expression.Literal(false);
    },
  );

  if (res instanceof Expression.Literal) return !!res.value;

  return false;
}

async function writeResponse(
  sessionContext: SessionContext,
  res: { code: number; headers: Record<string, string>; data: string },
  close = false,
): Promise<void> {
  // Close connection after last request in session
  if (close) res.headers["Connection"] = "close";

  let data: string | Buffer = res.data;

  // Respond using the same content-encoding as the request
  if (
    sessionContext.httpRequest.headers["content-encoding"] &&
    res.data.length > 0
  ) {
    switch (sessionContext.httpRequest.headers["content-encoding"]) {
      case "gzip":
        res.headers["Content-Encoding"] = "gzip";
        data = await gzipPromisified(data);
        break;
      case "deflate":
        res.headers["Content-Encoding"] = "deflate";
        data = await deflatePromisified(data);
    }
  }

  const httpResponse = sessionContext.httpResponse;
  // Don't use httpResponse.socket as it may be null, even before end() is called
  const connection = sessionContext.httpRequest.socket;

  httpResponse.setHeader("Content-Length", Buffer.byteLength(data));
  httpResponse.writeHead(res.code, res.headers);
  if (sessionContext.debug)
    debug.outgoingHttpResponse(httpResponse, sessionContext.deviceId, res.data);
  httpResponse.end(data);

  if (connection.destroyed) {
    logger.accessError({
      sessionContext: sessionContext,
      message: "Connection dropped",
    });
    await endSession(sessionContext);
  } else if (close) {
    session.clearProvisions(sessionContext);
    await endSession(sessionContext);
  } else {
    const now = Date.now();
    sessionContext.lastActivity = now;
    currentSessions.set(connection, sessionContext);
    if (now >= sessionContext.extendLock) {
      sessionContext.extendLock = now + LOCK_REFRESH_INTERVAL;
      const lockToken = await lock.acquireLock(
        `cwmp_session_${sessionContext.deviceId}`,
        sessionContext.timeout * 1000 + LOCK_REFRESH_INTERVAL + REQUEST_TIMEOUT,
        0,
        `cwmp_session_${sessionContext.sessionId}`,
      );
      if (!lockToken) throw new Error("Failed to extend lock");
    }
  }
}

function recordFault(
  sessionContext: SessionContext,
  fault: Fault,
  provisions: [string, ...Value[]][],
  channels: { [channel: string]: number },
): void;
function recordFault(sessionContext: SessionContext, fault: Fault): void;
function recordFault(
  sessionContext: SessionContext,
  fault: Fault,
  provisions?: [string, ...Value[]][],
  channels?: { [channel: string]: number },
): void {
  if (!provisions) provisions = sessionContext.provisions;
  if (!channels) channels = sessionContext.channels;

  const channelKeys = Object.keys(channels);
  if (!channelKeys.length)
    throw new Error("Fault not associated with a channel!");

  const faults = sessionContext.faults;
  for (const channel of channelKeys) {
    const provs = sessionContext.faults[channel]
      ? sessionContext.faults[channel].provisions
      : [];
    faults[channel] = Object.assign(
      { provisions: provs, timestamp: sessionContext.timestamp },
      fault,
    ) as SessionFault;
    if (channel.startsWith("task_")) {
      const taskId = channel.slice(5);
      for (const t of sessionContext.tasks)
        if (t._id === taskId && t.expiry) faults[channel].expiry = t.expiry;
    }

    if (sessionContext.retries[channel] != null) {
      ++sessionContext.retries[channel];
    } else {
      sessionContext.retries[channel] = 0;
      if (channelKeys.length !== 1) faults[channel].retryNow = true;
    }

    if (channels[channel] === 0) faults[channel].precondition = true;

    sessionContext.faultsTouched[channel] = true;

    logger.accessWarn({
      sessionContext: sessionContext,
      message: "Channel has faulted",
      fault: fault,
      channel: channel,
      retries: sessionContext.retries[channel],
    });
  }

  for (let i = 0; i < provisions.length; ++i) {
    for (const channel of channelKeys) {
      if ((channels[channel] >> i) & 1)
        faults[channel].provisions.push(provisions[i]);
    }
  }

  for (const channel of channelKeys) {
    const provs = faults[channel].provisions;
    faults[channel].provisions = [];
    appendProvisions(faults[channel].provisions, provs);
  }

  session.clearProvisions(sessionContext);
}

async function inform(
  sessionContext: SessionContext,
  rpc: SoapMessage,
): Promise<{ code: number; headers: Record<string, string>; data: string }> {
  const acsResponse = await session.inform(
    sessionContext,
    rpc.cpeRequest as InformRequest,
  );

  const res = soap.response({
    id: rpc.id,
    acsResponse: acsResponse,
    cwmpVersion: sessionContext.cwmpVersion,
  });

  const cookiesPath = localCache.getConfig(
    sessionContext.cacheSnapshot,
    "cwmp.cookiesPath",
    "",
    (e) => session.configContextCallback(sessionContext, e),
  );

  if (cookiesPath) {
    res.headers["Set-Cookie"] =
      `session=${sessionContext.sessionId}; Path=${cookiesPath}`;
  } else {
    res.headers["Set-Cookie"] = `session=${sessionContext.sessionId}`;
  }

  return res;
}

async function transferComplete(
  sessionContext: SessionContext,
  rpc: SoapMessage,
): Promise<void> {
  const { acsResponse, operation, fault } = await session.transferComplete(
    sessionContext,
    rpc.cpeRequest as TransferCompleteRequest,
  );

  if (!operation) {
    logger.accessWarn({
      sessionContext: sessionContext,
      message: "Unrecognized command key",
      rpc: rpc,
    });
  }

  if (fault && operation) {
    Object.assign(sessionContext.retries, operation.retries);
    recordFault(
      sessionContext,
      fault,
      operation.provisions,
      operation.channels,
    );
  }

  const res = soap.response({
    id: rpc.id,
    acsResponse: acsResponse,
    cwmpVersion: sessionContext.cwmpVersion,
  });

  return writeResponse(sessionContext, res);
}

// Append provisions and remove duplicates
function appendProvisions(original: any[], toAppend: any[]): boolean {
  let modified = false;
  const stringified = new WeakMap();

  for (const p of original) stringified.set(p, JSON.stringify(p));

  for (let i = toAppend.length - 1; i >= 0; --i) {
    let p = toAppend[i];
    const s = JSON.stringify(p);
    for (let j = original.length - 1; j >= 0; --j) {
      const ss = stringified.get(original[j]);
      if (s === ss) {
        if (!p || j >= original.length - (toAppend.length - i)) {
          p = null;
        } else {
          original.splice(j, 1);
          modified = true;
        }
      }
    }

    if (p) {
      original.splice(original.length - (toAppend.length - i) + 1, 0, p);
      stringified.set(p, s);
      modified = true;
    }
  }

  return modified;
}

async function applyPresets(sessionContext: SessionContext): Promise<void> {
  const deviceData = sessionContext.deviceData;
  const presets = localCache.getPresets(sessionContext.cacheSnapshot);

  // Filter presets based on existing faults
  const blackList: Record<string, number> = {};
  let whiteList: [string, [string, ...Value[]][]] | null = null;
  const RETRY_DELAY = Number(
    localCache.getConfig(
      sessionContext.cacheSnapshot,
      "cwmp.retryDelay",
      300,
      (e) => session.configContextCallback(sessionContext, e),
    ),
  );

  for (const [channel, fault] of Object.entries(sessionContext.faults)) {
    let retryTimestamp = 0;
    if (!fault.retryNow) {
      retryTimestamp =
        fault.timestamp +
        RETRY_DELAY * Math.pow(2, sessionContext.retries[channel]) * 1000;
    }

    if (retryTimestamp <= sessionContext.timestamp) {
      whiteList = [channel, fault.provisions];
      break;
    }

    blackList[channel] = fault.precondition ? 1 : 2;
  }

  deviceData.timestamps.revision = 1;
  deviceData.attributes.revision = 1;

  const deviceEvents: Record<string, boolean> = {};
  for (const p of deviceData.paths.find(Path.parse("Events"), 0, 0b10)) {
    const attrs = deviceData.attributes.get(p);
    const t = attrs?.value?.[1]?.[0] as number;
    if (t >= sessionContext.timestamp)
      deviceEvents[p.segments[1] as string] = true;
  }

  const parameters = new Set<string>();
  const filteredPresets: Preset[] = [];

  for (const preset of presets) {
    if (whiteList != null) {
      if (preset.channel !== whiteList[0]) continue;
    } else if (blackList[preset.channel] === 1) {
      continue;
    }

    let eventsMatch = true;
    for (const [k, v] of Object.entries(preset.events)) {
      if (!v !== !deviceEvents[k.replace(/\s+/g, "_")]) {
        eventsMatch = false;
        break;
      }
    }

    if (!eventsMatch) continue;

    if (preset.schedule?.schedule) {
      const r = scheduling.cron(
        sessionContext.timestamp,
        preset.schedule.schedule,
      );
      if (!(r[0] + preset.schedule.duration > sessionContext.timestamp))
        continue;
    }

    const pre = { ...preset };
    const evalCallback = (e: Expression): Expression => {
      if (e instanceof Expression.FunctionCall && e.name === "NOW")
        return new Expression.Literal(sessionContext.timestamp);
      if (e instanceof Expression.Parameter) {
        // Mark channel in case of fault during fetching precondition
        sessionContext.channels[preset.channel] = 0;
        parameters.add(e.path.toString());
      }
      return e;
    };

    pre.precondition = preset.precondition.evaluate(evalCallback);

    pre.provisions = pre.provisions.map((prov) => {
      let args = prov.slice(1) as Expression[];
      args = args.map((arg) => arg.evaluate(evalCallback));
      return [prov[0], ...args];
    });

    filteredPresets.push(pre);
  }

  const declarations: Declaration[] = [...parameters].map(
    (v): Declaration => ({
      path: Path.parse(v),
      pathGet: 1,
      pathSet: undefined,
      attrGet: { value: 1 },
      attrSet: undefined,
      defer: true,
    }),
  );

  const {
    fault: flt,
    rpcId: reqId,
    rpc: acsReq,
  } = await session.rpcRequest(sessionContext, declarations);

  if (flt) {
    recordFault(sessionContext, flt);
    session.clearProvisions(sessionContext);
    return applyPresets(sessionContext);
  }

  if (acsReq) return sendAcsRequest(sessionContext, reqId, acsReq);

  session.clearProvisions(sessionContext);

  if (whiteList != null)
    session.addProvisions(sessionContext, whiteList[0], whiteList[1]);

  const appendProvisionsToFaults: Record<string, [string, ...Value[]][]> = {};

  const evalCallback2 = (e: Expression): Expression.Literal => {
    e = session.configContextCallback(sessionContext, e);
    if (!(e instanceof Expression.Literal)) return new Expression.Literal(null);
    return e;
  };

  for (const p of filteredPresets) {
    if (p.precondition.evaluate(evalCallback2).value) {
      const provs = p.provisions.map((pp) => [
        pp[0],
        ...pp
          .slice(1)
          .map((arg) => (arg as Expression).evaluate(evalCallback2).value),
      ]) as [string, ...Value[]][];
      if (blackList[p.channel] === 2) {
        appendProvisionsToFaults[p.channel] = (
          appendProvisionsToFaults[p.channel] || []
        ).concat(provs);
      } else {
        session.addProvisions(sessionContext, p.channel, provs);
      }
    }
  }

  for (const [channel, provisions] of Object.entries(
    appendProvisionsToFaults,
  )) {
    if (
      appendProvisions(sessionContext.faults[channel].provisions, provisions)
    ) {
      if (!sessionContext.faultsTouched) sessionContext.faultsTouched = {};
      sessionContext.faultsTouched[channel] = true;
    }
  }

  // Don't increment when processing a single channel (e.g. after fault)
  if (whiteList == null)
    sessionContext.presetCycles = (sessionContext.presetCycles || 0) + 1;

  if (sessionContext.presetCycles > MAX_CYCLES) {
    const fault = {
      code: "preset_loop",
      message: "The presets are stuck in an endless configuration loop",
      timestamp: sessionContext.timestamp,
    };
    recordFault(sessionContext, fault);
    // No need to save retryNow
    for (const f of Object.values(sessionContext.faults)) delete f.retryNow;
    session.clearProvisions(sessionContext);
    return sendAcsRequest(sessionContext);
  }

  deviceData.timestamps.dirty = 0;
  deviceData.attributes.dirty = 0;
  const {
    fault: fault,
    rpcId: id,
    rpc: acsRequest,
  } = await session.rpcRequest(sessionContext, null);

  if (fault) {
    recordFault(sessionContext, fault);
    session.clearProvisions(sessionContext);
    return applyPresets(sessionContext);
  }

  if (!acsRequest) {
    for (const channel of Object.keys(sessionContext.channels)) {
      if (sessionContext.faults[channel]) {
        delete sessionContext.faults[channel];
        if (!sessionContext.faultsTouched) sessionContext.faultsTouched = {};
        sessionContext.faultsTouched[channel] = true;
      }
    }

    if (whiteList != null) return applyPresets(sessionContext);

    if (
      sessionContext.deviceData.timestamps.dirty > 1 ||
      sessionContext.deviceData.attributes.dirty > 1
    )
      return applyPresets(sessionContext);
  }

  return sendAcsRequest(sessionContext, id, acsRequest);
}

async function nextRpc(sessionContext: SessionContext): Promise<void> {
  const {
    fault: fault,
    rpcId: id,
    rpc: acsRequest,
  } = await session.rpcRequest(sessionContext, null);

  if (fault) {
    recordFault(sessionContext, fault);
    session.clearProvisions(sessionContext);
    return nextRpc(sessionContext);
  }

  if (acsRequest) return sendAcsRequest(sessionContext, id, acsRequest);

  for (const [channel, flags] of Object.entries(sessionContext.channels)) {
    if (flags && sessionContext.faults[channel]) {
      delete sessionContext.faults[channel];
      if (!sessionContext.faultsTouched) sessionContext.faultsTouched = {};

      sessionContext.faultsTouched[channel] = true;
    }
    if (channel.startsWith("task_")) {
      const taskId = channel.slice(5);
      if (!sessionContext.doneTasks) sessionContext.doneTasks = [];
      sessionContext.doneTasks.push(taskId);

      for (let j = 0; j < sessionContext.tasks.length; ++j) {
        if (sessionContext.tasks[j]._id === taskId) {
          sessionContext.tasks.splice(j, 1);
          break;
        }
      }
    }
  }

  session.clearProvisions(sessionContext);

  // Clear expired tasks
  sessionContext.tasks = sessionContext.tasks.filter((task) => {
    if (task.expiry == null || !(task.expiry <= sessionContext.timestamp))
      return true;

    logger.accessInfo({
      sessionContext: sessionContext,
      message: "Task expired",
      task: task,
    });

    sessionContext.doneTasks.push(task._id!);

    const channel = `task_${task._id}`;
    if (sessionContext.faults[channel]) {
      delete sessionContext.faults[channel];
      sessionContext.faultsTouched[channel] = true;
    }

    return false;
  });

  const task = sessionContext.tasks.find(
    (t) => !sessionContext.faults[`task_${t._id}`],
  );

  if (!task) return applyPresets(sessionContext);

  const taskId = task._id!;
  const taskChannel = `task_${taskId}`;
  let alias;

  switch (task.name) {
    case "getParameterValues":
      // Set channel in case params array is empty
      sessionContext.channels[taskChannel] = 0;
      for (const p of task.parameterNames ?? []) {
        session.addProvisions(sessionContext, taskChannel, [["refresh", p]]);
      }

      break;
    case "setParameterValues":
      // Set channel in case params array is empty
      sessionContext.channels[taskChannel] = 0;
      for (const p of task.parameterValues ?? []) {
        session.addProvisions(sessionContext, taskChannel, [
          ["value", p[0], p[1] ?? ""],
        ]);
      }

      break;
    case "refreshObject":
      session.addProvisions(sessionContext, taskChannel, [
        ["refresh", task.objectName ?? ""],
      ]);
      break;
    case "reboot":
      session.addProvisions(sessionContext, taskChannel, [["reboot"]]);
      break;
    case "factoryReset":
      session.addProvisions(sessionContext, taskChannel, [["reset"]]);
      break;
    case "download":
      session.addProvisions(sessionContext, taskChannel, [
        [
          "download",
          task.fileType ?? "",
          task.fileName ?? "",
          task.targetFileName ?? "",
        ],
      ]);
      break;
    case "upload":
      session.addProvisions(sessionContext, taskChannel, [
        ["upload", task.fileType ?? "", task.fileName ?? ""],
      ]);
      break;
    case "addObject":
      alias = (task.parameterValues || [])
        .map((p) => `${p[0]}:${JSON.stringify(p[1])}`)
        .join(",");
      session.addProvisions(sessionContext, taskChannel, [
        ["instances", `${task.objectName}.[${alias}]`, "+1"],
      ]);
      break;
    case "deleteObject":
      session.addProvisions(sessionContext, taskChannel, [
        ["instances", task.objectName ?? "", 0],
      ]);
      break;
    case "provisions":
      session.addProvisions(sessionContext, taskChannel, task.provisions ?? []);
      break;
    default:
      sessionContext.doneTasks.push(taskId);
      sessionContext.tasks = sessionContext.tasks.filter((t) => t !== task);

      logger.accessWarn({
        sessionContext: sessionContext,
        message: "Invalid task",
        taskId: taskId,
      });
  }

  return nextRpc(sessionContext);
}

async function endSession(sessionContext: SessionContext): Promise<void> {
  if (sessionContext.provisions.length) {
    const fault = {
      code: "session_terminated",
      message: "The TR-069 session was unsuccessfully terminated",
      timestamp: sessionContext.timestamp,
    };
    recordFault(sessionContext, fault);
    // No need to save retryNow
    for (const f of Object.values(sessionContext.faults)) delete f.retryNow;
  }

  const promises = [];

  promises.push(
    saveDevice(
      sessionContext.deviceId,
      sessionContext.deviceData,
      sessionContext.new,
      sessionContext.timestamp,
    ),
  );

  if (sessionContext.operationsTouched) {
    for (const k of Object.keys(sessionContext.operationsTouched)) {
      if (sessionContext.operations[k]) {
        promises.push(
          saveOperation(
            sessionContext.deviceId,
            k,
            sessionContext.operations[k],
          ),
        );
      } else {
        promises.push(deleteOperation(sessionContext.deviceId, k));
      }
    }
  }

  if (sessionContext.doneTasks?.length) {
    promises.push(
      clearTasks(sessionContext.deviceId, sessionContext.doneTasks),
    );
  }

  if (sessionContext.faultsTouched) {
    for (const k of Object.keys(sessionContext.faultsTouched)) {
      if (sessionContext.faults[k]) {
        sessionContext.faults[k].retries = sessionContext.retries[k];
        promises.push(
          saveFault(sessionContext.deviceId, k, sessionContext.faults[k]),
        );
      } else {
        promises.push(deleteFault(sessionContext.deviceId, k));
      }
    }
  }

  await Promise.all(promises);
  await lock.releaseLock(
    `cwmp_session_${sessionContext.deviceId}`,
    `cwmp_session_${sessionContext.sessionId}`,
  );
  if (sessionContext.new) {
    logger.accessInfo({
      sessionContext: sessionContext,
      message: "New device registered",
    });
  }
}

async function sendAcsRequest(
  sessionContext: SessionContext,
  id?: string | null,
  acsRequest?: AcsRequest | null,
): Promise<void> {
  if (!acsRequest)
    return writeResponse(sessionContext, soap.response(null), true);

  if (acsRequest.name === "Download") {
    acsRequest.fileSize = 0;
    if (!acsRequest.url) {
      let prefix = "" + config.get("FS_URL_PREFIX");

      if (!prefix) {
        const FS_PORT = Number(config.get("FS_PORT"));
        const ssl = !!config.get("FS_SSL_CERT");
        const origin = getRequestOrigin(sessionContext.httpRequest);
        let hostname = origin.localAddress;
        if (origin.host) [hostname] = origin.host.split(":", 1);
        prefix = (ssl ? "https" : "http") + `://${hostname}:${FS_PORT}/`;
      }

      const fileName = acsRequest.fileName ?? "";
      acsRequest.url =
        prefix + fileName.split("/").map(encodeURIComponent).join("/");

      const files = localCache.getFiles(sessionContext.cacheSnapshot);
      if (files[fileName]) acsRequest.fileSize = files[fileName].length;
    }
  }

  if (acsRequest.name === "Upload") {
    let prefix = "" + config.get("FS_URL_PREFIX");

    if (!prefix) {
      const FS_PORT = Number(config.get("FS_PORT"));
      const ssl = !!config.get("FS_SSL_CERT");
      const origin = getRequestOrigin(sessionContext.httpRequest);
      let hostname = origin.localAddress;
      if (origin.host) [hostname] = origin.host.split(":", 1);
      prefix = (ssl ? "https" : "http") + `://${hostname}:${FS_PORT}/`;
    }

    acsRequest.url =
      prefix +
      (acsRequest.fileName ?? "").split("/").map(encodeURIComponent).join("/");
  }

  const rpc = {
    id: id!,
    acsRequest: acsRequest,
    cwmpVersion: sessionContext.cwmpVersion,
  };

  logger.accessInfo({
    sessionContext: sessionContext,
    message: "ACS request",
    rpc: rpc,
  });

  const res = soap.response(rpc);
  return writeResponse(sessionContext, res);
}

// When socket closes, store active sessions in cache
export async function onConnection(socket: Socket): Promise<void> {
  try {
    await once(socket, "close", MAX_SESSION_DURATION);
  } catch {
    socket.destroy();
  }

  const sessionContext = currentSessions.get(socket);
  if (!sessionContext) return;
  currentSessions.delete(socket);
  if (sessionContext.authState !== 2) {
    logger.accessError({
      message: "Authentication failure",
      sessionContext: sessionContext,
    });
    return;
  }

  const now = Date.now();

  const lastActivity = sessionContext.lastActivity;
  const timeoutMsg = {
    sessionContext: sessionContext,
    message: "Session timeout",
    sessionTimestamp: sessionContext.timestamp,
  };

  const timeout =
    sessionContext.lastActivity + sessionContext.timeout * 1000 - now;

  if (timeout <= 0) {
    logger.accessError(timeoutMsg);
    // TODO it's possible that lock would have already been expired
    await endSession(sessionContext);
    return;
  }

  await cache.set(
    `session_${sessionContext.sessionId}`,
    await session.serialize(sessionContext),
    Math.ceil(timeout / 1000) + 3,
  );

  await setTimeoutPromise(timeout + 1000, false);
  const sessionStr = await cache.get(`session_${sessionContext.sessionId}`);
  if (!sessionStr) return;

  const _sessionContext = await session.deserialize(sessionStr);
  if (_sessionContext.lastActivity === lastActivity) {
    logger.accessError(timeoutMsg);
    await endSession(sessionContext);
  }
}

export async function onClientError(err: Error, socket: Socket): Promise<void> {
  const remoteAddress = getSocketEndpoints(socket).remoteAddress;
  const cacheSnapshot = await localCache.getRevision();
  const debugEnabled = localCache.getConfig(
    cacheSnapshot,
    "cwmp.debug",
    false,
    (e) => {
      if (e instanceof Expression.FunctionCall) {
        if (e.name === "REMOTE_ADDRESS")
          return new Expression.Literal(remoteAddress);
        if (e.name === "NOW") return new Expression.Literal(Date.now());
      }
      if (!(e instanceof Expression.Literal))
        return new Expression.Literal(null);
      return e;
    },
  );

  if (debugEnabled) debug.clientError(remoteAddress, err);
}

setInterval(() => {
  if (stats.droppedRequests) {
    logger.warn({
      message: "Worker overloaded",
      droppedRequests: stats.droppedRequests,
      totalRequests: stats.totalRequests,
      initiatedSessions: stats.initiatedSessions,
      pid: process.pid,
    });
  }

  stats.totalRequests = 0;
  stats.droppedRequests = 0;
  stats.initiatedSessions = 0;
}, 10000).unref();

async function reportBadState(sessionContext: SessionContext): Promise<void> {
  logger.accessError({
    message: "Bad session state",
    sessionContext: sessionContext,
  });
  const httpResponse = sessionContext.httpResponse;
  const body = "Bad session state";
  httpResponse.setHeader("Content-Length", Buffer.byteLength(body));
  httpResponse.writeHead(400, { Connection: "close" });
  if (sessionContext.debug)
    debug.outgoingHttpResponse(httpResponse, sessionContext.deviceId, body);
  httpResponse.end(body);
  if (sessionContext.state) return endSession(sessionContext);
}

function methodNotSupported(
  sessionContext: SessionContext,
  id: string,
  method: string,
): Promise<void> {
  logger.accessWarn({
    sessionContext: sessionContext,
    message: "Method not supported",
    method: method,
  });

  const f: CpeFault = {
    faultCode: "Server",
    faultString: "CWMP fault",
    detail: {
      faultCode: "8000",
      faultString: "Method not supported",
    },
  };

  const res = soap.response({
    id: id,
    acsFault: f,
    cwmpVersion: sessionContext.cwmpVersion,
  });

  return writeResponse(sessionContext, res);
}

async function responseUnauthorized(
  sessionContext: SessionContext,
  close: boolean,
): Promise<void> {
  const resHeaders: Record<string, string> = {};
  if (close) {
    // Invalid credentials
    logger.accessError({
      message: "Authentication failure",
      sessionContext: sessionContext,
    });

    resHeaders["Connection"] = "close";
  } else {
    if (getRequestOrigin(sessionContext.httpRequest).encrypted) {
      resHeaders["WWW-Authenticate"] = `Basic realm="${REALM}"`;
    } else {
      const nonce = crypto.randomBytes(16).toString("hex");
      sessionsNonces.set(sessionContext.httpRequest.socket, nonce);
      let d = `Digest realm="${REALM}"`;
      d += ',qop="auth,auth-int"';
      d += `,nonce="${nonce}"`;

      resHeaders["WWW-Authenticate"] = d;
    }
    // Or else it's taken to have timed out
    sessionContext.lastActivity = Date.now();
    currentSessions.set(sessionContext.httpRequest.socket, sessionContext);
  }

  const httpResponse = sessionContext.httpResponse;
  const body = "Unauthorized";
  httpResponse.setHeader("Content-Length", Buffer.byteLength(body));
  httpResponse.writeHead(401, resHeaders);
  if (sessionContext.debug)
    debug.outgoingHttpResponse(httpResponse, sessionContext.deviceId, body);
  httpResponse.end(body);
}

async function loadDevice(sessionContext: SessionContext): Promise<void> {
  const parameters = await fetchDevice(
    sessionContext.deviceId,
    sessionContext.timestamp,
  );

  sessionContext.deviceData = session.initDeviceData();
  // Device not available in database, mark as new
  sessionContext.new = !parameters;
  for (const p of parameters ?? []) {
    const path = sessionContext.deviceData.paths.add(p[0]);
    sessionContext.deviceData.timestamps.set(path, p[1], 0);
    if (p[2]) sessionContext.deviceData.attributes.set(path, p[2], 0);
  }
}

// Whether the device was loaded before its previous session was fully saved
async function isDeviceOutdated(
  sessionContext: SessionContext,
): Promise<boolean> {
  let loaded: number | null = null;
  if (!sessionContext.new) {
    const { paths, attributes } = sessionContext.deviceData;
    const path = paths.get("Events.Inform");
    const attrs = path && attributes.get(path, 0);
    loaded = +(attrs?.value?.[1]?.[0] ?? 0);
  }
  return loaded !== (await getLastInform(sessionContext.deviceId));
}

// Must be called while holding the session's lock. Otherwise, a device that
// returns right after its previous session may miss what's still being saved, and
// for example the outcome of a download wouldn't be recognized.
async function loadQueues(sessionContext: SessionContext): Promise<void> {
  const { deviceId, timestamp } = sessionContext;
  const [[tasks], faults, operations] = await Promise.all([
    getDueTasks(deviceId, timestamp),
    getFaults(deviceId),
    getOperations(deviceId),
  ]);

  sessionContext.tasks = tasks;
  sessionContext.operations = operations;
  sessionContext.faults = faults;
  for (const [k, v] of Object.entries(faults)) {
    if (v.expiry != null && v.expiry <= timestamp) {
      // Delete expired faults
      delete faults[k];
      sessionContext.faultsTouched[k] = true;
    } else {
      sessionContext.retries[k] = v.retries ?? 0;
    }
  }
}

async function processRequest(
  sessionContext: SessionContext,
  rpc: SoapMessage,
  parseWarnings: Record<string, unknown>[],
  body: string,
): Promise<void> {
  for (const w of parseWarnings) {
    w.sessionContext = sessionContext;
    logger.accessWarn(w);
  }

  if (sessionContext.state === 0) {
    if (rpc.cpeRequest?.name !== "Inform")
      return reportBadState(sessionContext);

    let res = await inform(sessionContext, rpc);

    sessionContext.debug = !!localCache.getConfig(
      sessionContext.cacheSnapshot,
      "cwmp.debug",
      false,
      (e) => session.configContextCallback(sessionContext, e),
    );

    if (!sessionContext.timeout) {
      sessionContext.timeout = +localCache.getConfig(
        sessionContext.cacheSnapshot,
        "cwmp.sessionTimeout",
        30,
        (e) => session.configContextCallback(sessionContext, e),
      );
    }

    sessionContext.httpRequest.socket.setTimeout(sessionContext.timeout * 1000);

    if (sessionContext.debug) {
      debug.incomingHttpRequest(
        sessionContext.httpRequest,
        sessionContext.deviceId,
        body,
      );
    }

    const authenticated = await authenticate(sessionContext, body);
    if (!authenticated) {
      if (!sessionContext.authState) {
        sessionContext.authState = 1;
        return responseUnauthorized(sessionContext, false);
      } else {
        return responseUnauthorized(sessionContext, true);
      }
    }

    sessionContext.extendLock =
      sessionContext.timestamp + LOCK_REFRESH_INTERVAL;
    const lockToken = await lock.acquireLock(
      `cwmp_session_${sessionContext.deviceId}`,
      sessionContext.timeout * 1000 + LOCK_REFRESH_INTERVAL + REQUEST_TIMEOUT,
      0,
      `cwmp_session_${sessionContext.sessionId}`,
    );

    if (!lockToken) {
      logger.accessError({
        message: "CPE already in session",
        sessionContext: sessionContext,
      });

      const _body = "CPE already in session";
      sessionContext.httpResponse.setHeader(
        "Content-Length",
        Buffer.byteLength(_body),
      );
      sessionContext.httpResponse.writeHead(400, { Connection: "close" });
      if (sessionContext.debug) {
        debug.outgoingHttpResponse(
          sessionContext.httpResponse,
          sessionContext.deviceId,
          _body,
        );
      }
      sessionContext.httpResponse.end(_body);
      return;
    }

    sessionContext.state = 1;
    sessionContext.authState = 2;

    const [outdated] = await Promise.all([
      isDeviceOutdated(sessionContext),
      loadQueues(sessionContext),
    ]);
    if (outdated) {
      await loadDevice(sessionContext);
      res = await inform(sessionContext, rpc);
    }

    logger.accessInfo({
      sessionContext: sessionContext,
      message: "Inform",
      rpc: rpc,
    });

    return writeResponse(sessionContext, res);
  }

  if (sessionContext.debug) {
    debug.incomingHttpRequest(
      sessionContext.httpRequest,
      sessionContext.deviceId,
      body,
    );
  }

  // Reauthenticate in case of new connection
  if (sessionContext.authState !== 2) {
    const authenticated = await authenticate(sessionContext, body);
    if (!authenticated) {
      if (!sessionContext.authState) {
        sessionContext.authState = 1;
        return responseUnauthorized(sessionContext, false);
      } else {
        await endSession(sessionContext);
        return responseUnauthorized(sessionContext, true);
      }
    }
    sessionContext.authState = 2;
  }

  if (rpc.cpeRequest) {
    if (rpc.cpeRequest.name === "TransferComplete") {
      if (sessionContext.state !== 1) return reportBadState(sessionContext);

      logger.accessInfo({
        sessionContext: sessionContext,
        message: "CPE request",
        rpc: rpc,
      });
      return transferComplete(sessionContext, rpc);
    } else if (rpc.cpeRequest.name === "GetRPCMethods") {
      if (sessionContext.state !== 1) return reportBadState(sessionContext);

      logger.accessInfo({
        sessionContext: sessionContext,
        message: "CPE request",
        rpc: rpc,
      });
      const res = soap.response({
        id: rpc.id,
        acsResponse: {
          name: "GetRPCMethodsResponse",
          methodList: ["Inform", "GetRPCMethods", "TransferComplete"],
        } as GetRPCMethodsResponse,
        cwmpVersion: sessionContext.cwmpVersion,
      });
      return writeResponse(sessionContext, res);
    } else {
      if (sessionContext.state !== 1 || rpc.cpeRequest.name === "Inform")
        return void reportBadState(sessionContext);

      return methodNotSupported(sessionContext, rpc.id, rpc.cpeRequest.name);
    }
  } else if (rpc.cpeResponse) {
    if (sessionContext.state !== 2) return reportBadState(sessionContext);

    const fault = await session.rpcResponse(
      sessionContext,
      rpc.id,
      rpc.cpeResponse,
    );
    if (fault) {
      recordFault(sessionContext, fault);
      session.clearProvisions(sessionContext);
    }
    return nextRpc(sessionContext);
  } else if (rpc.cpeFault) {
    if (sessionContext.state !== 2) return reportBadState(sessionContext);

    logger.accessWarn({
      sessionContext: sessionContext,
      message: "CPE fault",
      rpc: rpc,
    });

    const fault = await session.rpcFault(sessionContext, rpc.id, rpc.cpeFault);
    if (fault) {
      recordFault(sessionContext, fault);
      session.clearProvisions(sessionContext);
    }
    return nextRpc(sessionContext);
  } else if (rpc.unknownMethod) {
    if (sessionContext.state === 1) {
      return methodNotSupported(sessionContext, rpc.id, rpc.unknownMethod);
    } else if (sessionContext.state === 2) {
      const fault = {
        code: "invalid_response",
        message: "Response name does not match request name",
      };
      recordFault(sessionContext, fault);
      session.clearProvisions(sessionContext);
      return nextRpc(sessionContext);
    } else {
      return reportBadState(sessionContext);
    }
  } else {
    // CPE sent empty response
    if (sessionContext.state !== 1) return reportBadState(sessionContext);

    sessionContext.state = 2;
    const { faults, operations } =
      await session.timeoutOperations(sessionContext);

    for (const [i, f] of faults.entries()) {
      for (const [k, v] of Object.entries(operations[i].retries))
        sessionContext.retries[k] = v;

      recordFault(
        sessionContext,
        f,
        operations[i].provisions,
        operations[i].channels,
      );
    }

    return nextRpc(sessionContext);
  }
}

export async function listener(
  httpRequest: IncomingMessage,
  httpResponse: ServerResponse,
): Promise<void> {
  stats.concurrentRequests += 1;
  try {
    await listenerAsync(httpRequest, httpResponse);
  } catch (err) {
    currentSessions.delete(httpRequest.socket);
    throw err;
  } finally {
    stats.concurrentRequests -= 1;
  }
}

async function clientError(
  httpRequest: IncomingMessage,
  httpResponse: ServerResponse,
  sessionContext: SessionContext | undefined,
  body: string,
  msg: string,
): Promise<void> {
  let debugEnabled: boolean;
  let deviceId: string | null = null;

  if (sessionContext) {
    debugEnabled = sessionContext.debug;
    deviceId = sessionContext.deviceId;
  } else {
    const cacheSnapshot = await localCache.getRevision();
    const remoteAddress = getRequestOrigin(httpRequest).remoteAddress;
    debugEnabled = localCache.getConfig(
      cacheSnapshot,
      "cwmp.debug",
      false,
      (e) => {
        if (e instanceof Expression.FunctionCall) {
          if (e.name === "REMOTE_ADDRESS")
            return new Expression.Literal(remoteAddress);
          if (e.name === "NOW") return new Expression.Literal(Date.now());
        }
        if (!(e instanceof Expression.Literal))
          return new Expression.Literal(null);
        return e;
      },
    );
  }

  httpResponse.setHeader("Content-Length", Buffer.byteLength(msg));
  httpResponse.writeHead(400, { Connection: "close" });

  if (debugEnabled) {
    debug.incomingHttpRequest(httpRequest, deviceId, body);
    debug.outgoingHttpResponse(httpResponse, deviceId, msg);
  }

  httpResponse.end(msg);
  if (sessionContext?.state) await endSession(sessionContext);
}

function decodeString(buffer: Buffer, charset: string): string | null {
  try {
    return buffer.toString(charset as BufferEncoding);
  } catch {
    if (encodingExists(charset)) return decode(buffer, charset);
  }
  return null;
}

async function listenerAsync(
  httpRequest: IncomingMessage,
  httpResponse: ServerResponse,
): Promise<void> {
  stats.totalRequests += 1;

  if (httpRequest.method !== "POST") {
    httpResponse.writeHead(405, {
      Allow: "POST",
      Connection: "close",
    });
    httpResponse.end("405 Method Not Allowed");
    return;
  }

  let sessionId: string | undefined;
  // Separation by comma is important as some devices don't comform to standard
  const COOKIE_REGEX =
    /\s*([a-zA-Z0-9\-_]+?)\s*=\s*"?([a-zA-Z0-9\-_]*?)"?\s*(,|;|$)/g;
  let match: RegExpExecArray | null;
  while ((match = COOKIE_REGEX.exec(httpRequest.headers.cookie ?? "")))
    if (match[1] === "session") sessionId = match[2];

  // If overloaded, ask CPE to retry in 60 seconds
  if (!sessionId && stats.concurrentRequests > MAX_CONCURRENT_REQUESTS) {
    httpResponse.writeHead(503, {
      "Retry-after": 60,
      Connection: "close",
    });
    httpResponse.end("503 Service Unavailable");
    stats.droppedRequests += 1;
    return;
  }

  let stream: Readable = httpRequest;
  if (httpRequest.headers["content-encoding"]) {
    switch (httpRequest.headers["content-encoding"]) {
      case "gzip":
        stream = pipeline(stream, zlib.createGunzip(), () => {
          // Errors are also raised by the async iterator
        });
        break;
      case "deflate":
        stream = pipeline(stream, zlib.createInflate(), () => {
          // Errors are also raised by the async iterator
        });
        break;
      default:
        httpResponse.writeHead(415, { Connection: "close" });
        httpResponse.end("415 Unsupported Media Type");
        return;
    }
  }

  const rejectTooLarge = (): void => {
    logger.accessError({
      message: "Request body too large",
      remoteAddress: getRequestOrigin(httpRequest).remoteAddress,
    });
    httpRequest.socket.destroy();
  };

  if (Number(httpRequest.headers["content-length"]) > MAX_BODY_SIZE)
    return rejectTooLarge();

  const chunks: Buffer[] = [];
  try {
    let readableEnded = false;
    stream.on("end", () => {
      readableEnded = true;
    });
    let size = 0;
    for await (const chunk of stream) {
      size += chunk.length;
      if (size > MAX_BODY_SIZE) return rejectTooLarge();
      chunks.push(chunk);
    }
    // In Node versions prior to 15, the stream will not emit an error if the
    // connection is closed before the stream is finished.
    // For Node 12.9+ we can just use stream.readableEnded
    if (!readableEnded) throw new Error("Connection closed");
  } catch {
    return;
  }

  const body = Buffer.concat(chunks);

  let sessionContext = currentSessions.get(httpRequest.socket);

  if (sessionContext) {
    currentSessions.delete(httpRequest.socket);
    sessionContext.httpRequest = httpRequest;
    sessionContext.httpResponse = httpResponse;
    if (
      (sessionContext.sessionId !== sessionId && sessionContext.state) ||
      sessionContext.lastActivity + sessionContext.timeout * 1000 < Date.now()
    ) {
      logger.accessError({
        message: "Invalid session",
        sessionContext: sessionContext,
      });

      return clientError(
        httpRequest,
        httpResponse,
        sessionContext,
        body.toString(),
        "Invalid session",
      );
    }
  }

  let charset: string | undefined;
  if (httpRequest.headers["content-type"]) {
    const m = httpRequest.headers["content-type"].match(
      /charset=['"]?([^'"\s]+)/i,
    );
    if (m) charset = m[1].toLowerCase();
  }

  if (!charset) {
    const parse = parseXmlDeclaration(body);
    const e = parse ? parse.find((s) => s.localName === "encoding") : null;
    charset = e ? e.value.toLowerCase() : "utf8";
  }

  const bodyStr = decodeString(body, charset);

  if (bodyStr == null) {
    if (!sessionContext && sessionId) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      const sessionContextString = await cache.pop(`session_${sessionId}`);
      if (sessionContextString) {
        sessionContext = await session.deserialize(sessionContextString);
        sessionContext.httpRequest = httpRequest;
        sessionContext.httpResponse = httpResponse;
      }
    }

    const msg = `Unknown encoding '${charset}'`;
    logger.accessError({
      message: "XML parse error",
      parseError: msg,
      sessionContext: sessionContext || {
        httpRequest: httpRequest,
        httpResponse: httpResponse,
      },
    });
    return clientError(
      httpRequest,
      httpResponse,
      sessionContext,
      body.toString(),
      msg,
    );
  }

  const parseWarnings: Record<string, unknown>[] = [];
  let rpc: SoapMessage;
  try {
    rpc = soap.request(bodyStr, parseWarnings);
  } catch (err) {
    if (!(err instanceof Error)) throw err;
    if (!sessionContext && sessionId) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      const sessionContextString = await cache.pop(`session_${sessionId}`);
      if (sessionContextString) {
        sessionContext = await session.deserialize(sessionContextString);
        sessionContext.httpRequest = httpRequest;
        sessionContext.httpResponse = httpResponse;
      }
    }

    logger.accessError({
      message: "XML parse error",
      parseError: err.message,
      sessionContext: sessionContext || {
        httpRequest: httpRequest,
        httpResponse: httpResponse,
      },
    });

    return clientError(
      httpRequest,
      httpResponse,
      sessionContext,
      bodyStr,
      err.message,
    );
  }

  if (!sessionContext && sessionId && rpc.cpeRequest?.name !== "Inform") {
    await new Promise((resolve) => setTimeout(resolve, 100));
    const sessionContextString = await cache.pop(`session_${sessionId}`);
    if (sessionContextString) {
      sessionContext = await session.deserialize(sessionContextString);
      sessionContext.httpRequest = httpRequest;
      sessionContext.httpResponse = httpResponse;
      httpRequest.socket.setTimeout(sessionContext.timeout * 1000);
      if (sessionContext.authState !== 1) sessionContext.authState = 0;
    }
  }

  if (sessionContext)
    return processRequest(sessionContext, rpc, parseWarnings, bodyStr);

  if (!rpc.cpeRequest || rpc.cpeRequest.name !== "Inform") {
    logger.accessError({
      message: "Invalid session",
      sessionContext: {
        httpRequest: httpRequest,
        httpResponse: httpResponse,
      },
    });

    return clientError(
      httpRequest,
      httpResponse,
      undefined,
      bodyStr,
      "Invalid session",
    );
  }

  if (stats.concurrentRequests > MAX_CONCURRENT_REQUESTS) {
    // Check again just in case device included old session ID
    // from the previous session
    httpResponse.writeHead(503, { "Retry-after": 60, Connection: "close" });
    httpResponse.end("503 Service Unavailable");
    stats.droppedRequests += 1;
    return;
  }

  stats.initiatedSessions += 1;
  const deviceId = generateDeviceId(rpc.cpeRequest.deviceId);

  const cacheSnapshot = await localCache.getRevision();

  const _sessionContext = session.init(
    crypto.randomBytes(8).toString("hex"),
    deviceId,
    rpc.cwmpVersion,
    rpc.sessionTimeout ?? 0,
    httpRequest,
    httpResponse,
    cacheSnapshot,
  );

  await loadDevice(_sessionContext);

  return processRequest(_sessionContext, rpc, parseWarnings, bodyStr);
}
