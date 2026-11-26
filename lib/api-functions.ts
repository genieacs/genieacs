import { ObjectId } from "mongodb";
import { collections } from "./db/db.ts";
import {
  deleteConfig,
  deleteFault as dbDeleteFault,
  deleteFile,
  deletePermission,
  deletePreset,
  deleteProvision,
  deleteTask,
  deleteUser,
  deleteVirtualParameter,
  putConfig,
  putPermission,
  putPreset,
  putProvision,
  putUser,
  putVirtualParameter,
  deleteUpload,
  deleteDeviceUploads,
  putView,
  deleteView,
} from "./ui/db.ts";
import * as common from "./util.ts";
import * as cache from "./cache.ts";
import { acquireLock, getToken, releaseLock } from "./lock.ts";
import {
  getRevision,
  getConfig,
  getConfigExpression,
  getUsers,
} from "./ui/local-cache.ts";
import {
  httpConnectionRequest,
  udpConnectionRequest,
  xmppConnectionRequest,
} from "./connection-request.ts";
import { Task } from "./types.ts";
import Expression, { Value } from "./common/expression.ts";
import { hashPassword } from "./auth.ts";
import { flattenDevice } from "./ui/db.ts";
import { ResourceLockedError } from "./common/errors.ts";
import * as config from "../lib/config.ts";

const XMPP_CONFIGURED = !!config.get("XMPP_JID");

export async function connectionRequest(
  deviceId: string,
  device?: Record<string, Value>,
): Promise<string> {
  if (!device) {
    const res = await collections.devices.findOne({ _id: deviceId });
    if (!res) throw new Error("No such device");
    device = flattenDevice(res);
  }

  let connectionRequestUrl: string,
    udpConnectionRequestAddress: string,
    stunEnable: boolean,
    connReqJabberId: string,
    username: string,
    password: string;

  if (device["InternetGatewayDevice.ManagementServer.ConnectionRequestURL"]) {
    connectionRequestUrl = device[
      "InternetGatewayDevice.ManagementServer.ConnectionRequestURL"
    ] as string;
    udpConnectionRequestAddress = device[
      "InternetGatewayDevice.ManagementServer.UDPConnectionRequestAddress"
    ] as string;
    stunEnable = device[
      "InternetGatewayDevice.ManagementServer.STUNEnable"
    ] as boolean;
    connReqJabberId = device[
      "InternetGatewayDevice.ManagementServer.ConnReqJabberID"
    ] as string;
    username = device[
      "InternetGatewayDevice.ManagementServer.ConnectionRequestUsername"
    ] as string;
    password = device[
      "InternetGatewayDevice.ManagementServer.ConnectionRequestPassword"
    ] as string;
  } else {
    connectionRequestUrl = device[
      "Device.ManagementServer.ConnectionRequestURL"
    ] as string;
    udpConnectionRequestAddress = device[
      "Device.ManagementServer.UDPConnectionRequestAddress"
    ] as string;
    stunEnable = device["Device.ManagementServer.STUNEnable"] as boolean;
    connReqJabberId = device[
      "Device.ManagementServer.ConnReqJabberID"
    ] as string;
    username = device[
      "Device.ManagementServer.ConnectionRequestUsername"
    ] as string;
    password = device[
      "Device.ManagementServer.ConnectionRequestPassword"
    ] as string;
  }
  let remoteAddress;
  try {
    remoteAddress = new URL(connectionRequestUrl).hostname;
  } catch {
    return "Invalid connection request URL";
  }

  const snapshot = await getRevision();
  const now = Date.now();

  const evalCallback = (exp: Expression): Expression => {
    if (exp instanceof Expression.Parameter) {
      let name = exp.path.toString();
      if (name === "id") name = "DeviceID.ID";
      else if (name === "serialNumber") name = "DeviceID.SerialNumber";
      else if (name === "productClass") name = "DeviceID.ProductClass";
      else if (name === "oui") name = "DeviceID.OUI";
      else if (name === "remoteAddress")
        return new Expression.Literal(remoteAddress);
      else if (name === "username") return new Expression.Literal(username);
      else if (name === "password") return new Expression.Literal(password);
      return new Expression.Literal(device[name] ?? null);
    } else if (exp instanceof Expression.FunctionCall) {
      if (exp.name === "NOW") return new Expression.Literal(now);
      else if (exp.name === "REMOTE_ADDRESS")
        return new Expression.Literal(remoteAddress);
      else if (exp.name === "USERNAME") return new Expression.Literal(username);
      else if (exp.name === "PASSWORD") return new Expression.Literal(password);
    }
    return exp;
  };

  const configCallback = (exp: Expression): Expression.Literal => {
    const e = evalCallback(exp);
    if (e instanceof Expression.Literal) return e;
    return new Expression.Literal(null);
  };

  const UDP_CONNECTION_REQUEST_PORT = getConfig(
    snapshot,
    "cwmp.udpConnectionRequestPort",
    0,
    configCallback,
  );
  const CONNECTION_REQUEST_TIMEOUT = getConfig(
    snapshot,
    "cwmp.connectionRequestTimeout",
    2000,
    configCallback,
  );
  const CONNECTION_REQUEST_ALLOW_BASIC_AUTH = getConfig(
    snapshot,
    "cwmp.connectionRequestAllowBasicAuth",
    false,
    configCallback,
  );
  let authExp: Expression = getConfigExpression(
    snapshot,
    "cwmp.connectionRequestAuth",
  );

  if (!authExp) {
    authExp = new Expression.FunctionCall("AUTH", [
      new Expression.FunctionCall("USERNAME", []),
      new Expression.FunctionCall("PASSWORD", []),
    ]);
  }

  authExp = authExp.evaluate(evalCallback);

  const debug = getConfig(snapshot, "cwmp.debug", false, configCallback);

  let udpProm = Promise.resolve(false);
  if (udpConnectionRequestAddress && +stunEnable) {
    try {
      const u = new URL("udp://" + udpConnectionRequestAddress);
      udpProm = udpConnectionRequest(
        u.hostname,
        parseInt(u.port || "80"),
        authExp,
        UDP_CONNECTION_REQUEST_PORT,
        debug,
        deviceId,
      ).then(
        () => true,
        () => false,
      );
    } catch {
      // Ignore invalid address
    }
  }

  let status;

  if (connReqJabberId && XMPP_CONFIGURED) {
    status = await xmppConnectionRequest(
      connReqJabberId,
      authExp,
      CONNECTION_REQUEST_TIMEOUT,
      debug,
      deviceId,
    );
  } else {
    status = await httpConnectionRequest(
      connectionRequestUrl,
      authExp,
      CONNECTION_REQUEST_ALLOW_BASIC_AUTH,
      CONNECTION_REQUEST_TIMEOUT,
      debug,
      deviceId,
    );
  }

  if (await udpProm) return "";

  return status;
}

