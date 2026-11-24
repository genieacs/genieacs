import Expression, { Value } from "../common/expression.ts";
import Path from "../common/path.ts";
import { encodeTag } from "../util.ts";
import { Preset } from "./types.ts";

// Optimize projection by removing overlaps
// This can modify the object
export function optimizeProjection(obj: { [path: string]: 1 }): {
  [path: string]: 1;
} {
  if (obj[""]) return { "": obj[""] };

  const keys = Object.keys(obj).sort();
  if (keys.length <= 1) return obj;

  for (let i = 1; i < keys.length; ++i) {
    const a = keys[i - 1];
    const b = keys[i];
    if (b.startsWith(a)) {
      if (b.charAt(a.length) === "." || b.charAt(a.length - 1) === ".") {
        delete obj[b];
        keys.splice(i--, 1);
      }
    }
  }
  return obj;
}

export function convertOldPrecondition(q: Record<string, unknown>): Expression {
  function recursive(_query: Record<string, unknown>): Expression {
    let res: Expression = new Expression.Literal(true);
    for (const [k, v] of Object.entries(_query)) {
      if (k[0] === "$") {
        if (k === "$and") {
          for (const vv of Object.values(v as Record<string, unknown>))
            res = Expression.and(res, recursive(vv as Record<string, unknown>));
        } else if (k === "$or") {
          let or: Expression = new Expression.Literal(false);
          for (const vv of Object.values(v as Record<string, unknown>))
            or = Expression.or(or, recursive(vv as Record<string, unknown>));
          res = Expression.and(res, or);
        } else {
          throw new Error(`Operator ${k} not supported`);
        }
      } else if (k === "_tags") {
        if (typeof v === "object") {
          if (Array.isArray(v)) throw new Error(`Invalid type`);
          const vObj = v as Record<string, unknown>;
          for (const [op, val] of Object.entries(vObj)) {
            if (op === "$ne") {
              if (typeof vObj["$ne"] !== "string")
                throw new Error("Only string values are allowed for _tags");
              res = Expression.and(
                res,
                new Expression.Unary(
                  "IS NULL",
                  new Expression.Parameter(
                    Path.parse(`Tags.${encodeTag(val as string)}`),
                  ),
                ),
              );
            } else if (op === "$eq") {
              if (typeof vObj["$eq"] !== "string")
                throw new Error("Only string values are allowed for _tags");
              res = Expression.and(
                res,
                new Expression.Unary(
                  "IS NOT NULL",
                  new Expression.Parameter(
                    Path.parse(`Tags.${encodeTag(val as string)}`),
                  ),
                ),
              );
            } else {
              throw new Error(`Invalid tag query`);
            }
          }
        } else {
          res = Expression.and(
            res,
            new Expression.Unary(
              "IS NOT NULL",
              new Expression.Parameter(
                Path.parse(`Tags.${encodeTag(v as string)}`),
              ),
            ),
          );
        }
      } else if (k.startsWith("Tags.")) {
        let exists: boolean;
        const vObj = v as Record<string, unknown>;
        if (typeof v === "boolean") exists = v;
        else if (vObj.hasOwnProperty("$eq")) exists = !!vObj["$eq"];
        else if (vObj.hasOwnProperty("$ne")) exists = !vObj["$ne"];
        else if (vObj.hasOwnProperty("$exists")) exists = !!vObj["$exists"];
        else throw new Error(`Invalid tag query`);

        res = Expression.and(
          res,
          new Expression.Unary(
            exists ? "IS NOT NULL" : "IS NULL",
            new Expression.Parameter(Path.parse(k)),
          ),
        );
      } else if (typeof v === "object") {
        if (Array.isArray(v)) throw new Error(`Invalid type`);
        for (const [kk, vv] of Object.entries(v as Record<string, unknown>)) {
          const lit = new Expression.Literal(vv as Value);
          if (kk === "$eq") {
            res = Expression.and(
              res,
              new Expression.Binary(
                "=",
                new Expression.Parameter(Path.parse(k)),
                lit,
              ),
            );
          } else if (kk === "$ne") {
            const p = new Expression.Parameter(Path.parse(k));
            res = Expression.and(
              res,
              Expression.or(
                new Expression.Binary("<>", p, lit),
                new Expression.Unary("IS NULL", p),
              ),
            );
          } else if (kk === "$lt") {
            res = Expression.and(
              res,
              new Expression.Binary(
                "<",
                new Expression.Parameter(Path.parse(k)),
                lit,
              ),
            );
          } else if (kk === "$lte") {
            res = Expression.and(
              res,
              new Expression.Binary(
                "<=",
                new Expression.Parameter(Path.parse(k)),
                lit,
              ),
            );
          } else if (kk === "$gt") {
            res = Expression.and(
              res,
              new Expression.Binary(
                ">",
                new Expression.Parameter(Path.parse(k)),
                lit,
              ),
            );
          } else if (kk === "$gte") {
            res = Expression.and(
              res,
              new Expression.Binary(
                ">=",
                new Expression.Parameter(Path.parse(k)),
                lit,
              ),
            );
          } else {
            throw new Error(`Operator ${kk} not supported`);
          }
          if (!["string", "number", "boolean"].includes(typeof vv))
            throw new Error(`Invalid value for ${kk} operator`);
        }
      } else {
        res = Expression.and(
          res,
          new Expression.Binary(
            "=",
            new Expression.Parameter(Path.parse(k)),
            new Expression.Literal(v as Value),
          ),
        );
      }
    }
    return res;
  }

  // empty filter
  if (!Object.keys(q).length) return new Expression.Literal(true);

  return recursive(q);
}

