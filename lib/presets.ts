import * as crypto from "node:crypto";
import Expression, { Value } from "./common/expression.ts";
import Path from "./common/path.ts";
import * as MongoTypes from "./db/types.ts";
import { convertOldPrecondition } from "./db/util.ts";
import * as logger from "./logger.ts";
import * as scheduling from "./scheduling.ts";
import { Preset } from "./types.ts";

// Arguments are stored as plain values, the same as in v1.2. Anything other than
// a constant is stored as an object since a string would be ambiguous.
export function serializeArgument(e: Expression): unknown {
  if (e instanceof Expression.Literal) return e.value;
  return { expression: e.toString() };
}

export function parseArgument(arg: unknown): Expression {
  if (arg == null) return new Expression.Literal(null);
  if (["string", "number", "boolean"].includes(typeof arg))
    return new Expression.Literal(arg as Value);
  // How v1.2 represents expressions, e.g. ["PARAM", "DeviceID.SerialNumber"]
  if (Array.isArray(arg)) {
    const [operator, ...operands] = arg;
    if (operator === "PARAM" && typeof operands[0] === "string")
      return new Expression.Parameter(Path.parse(operands[0]));
    if (operator === "FUNC" && typeof operands[0] === "string")
      return new Expression.FunctionCall(
        operands[0],
        operands.slice(1).map(parseArgument),
      );
    if (["AND", "OR", "||", "+", "-", "*", "/", "%"].includes(operator))
      return operands
        .map(parseArgument)
        .reduce((a, b) => new Expression.Binary(operator, a, b));
  } else {
    const { expression } = arg as Record<string, unknown>;
    if (typeof expression === "string") return Expression.parse(expression);
  }
  throw new Error(`Invalid argument ${JSON.stringify(arg)}`);
}

export function parsePrecondition(precondition: string): Expression {
  let res: Expression;
  try {
    res = Expression.parse(precondition);
  } catch (err) {
    let query: unknown;
    try {
      query = JSON.parse(precondition);
    } catch {
      // Not in the old format either
      throw err;
    }
    res = convertOldPrecondition(query as Record<string, unknown>);
  }
  // Simplify expression
  return res.evaluate((e) => e);
}

function parseSchedule(id: string, value: string): Preset["schedule"] {
  const parts = value.trim().split(/\s+/);
  const schedule = {
    md5: crypto.createHash("md5").update(value).digest("hex"),
    duration: 0,
    schedule: null as any,
  };

  try {
    schedule.duration = +parts.shift()! * 1000;
    schedule.schedule = scheduling.parseCron(parts.join(" "));
  } catch {
    logger.warn({
      message: "Invalid preset schedule",
      preset: id,
      schedule: value,
    });
    schedule.schedule = false;
  }
  return schedule;
}

// Throws an error if the preset can't be used
export function compilePreset(
  preset: MongoTypes.Preset,
  objects: MongoTypes.Object[],
): Preset {
  const literal = (v: unknown): Expression =>
    new Expression.Literal(v as Value);
  const provisions: Preset["provisions"] = [];

  if (!Array.isArray(preset.configurations))
    throw new Error("Property 'configurations' must be an array");

  // Generate provisions from the old configuration format
  for (const c of preset.configurations) {
    if (!c || typeof c !== "object")
      throw new Error("Configurations must be objects");
    switch (c.type) {
      case "age":
        provisions.push(["refresh", literal(c.name), literal(+c.age)]);
        break;

      case "value":
        provisions.push(["value", literal(c.name), literal(c.value)]);
        break;

      case "add_tag":
        provisions.push(["tag", literal(c.tag), literal(true)]);
        break;

      case "delete_tag":
        provisions.push(["tag", literal(c.tag), literal(false)]);
        break;

      case "provision": {
        const args = c.args ?? [];
        if (!Array.isArray(args))
          throw new Error("Property 'args' must be an array");
        if (typeof c.name !== "string" || !c.name)
          throw new Error("Missing 'name' property");
        provisions.push([c.name, ...args.map(parseArgument)]);
        break;
      }

      case "add_object":
      case "delete_object":
        for (const obj of objects) {
          if (obj["_id"] !== c.object) continue;
          const keys = obj["_keys"]!;
          const alias = keys
            .map((k) => `${k}:${JSON.stringify(obj[k])}`)
            .join(",");
          const p = `${c.name}.[${alias}]`;
          const isAdd = c.type === "add_object";
          provisions.push(["instances", literal(p), literal(+isAdd)]);
          if (!isAdd) continue;

          for (const k in obj) {
            if (!k.startsWith("_") && !keys.includes(k))
              provisions.push(["value", literal(`${p}.${k}`), literal(obj[k])]);
          }
        }
        break;

      default: {
        const exhaustiveCheck: never = c;
        throw new Error(
          `Unknown configuration type '${exhaustiveCheck["type"]}'`,
        );
      }
    }
  }

  const { precondition, schedule } = preset;
  for (const [name, value] of Object.entries({ precondition, schedule }))
    if (value != null && typeof value !== "string")
      throw new Error(`Property '${name}' must be a string`);

  return {
    name: preset._id,
    channel: preset.channel || "default",
    schedule: schedule ? parseSchedule(preset._id, schedule) : undefined,
    events: preset.events || {},
    precondition: precondition
      ? parsePrecondition(precondition)
      : new Expression.Literal(true),
    provisions,
  };
}
