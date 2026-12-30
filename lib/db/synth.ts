import { Filter } from "mongodb";
import { EJSON } from "bson";
import { complement } from "espresso-iisojs";
import {
  likeMatches,
  likePrefix,
  parseLikePattern,
} from "../common/expression/parser.ts";
import Expression, { Value } from "../common/expression.ts";
import { decodeTag, encodeTag } from "../util.ts";
import {
  SynthContextBase,
  likeDisjoint,
  likeImplies,
  Clause,
} from "../common/expression/synth.ts";
import normalize from "../common/expression/normalize.ts";
import { casefold } from "../common/expression/casefold.ts";
import {
  CASE_FUNCTIONS,
  TYPE_ORDER,
  asType,
  compare,
  compareValues,
  compareStrings,
  typedOperands,
} from "../common/expression/evaluate.ts";

type Minterm = number[];

// Literals of a MongoDB clause's variable: the clause matches, or it doesn't
const trueLit = (v: number): number => (v << 1) ^ 1;
const falseLit = (v: number): number => v << 1;
const notLit = (lit: number): number => lit ^ 1;
const isTrueLit = (lit: number): boolean => !!(lit & 1);
const litVar = (lit: number): number => lit >> 1;

type MongoType = "bool" | "number" | "string" | "date" | "objectId";

// The field types a query can drop each cast for, as it changes nothing
// compared: a date is already its timestamp
const CAST_TYPES = {
  BOOLEAN: ["bool"],
  NUMBER: ["number", "date"],
  STRING: ["string"],
};

// The field types of each expression type, in the order expressions compare
// them (a date is its timestamp, an ObjectId a string)
const TYPE_FIELDS: MongoType[][] = [
  ["number", "date"],
  ["string", "objectId"],
  ["bool"],
];

// The latest Date, and the earliest if negative
const MAX_DATE = 8.64e15;

// Each one doubles the queries
const MAX_MIXED_SORT_FIELDS = 4;

// The tag that a parameter is for, or null if it isn't named as a tag would be
function getTag(param: string): string | null {
  if (!param.startsWith("Tags.")) return null;
  const name = param.slice("Tags.".length);
  const tag = decodeTag(name);
  return encodeTag(tag) === name ? tag : null;
}

function getParam(exp: Expression, collection: string): string {
  if (exp instanceof Expression.Cast) {
    const p = getParam(exp.operand, collection);
    const types = CAST_TYPES[exp.type];
    if (!getTypes(p, collection).every((t) => types.includes(t)))
      throw new Error("Invalid query expression");
    return p;
  }

  if (!(exp instanceof Expression.Parameter))
    throw new Error("Left-hand operand must be a parameter");

  const p = exp.path.toString();
  if (collection === "devices") {
    if (p === "DeviceID.ID") return "_id";
    else if (p.startsWith("DeviceID.")) return "_deviceId._" + p.slice(9);
    else if (p === "Events.Inform") return "_lastInform";
    else if (p === "Events.Registered") return "_registered";
    else if (p === "Events.0_BOOTSTRAP") return "_lastBootstrap";
    else if (p === "Events.1_BOOT") return "_lastBoot";
    // Tags are in _tags, which getTagMinterms() queries
    else if (getTag(p) != null) throw new Error("Invalid query expression");
    else if (!p.endsWith("._value")) return `${p}._value`;
  }

  return p;
}

// The field exp reads, and the types it can have there, fewer through
// AS_NUMBER() and the like
function getField(exp: Expression, collection: string): [string, MongoType[]] {
  const t = asType(exp);
  if (!t) {
    const p = getParam(exp, collection);
    return [p, getTypes(p, collection)];
  }
  const [arg] = (exp as Expression.FunctionCall).args;
  const [p, types] = getField(arg, collection);
  const kept = TYPE_FIELDS[TYPE_ORDER.indexOf(t)];
  return [p, types.filter((type) => kept.includes(type))];
}