export async function awaitSessionStart(
  deviceId: string,
  lastInform: number,
  timeout: number,
): Promise<boolean> {
  const now = Date.now();
  const device = await collections.devices.findOne(
    { _id: deviceId },
    { projection: { _lastInform: 1 } },
  );
  if (!device) throw new Error("No such device");
  const li = device["_lastInform"].getTime();
  if (li > lastInform) return true;
  const token = await getToken(`cwmp_session_${deviceId}`);
  if (token?.startsWith("cwmp_session_")) return true;
  if (timeout < 500) return false;
  await new Promise((resolve) => setTimeout(resolve, 500));
  timeout -= Date.now() - now;
  return awaitSessionStart(deviceId, lastInform, timeout);
}

export async function awaitSessionEnd(
  deviceId: string,
  timeout: number,
): Promise<boolean> {
  const now = Date.now();
  const token = await getToken(`cwmp_session_${deviceId}`);
  if (!token?.startsWith("cwmp_session_")) return true;
  if (timeout < 500) return false;
  await new Promise((resolve) => setTimeout(resolve, 500));
  timeout -= Date.now() - now;
  return awaitSessionEnd(deviceId, timeout);
}

// Properties of each task besides name, device, timestamp, expiry, uniqueKey
const TASK_PROPERTIES: Record<string, string[]> = {
  getParameterValues: ["parameterNames"],
  setParameterValues: ["parameterValues"],
  refreshObject: ["objectName"],
  deleteObject: ["objectName"],
  addObject: ["objectName", "parameterValues"],
  download: ["file", "fileType", "fileName", "targetFileName"],
  upload: ["fileType", "fileName"],
  provisions: ["provisions"],
  reboot: [],
  factoryReset: [],
};