// Either an expression or the old JSON query format
export function parsePrecondition(precondition: string): Expression {
  try {
    return Expression.parse(precondition);
  } catch {
    return convertOldPrecondition(JSON.parse(precondition));
  }
}

// Value types of each configuration type's properties besides type
const CONFIGURATION_PROPERTIES: Record<string, Record<string, string[]>> = {
  age: { name: ["string"], age: ["number"] },
  value: { name: ["string"], value: ["boolean", "number", "string"] },
  add_tag: { tag: ["string"] },
  delete_tag: { tag: ["string"] },
  provision: { name: ["string"], args: ["object"] },
  add_object: { name: ["string"], object: ["string"] },
  delete_object: { name: ["string"], object: ["string"] },
};

const CONFIGURATION_TYPES = new Set<unknown>(
  Object.keys(CONFIGURATION_PROPERTIES),
);

// Value type of each preset property
const PRESET_PROPERTIES: Record<string, string> = {
  _id: "string",
  weight: "number",
  channel: "string",
  events: "object",
  configurations: "object",
  schedule: "string",
  precondition: "string",
};

// Throws for an invalid preset, including one with properties it doesn't use
export function validatePreset(preset: Preset): void {
  if (typeof preset !== "object" || !preset)
    throw new Error("Preset must be an object");

  for (const [k, v] of Object.entries(preset)) {
    if (
      !Object.hasOwn(PRESET_PROPERTIES, k) ||
      (v != null && typeof v !== PRESET_PROPERTIES[k])
    )
      throw new Error(`Invalid '${k}' property`);
  }

  if (preset.precondition) {
    try {
      parsePrecondition(preset.precondition);
    } catch {
      // Neither format can parse or convert it
      throw new Error("Invalid precondition");
    }
  }

  // Mongo can't store a key with a NUL byte or, before 5.0, a leading "$"
  if (
    Array.isArray(preset.events) ||
    Object.entries(preset.events ?? {}).some(
      ([k, v]) => k.includes("\0") || k[0] === "$" || typeof v !== "boolean",
    )
  )
    throw new Error("Invalid events");

  if (!Array.isArray(preset.configurations))
    throw new Error("Invalid configurations");

  for (const c of preset.configurations) {
    if (!CONFIGURATION_TYPES.has(c?.type))
      throw new Error("Invalid configuration type");

    const types = CONFIGURATION_PROPERTIES[c.type];
    for (const [k, v] of Object.entries(c)) {
      if (
        k !== "type" &&
        (!Object.hasOwn(types, k) ||
          (v != null && !types[k].includes(typeof v)))
      )
        throw new Error(`Invalid configuration property '${k}'`);
    }

    if (c.type !== "provision" || !c.args) continue;
    if (!Array.isArray(c.args)) throw new Error("Invalid provision arguments");
    for (const a of c.args) {
      try {
        Expression.parse(a);
      } catch {
        throw new Error("Invalid provision arguments");
      }
    }
  }
}