function getTypes(parameter: string, collection: string): MongoType[] {
  if (collection === "devices") {
    if (parameter === "_id") return ["string"];
    if (parameter === "_lastInform") return ["date"];
    if (parameter === "_registered") return ["date"];
    if (parameter === "_lastBootstrap") return ["date"];
    if (parameter === "_lastBoot") return ["date"];
    if (parameter.startsWith("_deviceId.")) return ["string"];
    if (parameter === "Reboot._value") return ["date"];
    if (parameter === "FactoryReset._value") return ["date"];
    if (parameter.endsWith("_timestamp")) return ["date"];
    if (parameter.startsWith("Downloads.")) {
      if (parameter.endsWith("Download._value")) return ["date"];
      if (parameter.endsWith("Time._value")) return ["date"];
      if (parameter.endsWith("Name._value")) return ["string"];
      if (parameter.endsWith("Type._value")) return ["string"];
    }
    if (parameter.startsWith("Tags.")) return ["bool"];
    if (parameter.endsWith("_value"))
      return ["bool", "number", "date", "string"];
  } else if (collection === "tasks") {
    if (parameter === "_id") return ["objectId"];
    if (parameter === "timestamp") return ["date"];
    if (parameter === "expiry") return ["date"];
    if (parameter === "name") return ["string"];
    if (parameter === "device") return ["string"];
  } else if (collection === "faults") {
    if (parameter === "_id") return ["string"];
    if (parameter === "timestamp") return ["date"];
    if (parameter === "expiry") return ["date"];
    if (parameter === "code") return ["string"];
    if (parameter === "retries") return ["number"];
    if (parameter === "channel") return ["string"];
    if (parameter === "device") return ["string"];
    if (parameter === "message") return ["string"];
  } else if (collection === "users") {
    if (parameter === "_id") return ["string"];
    if (parameter === "roles") return ["string"];
    else if (parameter === "password")
      throw new Error("Cannot query restricted parameters");
    else if (parameter === "salt")
      throw new Error("Cannot query restricted parameters");
  } else if (collection === "config") {
    if (parameter === "_id") return ["string"];
    else if (parameter === "value") return ["string"];
  } else if (collection === "files") {
    if (parameter === "_id") return ["string"];
    if (parameter === "metadata.fileType") return ["string"];
    if (parameter === "metadata.oui") return ["string"];
    if (parameter === "metadata.productClass") return ["string"];
    if (parameter === "metadata.version") return ["string"];
  } else if (collection === "permissions") {
    if (parameter === "_id") return ["string"];
    if (parameter === "role") return ["string"];
    if (parameter === "resource") return ["string"];
    if (parameter === "access") return ["number"];
    if (parameter === "filter") return ["string"];
    if (parameter === "validate") return ["string"];
  } else if (collection === "presets") {
    if (parameter === "_id") return ["string"];
    if (parameter === "weight") return ["number"];
    if (parameter === "channel") return ["string"];
    if (parameter === "precondition") return ["string"];
    if (parameter.startsWith("events.")) return ["bool"];
  } else if (collection === "provisions") {
    if (parameter === "_id") return ["string"];
    if (parameter === "script") return ["string"];
  } else if (collection === "virtualParameters") {
    if (parameter === "_id") return ["string"];
    if (parameter === "script") return ["string"];
  }

  if (parameter === "_id") return ["objectId", "string"];
  return ["bool", "number", "date", "string"];
}

function roundOid(oid: string, roundUp: boolean): string | null {
  const match = (oid.match(/^[0-9a-f]*/)?.[0] ?? "").slice(0, 24);
  let num = BigInt("0x0" + match);
  let lastChar = 0;
  if (oid.length > match.length) lastChar += oid.charCodeAt(match.length);
  if (match.length < 24) lastChar -= 48;
  if (lastChar > 0 && roundUp) num++;
  num <<= BigInt(4 * (24 - match.length));
  if (lastChar < 0 && !roundUp) --num;
  const str = num.toString(16);
  if (str.length > 24 || str.startsWith("-")) return null;
  return str.padStart(24, "0");
}

function groupBy<T, K>(
  input: T[],
  callback: (item: T) => K,
): Iterable<[K, T[]]> {
  const groups = new Map<K, T[]>();
  for (const item of input) {
    const key = callback(item);
    let arr = groups.get(key);
    if (!arr) groups.set(key, (arr = []));
    arr.push(item);
  }

  return groups.entries();
}

abstract class MongoClause {
  abstract readonly parameter: string;
  abstract toQuery(truthy: boolean): Filter<unknown>;
  toString(): string {
    return JSON.stringify(this.toQuery(true));
  }
}

class MongoClauseArray extends MongoClause {
  constructor(
    public readonly parameter: string,
    public readonly value: string,
  ) {
    super();
  }

  toQuery(truthy: boolean): Filter<unknown> {
    if (truthy) return { [this.parameter]: { $eq: this.value } };
    else return { [this.parameter]: { $ne: this.value } };
  }
}

type CompareOp = "$eq" | "$gt" | "$lt" | "$gte" | "$lte";

// The operator to use against a bound for a constant below it (side < 0) or
// above it (side > 0), when no stored value lies between the two
function shiftOp(op: CompareOp, side: number): CompareOp {
  if (side < 0) return op === "$gt" ? "$gte" : op === "$lte" ? "$lt" : op;
  if (side > 0) return op === "$lt" ? "$lte" : op === "$gte" ? "$gt" : op;
  return op;
}

// The operator and bound that compare stored whole numbers from min to max
// with c as op does, or null if none can equal c
function wholeBound(
  op: CompareOp,
  c: number,
  min: number,
  max: number,
): [CompareOp, number] | null {
  const d = Math.min(Math.max(Math.floor(c), min), max);
  const o = shiftOp(op, Math.sign(c - d));
  return o !== "$eq" || d === c ? [o, d] : null;
}