// Throws for a task that can't be queued
export function validateTask(task: any): void {
  if (typeof task !== "object" || !task)
    throw new Error("Task must be an object");

  // Used in a query, so an object could be an operator
  if (task.uniqueKey && typeof task.uniqueKey !== "string")
    throw new Error("Invalid 'uniqueKey' property");

  const validParamValue = (p: unknown[]): boolean => {
    if (
      !Array.isArray(p) ||
      p.length < 2 ||
      p.length > 3 ||
      typeof p[0] !== "string" ||
      !p[0].length ||
      !["string", "boolean", "number"].includes(typeof p[1]) ||
      (p[2] != null && typeof p[2] !== "string")
    )
      return false;
    return true;
  };

  switch (task.name) {
    case "getParameterValues":
      if (!Array.isArray(task.parameterNames) || !task.parameterNames.length)
        throw new Error("Missing 'parameterNames' property");
      for (const p of task.parameterNames) {
        if (typeof p !== "string" || !p.length)
          throw new Error(`Invalid parameter name '${p}'`);
      }
      break;

    case "setParameterValues":
      if (!Array.isArray(task.parameterValues) || !task.parameterValues.length)
        throw new Error("Missing 'parameterValues' property");
      for (const p of task.parameterValues) {
        if (!validParamValue(p))
          throw new Error(`Invalid parameter value '${p}'`);
      }
      break;

    case "refreshObject":
      if (typeof task.objectName !== "string")
        throw new Error("Missing 'objectName' property");
      break;

    case "deleteObject":
      if (typeof task.objectName !== "string" || !task.objectName.length)
        throw new Error("Missing 'objectName' property");
      break;

    case "addObject":
      if (task.parameterValues != null) {
        if (!Array.isArray(task.parameterValues))
          throw new Error("Invalid 'parameterValues' property");
        for (const p of task.parameterValues) {
          if (!validParamValue(p))
            throw new Error(`Invalid parameter value '${p}'`);
        }
      }
      break;

    case "download":
      // genieacs-gui sends file ID instead of fileName and fileType
      if (!task.file) {
        if (typeof task.fileType !== "string" || !task.fileType.length)
          throw new Error("Missing 'fileType' property");

        if (typeof task.fileName !== "string" || !task.fileName.length)
          throw new Error("Missing 'fileName' property");
      }

      if (
        task.targetFileName != null &&
        typeof task.targetFileName !== "string"
      )
        throw new Error("Invalid 'targetFileName' property");
      break;

    case "provisions":
      if (
        !Array.isArray(task.provisions) ||
        !task.provisions.every(
          (arr: unknown) =>
            Array.isArray(arr) &&
            arr.every(
              (s: unknown) =>
                s == null || ["boolean", "number", "string"].includes(typeof s),
            ),
        )
      )
        throw new Error("Invalid 'provisions' property");
      break;

    case "reboot":
      break;

    case "factoryReset":
      break;

    case "upload":
      if (typeof task.fileType !== "string" || !task.fileType.length)
        throw new Error("Missing 'fileType' property");

      if (typeof task.fileName !== "string" || !task.fileName.length)
        throw new Error("Missing 'fileName' property");
      break;

    default:
      throw new Error("Invalid task name");
  }

  // Stored as is, so only known properties, and objects only where checked
  for (const [k, v] of Object.entries(task)) {
    if (
      (!["name", "device", "timestamp", "expiry", "uniqueKey"].includes(k) &&
        !TASK_PROPERTIES[task.name].includes(k)) ||
      (typeof v === "object" &&
        v !== null &&
        !["parameterNames", "parameterValues", "provisions"].includes(k))
    )
      throw new Error(`Invalid '${k}' property`);
  }
}

function sanitizeTask(task: any): void {
  validateTask(task);
  task.timestamp = new Date(task.timestamp || Date.now());
  if (task.expiry) {
    if (task.expiry instanceof Date || isNaN(task.expiry))
      task.expiry = new Date(task.expiry);
    else task.expiry = new Date(task.timestamp.getTime() + +task.expiry * 1000);
  }
}

export async function insertTasks(tasks: any[]): Promise<Task[]> {
  if (tasks && !Array.isArray(tasks)) tasks = [tasks];
  else if (!tasks?.length) return tasks || [];

  for (const task of tasks) {
    sanitizeTask(task);
    if (task.uniqueKey) {
      await collections.tasks.deleteOne({
        device: task.device,
        uniqueKey: task.uniqueKey,
      });
    }
  }
  await collections.tasks.insertMany(tasks);
  for (const task of tasks) task._id = task._id.toString();
  return tasks;
}

