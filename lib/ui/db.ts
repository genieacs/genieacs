import { Script } from "node:vm";
import { Readable } from "node:stream";
import { FindCursor, ObjectId, WithoutId } from "mongodb";
import { encodeTag, escapeRegExp } from "../util.ts";
import { Fault, SessionFault, Task } from "../types.ts";
import { collections, filesBucket, uploadsBucket } from "../db/db.ts";
import { validateViewScript } from "../bundle-views.ts";
import {
  convertOldPrecondition,
  optimizeProjection,
  validatePreset,
} from "../db/util.ts";
import * as MongoTypes from "../db/types.ts";
import Expression, { parseList, Value } from "../common/expression.ts";
import Path from "../common/path.ts";
import { SortedQuery, toMongoQuery, toSortedQueries } from "../db/synth.ts";
import MergeCursor from "../db/merge-cursor.ts";

function processDeviceProjection(
  projection: Record<string, 1>,
): Record<string, 1> {
  if (!projection) return projection;
  const p: Record<string, 1> = {};
  for (const [k, v] of Object.entries(projection)) {
    if (k === "DeviceID.ID") {
      p["_id"] = 1;
    } else if (k.startsWith("DeviceID")) {
      p["_deviceId._SerialNumber"] = v;
      p["_deviceId._OUI"] = v;
      p["_deviceId._ProductClass"] = v;
      p["_deviceId._Manufacturer"] = v;
    } else if (k.startsWith("Tags")) {
      p["_tags"] = v;
    } else if (k.startsWith("Events")) {
      p["_lastInform"] = v;
      p["_registered"] = v;
      p["_lastBoot"] = v;
      p["_lastBootstrap"] = v;
    } else {
      p[k] = v;
    }
  }

  return p;
}

function processDeviceSort(
  sort: Record<string, number>,
): Record<string, number> {
  if (!sort) return sort;
  const s: Record<string, number> = {};
  for (const [k, v] of Object.entries(sort)) {
    if (k === "DeviceID.ID") s["_id"] = v;
    else if (k.startsWith("DeviceID.")) s[`_deviceId._${k.slice(9)}`] = v;
    else if (k === "Events.Inform") s["_lastInform"] = v;
    else if (k === "Events.Registered") s["_registered"] = v;
    else if (k === "Events.1_BOOT") s["_lastBoot"] = v;
    else if (k === "Events.0_BOOTSTRAP") s["_lastBootstrap"] = v;
    else s[`${k}._value`] = v;
  }

  return s;
}

function parseDate(d: Date): number | string {
  const n = +d;
  return isNaN(n) ? "" + d : n;
}

export interface FlatDevice {
  [param: string]: Value;
}