class MongoClauseCompare<T> extends MongoClause {
  constructor(
    public readonly parameter: string,
    public readonly op: CompareOp,
    public readonly value: T,
    public readonly type: "" | MongoType,
  ) {
    super();
  }

  toQuery(truthy: boolean): Filter<unknown> {
    let v: any = this.value;
    if (this.type === "date" && typeof v === "number")
      v = { $date: new Date(v).toISOString() };
    if (this.type === "objectId" && typeof v === "string") v = { $oid: v };

    if (truthy) return { [this.parameter]: { [this.op]: v } };
    else if (this.op === "$eq") return { [this.parameter]: { $ne: v } };
    else return { [this.parameter]: { $not: { [this.op]: v } } };
  }
}

class MongoClauseType extends MongoClause {
  constructor(
    public readonly parameter: string,
    public readonly type: MongoType,
  ) {
    super();
  }

  toQuery(truthy: boolean): Filter<unknown> {
    if (truthy) return { [this.parameter]: { $type: this.type } };
    else return { [this.parameter]: { $not: { $type: this.type } } };
  }
}

class MongoClauseLike extends MongoClause {
  constructor(
    public readonly parameter: string,
    public readonly pattern: string[],
    // Whether it matches CASEFOLD() of the parameter
    public readonly folded: boolean,
  ) {
    super();
  }

  toQuery(truthy: boolean): Filter<unknown> {
    const esc = (c: string): string =>
      c.replace(/[\\^$.*+?()[\]{}|-]/g, "\\$&");
    const re = (p: string[]): string =>
      p.map((c) => (c === "\\_" ? "." : esc(c))).join("");
    // The parts between each %
    const parts: string[][] = [[]];
    for (const c of this.pattern)
      if (c === "\\%") parts.push([]);
      else parts[parts.length - 1].push(c);
    const last = parts.length > 1 ? parts.pop()! : null;
    // The leftmost place of each middle part, scanned possessively, as
    // backtracking can take exponential time or hit the engine's limit
    const middle = parts.slice(1).map((part) => {
      let u = 0;
      while (part[u] === "\\_") ++u;
      const skip = u ? `.{${u}}` : "";
      if (u === part.length) return skip;
      const c = esc(part[u]);
      const rest = re(part.slice(u + 1));
      if (!rest) return `${skip}[^${c}]*+${c}`;
      return `${skip}(?:[^${c}]*+${c}(?!${rest}))*+[^${c}]*+${c}${rest}`;
    });
    // \z, as $ also matches before a final newline
    const end = last == null ? "\\z" : last.length ? `.*${re(last)}\\z` : "";
    const pattern = `^${re(parts[0])}${middle.join("")}${end}`;
    const options = this.folded ? "is" : "s";
    if (truthy) {
      return { [this.parameter]: { $regularExpression: { options, pattern } } };
    } else {
      return {
        [this.parameter]: {
          $not: { $regularExpression: { options, pattern } },
        },
      };
    }
  }
}

// Leaves out the variables of a don't-care set that are unlikely to shorten the
// result, going by the rules alone. They make long lists slow.
function pruneDcSet(minterms: Minterm[], dcSet: Minterm[]): Minterm[] {
  const used = new Set(minterms.flat().map(litVar));
  const kept = new Set(used);
  // A variable can only replace two others that a rule relates it to
  for (const rule of dcSet) {
    if (rule.filter((l) => used.has(litVar(l))).length > 1)
      for (const l of rule) kept.add(litVar(l));
  }

  // What each literal implies, from the rules of two
  const implied = new Map<number, Set<number>>();
  for (const [a, b] of dcSet.filter((rule) => rule.length === 2)) {
    for (const [l1, l2] of [
      [a, b],
      [b, a],
    ]) {
      if (!implied.has(l1)) implied.set(l1, new Set());
      implied.get(l1)!.add(notLit(l2));
    }
  }

  // Bias may prefer an equivalent variable
  for (const v of kept) {
    for (const l of implied.get(trueLit(v)) ?? [])
      if (implied.get(l)?.has(trueLit(v))) kept.add(litVar(l));
  }

  const res = dcSet.filter((rule) => rule.every((l) => kept.has(litVar(l))));
  // Relate the ones that were only related through those left out
  for (const l1 of [...kept].flatMap((v) => [trueLit(v), falseLit(v)])) {
    const direct = implied.get(l1);
    const reached = new Set(direct);
    for (const l2 of reached) {
      if (!kept.has(litVar(l2)))
        for (const l3 of implied.get(l2) ?? []) reached.add(l3);
      else if (l1 < notLit(l2) && !direct!.has(l2)) res.push([l1, notLit(l2)]);
    }
  }

  // Two literals that are never TRUE together only affect the result if a
  // minterm has both, or something depends on one of them being FALSE
  const mintermsOf = new Map<number, Minterm[]>();
  for (const m of minterms) {
    for (const l of m) {
      if (!mintermsOf.has(l)) mintermsOf.set(l, []);
      mintermsOf.get(l)!.push(m);
    }
  }
  const literals = new Set([...minterms, ...res].flat());
  return res.filter((rule) => {
    if (rule.length !== 2 || rule.some((l) => literals.has(notLit(l))))
      return true;
    const [m1, m2] = rule.map((l) => mintermsOf.get(l));
    return !m1 || !m2 || m1.some((m) => m2.includes(m));
  });
}