export async function deleteDevice(deviceId: string): Promise<void> {
  const token = await acquireLock(`cwmp_session_${deviceId}`, 5000);
  if (!token) throw new ResourceLockedError("Device is in session");
  try {
    await Promise.all([
      collections.tasks.deleteMany({ device: deviceId }),
      collections.devices.deleteOne({ _id: deviceId }),
      collections.faults.deleteMany({
        _id: {
          $regex: `^${common.escapeRegExp(deviceId)}\\:`,
        },
      }),
      collections.operations.deleteMany({
        _id: {
          $regex: `^${common.escapeRegExp(deviceId)}\\:`,
        },
      }),
      deleteDeviceUploads(deviceId),
    ]);
  } finally {
    await releaseLock(`cwmp_session_${deviceId}`, token);
  }
}

export async function deleteFault(id: string): Promise<void> {
  const deviceId = id.split(":", 1)[0];
  const channel = id.slice(deviceId.length + 1);
  const token = await acquireLock(`cwmp_session_${deviceId}`, 5000);
  if (!token) throw new ResourceLockedError("Device is in session");
  try {
    const proms = [dbDeleteFault(id)];
    if (channel.startsWith("task_"))
      proms.push(deleteTask(new ObjectId(channel.slice(5))));
    await Promise.all(proms);
  } finally {
    await releaseLock(`cwmp_session_${deviceId}`, token);
  }
}

export async function deleteResource(
  resource: string,
  id: string,
): Promise<void> {
  if (resource === "devices") {
    await deleteDevice(id);
  } else if (resource === "files") {
    await deleteFile(id);
    await cache.del("cwmp-local-cache-hash");
  } else if (resource === "uploads") {
    await deleteUpload(id);
  } else if (resource === "faults") {
    await deleteFault(id);
  } else if (resource === "provisions") {
    await deleteProvision(id);
    await cache.del("cwmp-local-cache-hash");
  } else if (resource === "presets") {
    await deletePreset(id);
    await cache.del("cwmp-local-cache-hash");
  } else if (resource === "virtualParameters") {
    await deleteVirtualParameter(id);
    await cache.del("cwmp-local-cache-hash");
  } else if (resource === "config") {
    await deleteConfig(id);
    await Promise.all([
      cache.del("ui-local-cache-hash"),
      cache.del("cwmp-local-cache-hash"),
    ]);
  } else if (resource === "permissions") {
    await deletePermission(id);
    await cache.del("ui-local-cache-hash");
  } else if (resource === "users") {
    await deleteUser(id);
    await cache.del("ui-local-cache-hash");
  } else if (resource === "views") {
    await deleteView(id);
    await cache.del("ui-local-cache-hash");
  } else {
    throw new Error(`Unknown resource ${resource}`);
  }
}

// TODO Implement validation
export async function putResource(
  resource: string,
  id: string,
  data: any,
): Promise<void> {
  if (resource === "presets") {
    await putPreset(id, data);
    await cache.del("cwmp-local-cache-hash");
  } else if (resource === "provisions") {
    if (typeof data.script !== "string") throw new Error("Invalid script");
    await putProvision(id, data);
    await cache.del("cwmp-local-cache-hash");
  } else if (resource === "virtualParameters") {
    if (typeof data.script !== "string") throw new Error("Invalid script");
    await putVirtualParameter(id, data);
    await cache.del("cwmp-local-cache-hash");
  } else if (resource === "config") {
    if (typeof data.value !== "string") throw new Error("Invalid config value");
    await putConfig(id, data);
    await Promise.all([
      cache.del("ui-local-cache-hash"),
      cache.del("cwmp-local-cache-hash"),
    ]);
  } else if (resource === "permissions") {
    await putPermission(id, data);
    await cache.del("ui-local-cache-hash");
  } else if (resource === "users") {
    delete data["password"];
    delete data["salt"];
    await putUser(id, data);
    await cache.del("ui-local-cache-hash");
  } else if (resource === "views") {
    if (typeof data.script !== "string") throw new Error("Invalid script");
    await putView(id, data);
    await cache.del("ui-local-cache-hash");
  } else {
    throw new Error(`Unknown resource ${resource}`);
  }
}

export function authLocal(
  snapshot: string,
  username: string,
  password: string,
): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const users = getUsers(snapshot);
    const user = users[username];
    if (!user?.password) return void resolve(false);
    hashPassword(password, user.salt)
      .then((hash) => {
        if (hash === user.password) resolve(true);
        else resolve(false);
      })
      .catch(reject);
  });
}