export function flattenDevice(device: Record<string, unknown>): FlatDevice {
  function recursive(
    input: Record<string, unknown>,
    root: string,
    output: FlatDevice,
    timestamp: number,
  ): void {
    for (const [name, treeRaw] of Object.entries(input)) {
      const tree = treeRaw as Record<string, any>;
      if (!root) {
        if (name === "_lastInform") {
          output["Events.Inform"] = parseDate(treeRaw as Date);
          output["Events.Inform:type"] = "xsd:dateTime";
        } else if (name === "_registered") {
          output["Events.Registered"] = parseDate(treeRaw as Date);
          output["Events.Registered:type"] = "xsd:dateTime";
        } else if (name === "_lastBoot") {
          output["Events.1_BOOT"] = parseDate(treeRaw as Date);
          output["Events.1_BOOT:type"] = "xsd:dateTime";
        } else if (name === "_lastBootstrap") {
          output["Events.0_BOOTSTRAP"] = parseDate(treeRaw as Date);
          output["Events.0_BOOTSTRAP:type"] = "xsd:dateTime";
        } else if (name === "_id") {
          output["DeviceID.ID"] = treeRaw as string;
          output["DeviceID.ID:type"] = "xsd:dateTime";
        } else if (name === "_deviceId") {
          output["DeviceID.Manufacturer"] = tree["_Manufacturer"];
          output["DeviceID.Manufacturer:type"] = "xsd:string";
          output["DeviceID.OUI"] = tree["_OUI"];
          output["DeviceID.OUI:type"] = "xsd:string";
          output["DeviceID.ProductClass"] = tree["_ProductClass"];
          output["DeviceID.ProductClass:type"] = "xsd:string";
          output["DeviceID.SerialNumber"] = tree["_SerialNumber"];
          output["DeviceID.SerialNumber:type"] = "xsd:string";
        } else if (name === "_tags") {
          output["Tags:object"] = true;
          output["Tags:writable"] = true;

          for (const t of treeRaw as string[]) {
            const et = encodeTag(t);
            output[`Tags.${et}`] = true;
            output[`Tags.${et}:type`] = "xsd:boolean";
            output[`Tags.${et}:writable`] = true;
          }
        }
      }

      if (name.startsWith("_")) continue;

      let childrenTimestamp = timestamp;

      if (!root) childrenTimestamp = +((input["_timestamp"] as number) || 1);
      else if (+(input["_timestamp"] as number) > timestamp)
        childrenTimestamp = +(input["_timestamp"] as number);

      const r = root ? `${root}.${name}` : name;

      if (tree["_value"] != null) {
        output[r] =
          tree["_value"] instanceof Date ? +tree["_value"] : tree["_value"];
        output[`${r}:type`] = tree["_type"];
        output[`${r}:timestamp`] = childrenTimestamp;
        output[`${r}:valueTimestamp`] = +(
          tree["_timestamp"] || childrenTimestamp
        );
      } else if (tree["_object"] != null) {
        output[`${r}:object`] = tree["_object"];
        output[`${r}:timestamp`] = childrenTimestamp;
      }

      if (tree["_writable"] != null) {
        output[`${r}:writable`] = tree["_writable"];
        output[`${r}:timestamp`] = childrenTimestamp;
      }

      if (tree["_notification"] != null) {
        output[`${r}:notification`] = tree["_notification"];
        output[`${r}:attributesTimestamp`] = +tree["_attributesTimestamp"] || 1;
      }

      if (tree["_accessList"] != null) {
        output[`${r}:accessList`] = tree["_accessList"].join(",");
        output[`${r}:attributesTimestamp`] = +tree["_attributesTimestamp"] || 1;
      }

      recursive(tree, r, output, childrenTimestamp);
    }
  }

  const newDevice: FlatDevice = {};
  const timestamp = new Date((device["_lastInform"] as Date) || 1).getTime();
  recursive(device, "", newDevice, timestamp);
  return newDevice;
}

function flattenFault(fault: unknown): Fault {
  const f = Object.assign({}, fault) as SessionFault;
  if (f.timestamp) f.timestamp = +f.timestamp;
  if (f.expiry) f.expiry = +f.expiry;
  return f;
}

function flattenTask(task: unknown): Task {
  const t = Object.assign({}, task) as Task & {
    timestamp?: number;
    expiry?: number;
  };
  t._id = "" + t._id;
  if (t.timestamp) t.timestamp = +t.timestamp;
  if (t.expiry) t.expiry = +t.expiry;
  return t;
}

function flattenPreset(
  preset: Record<string, unknown>,
): Record<string, unknown> {
  const p = Object.assign({}, preset);
  if (p.precondition) {
    try {
      // Try parse to check expression validity
      Expression.parse(p.precondition as string);
    } catch {
      const e = convertOldPrecondition(JSON.parse(p.precondition as string));
      if (e instanceof Expression.Literal && e.value)
        p.precondition = e.toString();
      else p.precondition = "";
    }
  }

  if (p.events) {
    const e = [];
    for (const [k, v] of Object.entries(p.events)) e.push(v ? k : `-${k}`);
    p.events = e.join(", ");
  }

  const configurations = p.configurations as {
    type: string;
    name?: string;
    args?: unknown[];
  }[];
  const provision = configurations?.[0];
  if (
    configurations?.length === 1 &&
    provision.type === "provision" &&
    provision.name &&
    provision.name.length
  ) {
    p.provision = provision.name;
    p.provisionArgs = provision.args
      ? provision.args.map((a: unknown) => String(a)).join(", ")
      : "";
  }

  delete p.configurations;
  return p;
}