class MongoSynthContext extends SynthContextBase<Clause, MongoClause> {
  constructor(private readonly collection: string) {
    super();
  }

  getMinterms(clause: Clause, res: number): number[][] {
    res = res & 0b111;
    const exp = clause.expression();
    if (clause instanceof Clause.Exp) {
      const expanded = Clause.expandComparison(exp);
      if (expanded) return expanded.getMinterms(this, res);
    }
    const tagged = this.getTagMinterms(exp, res);
    if (tagged) return tagged;
    if (res & (res - 1)) return complement(this.getMinterms(clause, ~res));

    if (res === 0b001) {
      const minterms: number[][] = [];
      for (const dep of clause.getNullables()) {
        const e = dep.operand.expression();
        const tag = this.getTagMinterms(e, 0b001);
        if (tag) {
          minterms.push(...tag);
          continue;
        }
        const typed = typedOperands(e);
        if (typed) {
          for (const [o, type] of typed) {
            const [param, types] = getField(o, this.collection);
            minterms.push(this.notType(param, types, type));
          }
          continue;
        }
        const param = getParam(e, this.collection);
        const c = new MongoClauseCompare(param, "$eq", null, "");
        minterms.push([trueLit(this.getVar(c))]);
      }
      return minterms;
    }

    const truthy = res === 0b100;

    // A field as a condition, FALSE where false, 0, '' or the date at 0
    if (!(exp instanceof Expression.Binary)) {
      let e =
        exp instanceof Expression.Cast && exp.type === "BOOLEAN"
          ? exp.operand
          : exp;
      // Changing case neither empties a string nor fills one
      let s = e;
      while (
        s instanceof Expression.FunctionCall &&
        CASE_FUNCTIONS.includes(s.name)
      )
        s = s.args[0];
      if (s !== e) e = new Expression.FunctionCall("AS_STRING", [s]);
      const [param, types] = getField(e, this.collection);
      const falsy: [MongoType, boolean | number | string][] = [
        ["bool", false],
        ["number", 0],
        ["date", 0],
        ["string", ""],
      ];
      const isFalse = falsy
        .filter(([t]) => types.includes(t))
        .map(([t, v]) => {
          const c = new MongoClauseCompare(param, "$eq", v, t);
          return trueLit(this.getVar(c));
        });
      if (!truthy) return isFalse.map((l) => [l]);
      // Neither FALSE nor NULL
      const [isNull] = this.getMinterms(clause, 0b001);
      return isNull.map((l) => [notLit(l), ...isFalse.map(notLit)]);
    }

    if ([">", "<", "="].includes(exp.operator)) {
      // MongoDB has no CASEFOLD(), but /^abc\z/i matches what folds to 'abc'
      if (
        exp.left instanceof Expression.FunctionCall &&
        exp.left.name === "CASEFOLD"
      ) {
        const rhs = exp.right;
        if (
          exp.operator !== "=" ||
          !(rhs instanceof Expression.Literal && typeof rhs.value === "string")
        )
          throw new Error("Invalid query expression");
        return this.getLikeMinterms(exp.left, [...rhs.value], truthy);
      }

      if (!(exp.right instanceof Expression.Literal))
        throw new Error(`Right-hand operand must be a literal value`);

      const [param, types] = getField(exp.left, this.collection);
      const possibleTypes = new Set(types);

      const rhs = exp.right.value;
      // A fraction between two floats is above or below the nearest one's
      // value, so no stored number equals it
      const side =
        exp.right instanceof Expression.Fraction
          ? compare(
              exp.right,
              Expression.Fraction.from(new Expression.Literal(rhs)),
            )
          : 0;

      if (exp.operator === "=") {
        if (!truthy) {
          // Neither equal nor NULL. Through AS_NUMBER() and the like, not NULL
          // is a choice of types, so either side of rhs is shorter.
          if (asType(exp.left)) {
            return (["<", ">"] as const).flatMap((o) => {
              const e = new Expression.Binary(o, exp.left, exp.right);
              return this.getMinterms(new Clause.Exp(e), 0b100);
            });
          }
          // TRUE is a literal for each type, and $ne also matches NULL
          const ne = this.getMinterms(clause, 0b100).map(([l]) => notLit(l));
          const c = new MongoClauseCompare(param, "$eq", null, "");
          return [[...ne, falseLit(this.getVar(c))]];
        }

        if (side) return [];
      }

      let op: CompareOp =
        exp.operator === "="
          ? "$eq"
          : exp.operator === ">"
            ? truthy
              ? "$gt"
              : "$lte"
            : truthy
              ? "$lt"
              : "$gte";

      op = shiftOp(op, side);

      const clauses: MongoClause[] = [];

      if (typeof rhs === "number") {
        if (possibleTypes.has("number"))
          clauses.push(new MongoClauseCompare(param, op, rhs, "number"));

        // Dates are whole milliseconds in the Date range
        if (possibleTypes.has("date")) {
          const b = wholeBound(op, rhs, -MAX_DATE, MAX_DATE);
          if (b)
            clauses.push(new MongoClauseCompare(param, b[0], b[1], "date"));
        }
      } else if (typeof rhs === "string") {
        if (possibleTypes.has("string"))
          clauses.push(new MongoClauseCompare(param, op, rhs, "string"));

        if (possibleTypes.has("objectId")) {
          const oid = roundOid(rhs, op === "$lt" || op === "$lte");
          if (oid && (op !== "$eq" || oid === rhs))
            clauses.push(new MongoClauseCompare(param, op, oid, "objectId"));
        }
      } else if (typeof rhs === "boolean" && possibleTypes.has("bool")) {
        // The booleans that match, rather than a range of two values
        for (const v of [false, true]) {
          const order = +v - +rhs;
          const matches = {
            $eq: order === 0,
            $gt: order > 0,
            $gte: order >= 0,
            $lt: order < 0,
            $lte: order <= 0,
          }[op];
          if (matches)
            clauses.push(new MongoClauseCompare(param, "$eq", v, "bool"));
        }
      }

      // Every value of the types ordered after or before rhs's
      const i = TYPE_ORDER.indexOf(typeof rhs);
      const others =
        op === "$gt" || op === "$gte"
          ? TYPE_FIELDS.slice(i + 1)
          : op === "$lt" || op === "$lte"
            ? TYPE_FIELDS.slice(0, i)
            : [];
      for (const type of others.flat())
        if (possibleTypes.has(type))
          clauses.push(new MongoClauseType(param, type));

      return clauses.map((c) => [trueLit(this.getVar(c))]);
    } else if (exp.operator === "LIKE") {
      if (
        !(
          exp.right instanceof Expression.Literal &&
          typeof exp.right.value === "string"
        )
      )
        throw new Error("Right-hand operand of 'LIKE' must be a string");
      const pat = exp.right.value;
      let esc: string | undefined;
      if (exp instanceof Expression.Like && exp.escape) {
        if (
          !(
            exp.escape instanceof Expression.Literal &&
            typeof exp.escape.value === "string"
          )
        )
          throw new Error("Escape character of 'LIKE' must be a string");
        esc = exp.escape.value;
      }
      // normalize() has turned an invalid escape into NULL
      const pattern = parseLikePattern(pat, esc);
      return this.getLikeMinterms(exp.left, pattern, truthy);
    } else {
      throw new Error("Invalid query expression");
    }
  }

  // Where exp, a parameter or CASEFOLD() of one, matches a parsed LIKE pattern
  getLikeMinterms(
    exp: Expression,
    pattern: string[],
    truthy: boolean,
  ): number[][] {
    let folded = false;
    if (
      exp instanceof Expression.FunctionCall &&
      CASE_FUNCTIONS.includes(exp.name)
    ) {
      // A regex with the i flag folds case, which UPPER() and LOWER() don't
      // quite do ('ß' is 'SS' in upper case)
      if (exp.name !== "CASEFOLD")
        throw new Error(
          "Use CASEFOLD() rather than UPPER() or LOWER() with LIKE",
        );
      folded = true;
      exp = exp.args[0];
    }
    const param = getParam(exp, this.collection);
    const typeClause = new MongoClauseType(param, "string");
    // Letters CASEFOLD() can't give, so false for any string. Case is checked
    // without the escape characters.
    const text = pattern.join("");
    if (folded && casefold(text) !== text)
      return truthy ? [] : [[trueLit(this.getVar(typeClause))]];
    const c = new MongoClauseLike(param, pattern, folded);
    if (truthy) return [[trueLit(this.getVar(c))]];
    return [[falseLit(this.getVar(c)), trueLit(this.getVar(typeClause))]];
  }

  // Where exp has a value of res, if a tag is all it reads: a tag is TRUE where
  // it's in _tags and NULL elsewhere
  getTagMinterms(exp: Expression, res: number): number[][] | null {
    if (this.collection !== "devices") return null;
    const tags = new Set<string>();
    const values = [true, null].map((v) =>
      exp.evaluate((e) => {
        if (!(e instanceof Expression.Parameter)) return e;
        const tag = getTag(e.path.toString());
        if (tag == null) return e;
        tags.add(tag);
        return new Expression.Literal(v);
      }),
    );
    if (tags.size !== 1) return null;
    const [inTags, notInTags] = values.map((v) => {
      if (!(v instanceof Expression.Literal)) return null;
      return res & (v.value == null ? 0b001 : v.value ? 0b100 : 0b010);
    });
    if (inTags == null || notInTags == null) return null;
    const [tag] = tags;
    const c = this.getVar(new MongoClauseArray("_tags", tag));
    if (inTags && notInTags) return [[]];
    if (inTags) return [[trueLit(c)]];
    if (notInTags) return [[falseLit(c)]];
    return [];
  }