function flattenFile(file: Record<string, unknown>): Record<string, unknown> {
  const f: Record<string, unknown> = {};
  f["_id"] = file["_id"];
  const metadata = file.metadata as Record<string, unknown> | undefined;
  if (metadata) {
    f["metadata.fileType"] = metadata["fileType"];
    f["metadata.oui"] = metadata["oui"];
    f["metadata.productClass"] = metadata["productClass"];
    f["metadata.version"] = metadata["version"];
  }
  return f;
}

function flattenUpload(file: Record<string, unknown>): Record<string, unknown> {
  const f: Record<string, unknown> = {};
  f["_id"] = file["_id"];
  return f;
}

function preProcessPreset(data: Record<string, unknown>): MongoTypes.Preset {
  const preset = Object.assign({}, data);

  if (!preset.precondition) preset.precondition = "";
  else Expression.parse(preset.precondition as string); // Try parse to check validity

  preset.weight = parseInt(preset.weight as string) || 0;

  const events: Record<string, boolean> = {};
  if (preset.events) {
    for (let e of (preset.events as string).split(",")) {
      let v = true;
      e = e.trim();
      if (e.startsWith("-")) {
        v = false;
        e = e.slice(1).trim();
      }
      if (e) events[e] = v;
    }
  }

  preset.events = events;

  if (!preset.provision) throw new Error("Invalid preset provision");

  const configuration = {
    type: "provision",
    name: preset.provision,
    args: null as string[] | null,
  };

  // Stored as strings, which the CWMP cache parses
  if (preset.provisionArgs)
    configuration.args = parseList(preset.provisionArgs as string).map(String);

  delete preset.provision;
  delete preset.provisionArgs;
  preset.configurations = [configuration];
  return preset as unknown as MongoTypes.Preset;
}

interface QueryOptions {
  projection?: any;
  skip?: number;
  limit?: number;
  sort?: {
    [param: string]: number;
  };
}

// The browser compares rows by these to tell which ones it has, so they must be
// sent exactly as stored
const SORTABLE_FIELDS: Record<string, string[]> = {
  config: ["_id", "value"],
  faults: [
    "_id",
    "device",
    "channel",
    "code",
    "message",
    "retries",
    "provisions",
    "timestamp",
    "expiry",
  ],
  files: [
    "_id",
    "metadata.fileType",
    "metadata.oui",
    "metadata.productClass",
    "metadata.version",
  ],
  permissions: ["_id", "role", "resource", "access", "filter", "validate"],
  presets: ["_id", "channel", "weight", "schedule"],
  provisions: ["_id", "script"],
  tasks: ["_id", "name", "device", "timestamp", "expiry"],
  uploads: ["_id"],
  users: ["_id", "roles"],
  views: ["_id", "script"],
  virtualParameters: ["_id", "script"],
};

function isSortable(resource: string, field: string): boolean {
  const path = Path.parse(field);
  if (resource !== "devices") return SORTABLE_FIELDS[resource].includes(field);
  // Any parameter, but not its attributes or names that only the database uses
  return !path.attrLength && !/(^|\.)_/.test(field);
}

export function query(
  resource: string,
  filter: Expression,
  options: QueryOptions = {},
): AsyncGenerator<any, void, undefined> {
  const now = Date.now();
  filter = filter.evaluate((e) => {
    if (e instanceof Expression.FunctionCall) {
      if (e.name === "NOW") return new Expression.Literal(now);
    }
    return e;
  });

  // Mongo only rejects these once results are being streamed
  if ((options.skip ?? 0) < 0) throw new Error("Invalid skip");
  // The largest weights come first
  const sort = Object.entries(options.sort ?? {}).sort(
    (a, b) => Math.abs(b[1]) - Math.abs(a[1]),
  );
  if (sort.length > 32 || sort.some(([, v]) => !v))
    throw new Error("Invalid sort");
  for (const [k] of sort) {
    if (!isSortable(resource, k))
      throw new Error(`Cannot sort ${resource} by ${k}`);
  }
  for (const k of Object.keys(options.projection ?? {})) Path.parse(k);

  let mongoSort = Object.fromEntries(sort.map(([k, v]) => [k, Math.sign(v)]));
  if (resource === "devices") mongoSort = processDeviceSort(mongoSort);

  // Built now so an invalid filter throws before any results are streamed. Only
  // devices have sort fields that MongoDB sorts differently than expressions do.
  const queries = toSortedQueries(
    filter,
    resource === "devices" ? mongoSort : {},
    resource,
  );
  return find(resource, queries, { ...options, sort: mongoSort });
}