  // Where the field has none of the types of the expression type
  notType(param: string, types: MongoType[], type: string): number[] {
    return TYPE_FIELDS[TYPE_ORDER.indexOf(type)]
      .filter((t) => types.includes(t))
      .map((t) => falseLit(this.getVar(new MongoClauseType(param, t))));
  }

  getDcSet(minterms: Minterm[]): number[][] {
    const dcSet: number[][] = [];

    const vars = new Set(minterms.flat().map(litVar));
    const clauses = Array.from(vars).map((v) => this.getClause(v)!);

    for (const [parameter, clauses2] of groupBy(clauses, (c) => c.parameter)) {
      const comparisons = clauses2.filter(
        (c) => c instanceof MongoClauseCompare && c.value !== null,
      ) as MongoClauseCompare<string | number | boolean>[];

      for (const [type, clauses3] of groupBy(
        comparisons,
        (c) => c.type as MongoType,
      )) {
        const isType = this.getVar(new MongoClauseType(parameter, type));
        if (type === "bool") {
          const [isFalse, isTrue] = [false, true].map((v) =>
            this.getVar(new MongoClauseCompare(parameter, "$eq", v, type)),
          );
          dcSet.push([trueLit(isFalse), trueLit(isTrue)]);
          dcSet.push([trueLit(isFalse), falseLit(isType)]);
          dcSet.push([trueLit(isTrue), falseLit(isType)]);
          dcSet.push([falseLit(isFalse), falseLit(isTrue), trueLit(isType)]);
          continue;
        }
        const values = new Set(clauses3.map((c) => c.value));
        const valuesSorted = Array.from(values).sort(compareValues);
        for (const [i, v] of valuesSorted.entries()) {
          const eq = this.getVar(
            new MongoClauseCompare(parameter, "$eq", v, type),
          );
          const gt = this.getVar(
            new MongoClauseCompare(parameter, "$gt", v, type),
          );
          const lt = this.getVar(
            new MongoClauseCompare(parameter, "$lt", v, type),
          );
          const gte = this.getVar(
            new MongoClauseCompare(parameter, "$gte", v, type),
          );
          const lte = this.getVar(
            new MongoClauseCompare(parameter, "$lte", v, type),
          );

          if (type === "string") {
            if (v === "") dcSet.push([trueLit(lt)]);
          } else if (type === "objectId") {
            if (v < "000000000000000000000000") dcSet.push([trueLit(lte)]);
            else if (v === "000000000000000000000000")
              dcSet.push([trueLit(lt)]);
            else if (v > "ffffffffffffffffffffffff") dcSet.push([trueLit(gte)]);
            else if (v === "ffffffffffffffffffffffff")
              dcSet.push([trueLit(gt)]);
          }
          // Some of these follow from others, but pruneDcSet() looks at one rule
          // at a time to decide which variables to keep
          dcSet.push([trueLit(lt), trueLit(gte)]);
          dcSet.push([trueLit(gt), trueLit(lte)]);
          dcSet.push([trueLit(lt), falseLit(lte)]);
          dcSet.push([trueLit(eq), falseLit(lte)]);
          dcSet.push([trueLit(eq), falseLit(gte)]);
          dcSet.push([trueLit(gt), falseLit(gte)]);
          dcSet.push([trueLit(lte), falseLit(isType)]);
          dcSet.push([trueLit(gte), falseLit(isType)]);
          dcSet.push([trueLit(lte), falseLit(lt), falseLit(eq)]);
          dcSet.push([trueLit(gte), falseLit(gt), falseLit(eq)]);
          dcSet.push([trueLit(isType), falseLit(lt), falseLit(gte)]);
          dcSet.push([trueLit(isType), falseLit(gt), falseLit(lte)]);
          dcSet.push([
            trueLit(isType),
            falseLit(lt),
            falseLit(eq),
            falseLit(gt),
          ]);

          if (i > 0) {
            const gt2 = this.getVar(
              new MongoClauseCompare(
                parameter,
                "$gt",
                valuesSorted[i - 1],
                type,
              ),
            );
            const lte2 = this.getVar(
              new MongoClauseCompare(
                parameter,
                "$lte",
                valuesSorted[i - 1],
                type,
              ),
            );
            dcSet.push([trueLit(gte), falseLit(gt2)]);
            dcSet.push([trueLit(lte2), falseLit(lt)]);
          }
        }
      }

      const likes = clauses2.filter(
        (c) => c instanceof MongoClauseLike,
      ) as MongoClauseLike[];
      if (likes.length) {
        const isType = this.getVar(new MongoClauseType(parameter, "string"));
        const strings = new Set(
          comparisons
            .filter((c) => c.type === "string")
            .map((c) => c.value as string),
        );
        for (let i1 = 0; i1 < likes.length; ++i1) {
          const l1 = likes[i1];
          const like = this.getVar(l1);
          dcSet.push([trueLit(like), falseLit(isType)]);
          const prefix = likePrefix(l1.pattern);
          for (const v of strings) {
            const compareVar = (op: CompareOp): number =>
              this.getVar(new MongoClauseCompare(parameter, op, v, "string"));
            const implies = (op: CompareOp): number[] => [
              trueLit(like),
              falseLit(compareVar(op)),
            ];
            const excludes = (op: CompareOp): number[] => [
              trueLit(like),
              trueLit(compareVar(op)),
            ];
            // = 'fx' implies LIKE 'f%', and = 'x' rules it out
            if (likeMatches(l1.pattern, l1.folded ? casefold(v) : v))
              dcSet.push([trueLit(compareVar("$eq")), falseLit(like)]);
            else dcSet.push(excludes("$eq"));
            // Folding case changes the order
            if (l1.folded) continue;
            // Every match starts with the prefix: 'f%' is from 'f' to before 'g'
            const order = compareStrings(v, prefix);
            if (order <= 0) dcSet.push(implies("$gte"), excludes("$lt"));
            if (order < 0) dcSet.push(implies("$gt"), excludes("$lte"));
            if (order > 0 && !v.startsWith(prefix)) {
              dcSet.push(implies("$lt"), implies("$lte"));
              dcSet.push(excludes("$gt"), excludes("$gte"));
            }
          }
          for (let i2 = i1 + 1; i2 < likes.length; ++i2) {
            const l2 = likes[i2];
            // Only both or neither through CASEFOLD(), as in the synth
            if (l2.folded !== l1.folded) continue;
            const p1 = l1.pattern;
            const p2 = l2.pattern;
            if (likeDisjoint(p1, p2)) {
              dcSet.push([trueLit(this.getVar(l1)), trueLit(this.getVar(l2))]);
            } else if (likeImplies(p1, p2)) {
              dcSet.push([falseLit(this.getVar(l1)), trueLit(this.getVar(l2))]);
            } else if (likeImplies(p2, p1)) {
              dcSet.push([trueLit(this.getVar(l1)), falseLit(this.getVar(l2))]);
            }
          }
        }
      }

      const isNull = this.getVar(
        new MongoClauseCompare(parameter, "$eq", null, ""),
      );

      const types = getTypes(parameter, this.collection).map((t) =>
        this.getVar(new MongoClauseType(parameter, t)),
      );

      dcSet.push([falseLit(isNull), ...types.map(falseLit)]);
      for (let i = 0; i < types.length; ++i) {
        const t1 = types[i];
        dcSet.push([trueLit(t1), trueLit(isNull)]);
        for (let j = i + 1; j < types.length; ++j) {
          const t2 = types[j];
          dcSet.push([trueLit(t1), trueLit(t2)]);
        }
      }

      // The same, but a descending sort can only skip the range in an index
      if (getTypes(parameter, this.collection).includes("date")) {
        const isDate = this.getVar(new MongoClauseType(parameter, "date"));
        const inRange = this.getVar(
          new MongoClauseCompare(parameter, "$gte", -MAX_DATE, "date"),
        );
        dcSet.push([trueLit(isDate), falseLit(inRange)]);
        dcSet.push([falseLit(isDate), trueLit(inRange)]);
      }

      if (parameter === "_id") dcSet.push([trueLit(isNull)]);
    }
    return pruneDcSet(minterms, dcSet);
  }