async function* find(
  resource: string,
  queries: SortedQuery[],
  options: QueryOptions,
): AsyncGenerator<any, void, undefined> {
  if (!queries.length) return;

  const collection = collections[resource as keyof typeof collections];
  // Even a single query needs MergeCursor if it has constants, which it leaves out
  // of the sort so that MongoDB can use an index
  const cursor =
    queries.length > 1 || Object.keys(queries[0].constants).length
      ? new MergeCursor(collection, queries)
      : collection.find(queries[0].filter);
  if (options.projection) {
    let projection = options.projection;
    if (resource === "devices")
      projection = processDeviceProjection(options.projection);

    if (resource === "presets") projection.configurations = 1;
    projection = optimizeProjection(projection);
    cursor.project(projection);
  }

  if (resource === "users")
    (cursor as FindCursor).project({ password: 0, salt: 0 });

  if (options.skip) cursor.skip(options.skip);
  // MongoDB ignores a limit's sign, but MergeCursor doesn't
  if (options.limit) cursor.limit(Math.abs(options.limit));

  if (options.sort) cursor.sort(options.sort as Record<string, 1 | -1>);

  for await (let doc of cursor as AsyncIterable<any>) {
    if (resource === "devices") doc = flattenDevice(doc);
    else if (resource === "faults") doc = flattenFault(doc);
    else if (resource === "tasks") doc = flattenTask(doc);
    else if (resource === "presets") doc = flattenPreset(doc);
    else if (resource === "files") doc = flattenFile(doc);
    else if (resource === "uploads") doc = flattenUpload(doc);

    yield doc;
  }
}

export function count(resource: string, filter: Expression): Promise<number> {
  const collection = collections[resource as keyof typeof collections];
  const now = Date.now();
  filter = filter.evaluate((e) => {
    if (e instanceof Expression.FunctionCall) {
      if (e.name === "NOW") return new Expression.Literal(now);
    }
    return e;
  });
  const q = toMongoQuery(filter, resource);
  if (!q) return Promise.resolve(0);
  return collection.countDocuments(q);
}

export async function updateDeviceTags(
  deviceId: string,
  tags: Record<string, boolean>,
): Promise<void> {
  const add = [];
  const pull = [];

  for (let [tag, onOff] of Object.entries(tags)) {
    tag = tag.trim();
    if (onOff) add.push(tag);
    else pull.push(tag);
  }
  // Mongo doesn't allow $addToSet and $pullAll on the same field at once
  if (add.length) {
    await collections.devices.updateOne(
      { _id: deviceId },
      { $addToSet: { _tags: { $each: add } } },
    );
  }
  if (pull.length) {
    await collections.devices.updateOne(
      { _id: deviceId },
      { $pullAll: { _tags: pull } },
    );
  }
}

export async function putPreset(
  id: string,
  object: Record<string, unknown>,
): Promise<void> {
  const p = preProcessPreset(object);
  validatePreset(p);
  await collections.presets.replaceOne({ _id: id }, p, { upsert: true });
}

export async function deletePreset(id: string): Promise<void> {
  await collections.presets.deleteOne({ _id: id });
}

export async function putProvision(
  id: string,
  object: { script: string },
): Promise<void> {
  try {
    new Script(`"use strict";(function(){\n${object.script}\n})();`, {
      filename: id,
      lineOffset: -1,
    });
  } catch (err) {
    if (!(err instanceof Error)) throw err;
    if (err.stack?.startsWith(`${id}:`)) {
      return Promise.reject(
        new Error(`${err.name} at ${err.stack.split("\n", 1)[0]}`),
      );
    }
    return Promise.reject(err);
  }
  await collections.provisions.replaceOne({ _id: id }, object, {
    upsert: true,
  });
}