  // Drop a $type before a comparison, which says more
  bias(a: number, b: number): number {
    const t = (l: number): number =>
      +(this.getClause(litVar(l)) instanceof MongoClauseType);
    return t(b) - t(a) || super.bias(a, b);
  }

  // Beside a negated clause, keep a positive one on the field for an index
  canRaise(i: number, s: Set<number>): boolean {
    if (!isTrueLit(i)) return true;
    const c = this.getClause(litVar(i))!;
    let negated = false;
    let positive = false;
    for (const j of s) {
      const c2 = this.getClause(litVar(j))!;
      if (j === i || c2.parameter !== c.parameter) continue;
      if (isTrueLit(j)) positive = true;
      else negated = true;
    }
    return positive || !negated;
  }

  toQuery(minterms: Minterm[]): Filter<unknown> {
    const or = [];

    const ejsonOps = ["$oid", "$date", "$regularExpression"];

    for (const minterm of minterms) {
      const query: Record<string, any> = {};
      loop: for (const clause of minterm) {
        if (!minterm.length) return {};
        const c = this.getClause(litVar(clause));
        const q = c!.toQuery(isTrueLit(clause));
        if (Object.keys(q).length !== 1)
          throw new Error("Invalid query expression");
        const [param, value] = Object.entries(q)[0];
        const dests = [query, ...(query["$and"] ?? [])];
        for (const dest of dests) {
          if (!(param in dest)) {
            dest[param] = value;
            continue loop;
          }

          const src = value;
          const dst = dest[param];
          if (Object.getPrototypeOf(src).constructor !== Object) continue;
          if (Object.getPrototypeOf(dst).constructor !== Object) continue;
          const srcKeys = Object.keys(src);
          const dstKeys = Object.keys(dst);

          if (srcKeys.some((k) => dstKeys.includes(k))) continue;

          // Don't mix regular operators with EJSON special operators
          if (srcKeys.some((k) => ejsonOps.includes(k))) continue;
          if (dstKeys.some((k) => ejsonOps.includes(k))) continue;

          Object.assign(dst, src);
          continue loop;
        }

        query["$and"] ??= [];
        query["$and"].push({ [param]: value });
      }
      or.push(query);
    }

    if (or.length === 1) return or[0];
    return { $or: or };
  }
}

export interface SortedQuery {
  filter: Filter<unknown>;
  // No row of the query sorts before this value of the first sort field
  start: Value;
  // Sort fields that have the same value in all rows of the query
  constants: Record<string, Value>;
}

// Queries that MongoDB sorts as expressions do, for their results to be merged.
// It sorts dates after all other types rather than as numbers, so each query
// has either only dates or no dates in each sort field that can have both. It
// can't sort by whether a device has a tag, so that's the same in each query too.
export function toSortedQueries(
  exp: Expression,
  // MongoDB fields, in order of priority
  sort: Record<string, number>,
  resource: string,
): SortedQuery[] {
  const clause = Clause.fromExpression(normalize(exp));
  const context = new MongoSynthContext(resource);
  const minterms = clause.getMinterms(context, 0b100);

  const mixedFields = Object.keys(sort).filter((field) => {
    const types = getTypes(field, resource);
    return types.includes("date") && types.length > 1;
  });
  const tags = Object.keys(sort).flatMap((field) => {
    const tag = getTag(field.replace(/\._value$/, ""));
    return tag == null ? [] : [{ field, tag }];
  });
  if (mixedFields.length + tags.length > MAX_MIXED_SORT_FIELDS) {
    throw new Error(
      `Cannot sort by more than ${MAX_MIXED_SORT_FIELDS} parameters`,
    );
  }

  const filterFields = new Set(
    minterms.flat().map((l) => context.getClause(litVar(l))!.parameter),
  );

  const [firstField, asc] = Object.entries(sort)[0] ?? ["", 1];
  let queries = [
    {
      minterms,
      start: (asc > 0 ? null : true) as Value,
      constants: {} as Record<string, Value>,
    },
  ];
  const split = (isDate: MongoClause): void => {
    const v = context.getVar(isDate);
    const isFirst = isDate.parameter === firstField;
    queries = queries.flatMap((q) => [
      { ...q, minterms: q.minterms.map((m) => [...m, falseLit(v)]) },
      {
        ...q,
        minterms: q.minterms.map((m) => [...m, trueLit(v)]),
        start: isFirst ? -asc * MAX_DATE : q.start,
      },
    ]);
  };
  const splitByTag = ({ field, tag }: { field: string; tag: string }): void => {
    const v = context.getVar(new MongoClauseArray("_tags", tag));
    queries = queries.flatMap((q) =>
      [null, true].map((value) => {
        const hasTag = value ? trueLit(v) : falseLit(v);
        return {
          minterms: q.minterms.map((m) => [...m, hasTag]),
          start: field === firstField ? value : q.start,
          constants: { ...q.constants, [field]: value },
        };
      }),
    );
  };

  if (filterFields.has("_tags")) tags.forEach(splitByTag);
  for (const field of mixedFields)
    if (filterFields.has(field)) split(new MongoClauseType(field, "date"));
  queries = queries
    .map((q) => ({ ...q, minterms: context.minimize(q.minterms) }))
    .filter((q) => q.minterms.length);
  // There's nothing to minimize with the other fields
  for (const field of mixedFields)
    if (!filterFields.has(field))
      split(new MongoClauseCompare(field, "$gte", -MAX_DATE, "date"));
  if (!filterFields.has("_tags")) tags.forEach(splitByTag);

  return queries.map(({ minterms: m, ...q }) => ({
    ...q,
    filter: EJSON.deserialize(context.toQuery(m)) as Filter<unknown>,
  }));
}

export function toMongoQuery(
  exp: Expression,
  resource: string,
): Filter<unknown> | false {
  return toSortedQueries(exp, {}, resource)[0]?.filter ?? false;
}

export function validQuery(exp: Expression, resource: string): void {
  const clause = Clause.fromExpression(normalize(exp));
  const context = new MongoSynthContext(resource);
  clause.getMinterms(context, 0b100);
}