export async function deleteProvision(id: string): Promise<void> {
  await collections.provisions.deleteOne({ _id: id });
}

export async function putVirtualParameter(
  id: string,
  object: { script: string },
): Promise<void> {
  try {
    new Script(`"use strict";(function(){\n${object.script}\n})();`, {
      filename: id,
      lineOffset: -1,
    });
  } catch (err) {
    if (!(err instanceof Error)) throw err;
    if (err.stack?.startsWith(`${id}:`)) {
      return Promise.reject(
        new Error(`${err.name} at ${err.stack.split("\n", 1)[0]}`),
      );
    }
    return Promise.reject(err);
  }
  await collections.virtualParameters.replaceOne({ _id: id }, object, {
    upsert: true,
  });
}

export async function deleteVirtualParameter(id: string): Promise<void> {
  await collections.virtualParameters.deleteOne({ _id: id });
}

export async function putConfig(
  id: string,
  object: WithoutId<MongoTypes.Config>,
): Promise<void> {
  // The CWMP and UI caches parse every value
  Expression.parse(object.value);
  await collections.config.replaceOne({ _id: id }, object, { upsert: true });
}

export async function deleteConfig(id: string): Promise<void> {
  await collections.config.deleteOne({ _id: id });
}

export async function putPermission(
  id: string,
  object: WithoutId<MongoTypes.Permission>,
): Promise<void> {
  await collections.permissions.replaceOne({ _id: id }, object, {
    upsert: true,
  });
}

export async function deletePermission(id: string): Promise<void> {
  await collections.permissions.deleteOne({ _id: id });
}

export async function putUser(
  id: string,
  object: Partial<WithoutId<MongoTypes.User>>,
): Promise<void> {
  // update instead of replace to keep the password if not set by user
  await collections.users.updateOne(
    { _id: id },
    { $set: object },
    { upsert: true },
  );
}

export async function deleteUser(id: string): Promise<void> {
  await collections.users.deleteOne({ _id: id });
}

export function downloadFile(filename: string): Readable {
  return filesBucket.openDownloadStreamByName(filename);
}

export function putFile(
  filename: string,
  metadata: Record<string, string>,
  contentStream: Readable,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const uploadStream = filesBucket.openUploadStreamWithId(
      filename as unknown as ObjectId,
      filename,
      {
        metadata: metadata,
      },
    );

    let readableEnded = false;
    contentStream.on("end", () => {
      readableEnded = true;
    });
    contentStream.on("close", () => {
      // In Node versions prior to 15, the stream will not emit an error if the
      // connection is closed before the stream is finished.
      // For Node 12.9+ we can just use stream.readableEnded
      if (!readableEnded)
        uploadStream.destroy(new Error("Stream closed prematurely"));
    });

    contentStream.on("error", (err) => {
      uploadStream.destroy(err);
    });

    uploadStream.on("error", reject);
    uploadStream.on("finish", resolve);
    contentStream.pipe(uploadStream);
  });
}

export async function deleteFile(filename: string): Promise<void> {
  await filesBucket.delete(filename as any);
}

export async function deleteFault(id: string): Promise<void> {
  await collections.faults.deleteOne({ _id: id });
}

export async function deleteTask(id: ObjectId): Promise<void> {
  await collections.tasks.deleteOne({ _id: id });
}
export async function deleteUpload(filename: string): Promise<void> {
  await uploadsBucket.delete(filename as any);
}

export function getUploadBlob(filename: string): Readable {
  return uploadsBucket.openDownloadStreamByName(filename);
}

export async function deleteDeviceUploads(deviceId: string): Promise<void> {
  const files = await collections.uploads
    .find({
      _id: {
        $regex: `^${escapeRegExp(deviceId)}\\/`,
      },
    })
    .toArray();
  await Promise.all(files.map((f) => uploadsBucket.delete(f["_id"] as any)));
}

export async function putView(
  id: string,
  object: { script: string },
): Promise<void> {
  const err = await validateViewScript(id, object.script);
  if (err) throw new Error(err);
  await collections.views.replaceOne({ _id: id }, object, {
    upsert: true,
  });
}

export async function deleteView(id: string): Promise<void> {
  await collections.views.deleteOne({ _id: id });
}
