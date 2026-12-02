import Path from "../path.ts";
import Expression from "../expression.ts";
import { clamp } from "./evaluate.ts";

export class Cursor {
  input: string;
  pos: number;
  boundryStack: number[][];
  boundry: number[];
  charCode: number;

  constructor(input: string) {
    this.input = input;
    this.pos = 0;
    this.boundryStack = [];
    this.boundry = [];
    this.charCode = input.charCodeAt(0) || 0;
  }

  fork(): Cursor {
    const cursor = new Cursor(this.input);
    cursor.pos = this.pos;
    cursor.boundryStack = this.boundryStack.slice();
    cursor.boundry = this.boundry;
    cursor.charCode = this.charCode;
    return cursor;
  }

  sync(cursor: Cursor): void {
    this.pos = cursor.pos;
    this.boundryStack = cursor.boundryStack.slice();
    this.boundry = cursor.boundry;
    this.charCode = cursor.charCode;
  }

  read(cur: Cursor): string {
    return this.input.slice(this.pos, cur.pos);
  }

  step(): Cursor {
    if (this.charCode === 0) return this;
    ++this.pos;
    this.charCode = this.input.charCodeAt(this.pos) || 0;
    if (this.boundry.includes(this.charCode)) this.charCode = 0;
    return this;
  }

  walk(callback: (charCode: number) => boolean): Cursor {
    while (this.charCode && callback(this.charCode)) this.step();
    return this;
  }

  descend(chars: number[], override = true): void {
    this.boundryStack.push(this.boundry);
    if (override) this.boundry = chars;
    else this.boundry = [...this.boundry, ...chars];
    this.charCode = this.input.charCodeAt(this.pos) || 0;
    if (this.boundry.includes(this.charCode)) this.charCode = 0;
  }

  ascend(): void {
    const popped = this.boundryStack.pop();
    if (!popped) throw new Error("Unmatched boundry");
    this.boundry = popped;
    this.charCode = this.input.charCodeAt(this.pos) || 0;
  }

  skipwhitespace(): Cursor {
    return this.walk((c) => c <= 32);
  }
}

const CHAR_SINGLE_QUOTE = 39;
const CHAR_DOUBLE_QUOTE = 34;
const CHAR_OPEN_PAREN = 40;
const CHAR_CLOSE_PAREN = 41;
const CHAR_COMMA = 44;
const CHAR_PERIOD = 46;
const CHAR_COLON = 58;
const CHAR_OPEN_BRACKET = 91;
const CHAR_BACKSLASH = 92;
const CHAR_CLOSE_BRACKET = 93;

// Each level may be parsed twice, so parse time grows as 2^depth
const MAX_ALIAS_DEPTH = 2;
// Identifies alias levels in the boundry stack by reference
const ALIAS_BOUNDRY = [CHAR_CLOSE_BRACKET];

const IS_OPERATORS = [
  "IS NULL",
  "IS NOT NULL",
  "IS TRUE",
  "IS NOT TRUE",
  "IS FALSE",
  "IS NOT FALSE",
];

const BINARY_OPERATORS = [
  ">=",
  "<=",
  "<>",
  "=",
  ">",
  "<",
  "LIKE",
  "NOT LIKE",
  "AND",
  "OR",
  "*",
  "/",
  "%",
  "||",
  "-",
  "+",
];

const PRECEDENCE: Record<string, number> = {
  OR: 10,
  AND: 11,
  NOT: 12,
  "=": 20,
  "<>": 20,
  ">": 20,
  ">=": 20,
  "<": 20,
  "<=": 20,
  LIKE: 20,
  "NOT LIKE": 20,
  "IS NULL": 20,
  "IS NOT NULL": 20,
  "IS TRUE": 20,
  "IS NOT TRUE": 20,
  "IS FALSE": 20,
  "IS NOT FALSE": 20,
  "||": 30,
  "+": 31,
  "-": 31,
  "*": 32,
  "/": 32,
  "%": 32,
};

function* range(s: number, e: number): Generator<number> {
  for (let i = s; i < e; i++) yield i;
}

const PATH_CHARS = new Set<number>([
  ...range(65, 91),
  ...range(97, 123),
  ...range(48, 58),
  95,
  45,
  42,
  123,
  125,
]);

function findOperator(cursor: Cursor): string {
  cursor.skipwhitespace();
  let found = "";
  let foundCursor = cursor;
  let operators = [...BINARY_OPERATORS, ...IS_OPERATORS];
  for (let i = 0; operators.length && cursor.charCode; ++i) {
    let c = cursor.charCode;
    cursor.step();
    if (c >= 97 && c <= 122) c -= 32;
    if (c <= 32) {
      cursor.skipwhitespace();
      c = 32;
    }
    operators = operators.filter((o) => {
      if (o.charCodeAt(i) !== c) return false;
      if (o.length === i + 1) {
        found = o;
        foundCursor = cursor.fork();
      }
      return true;
    });
  }

  if (found) cursor.sync(foundCursor);
  return found;
}

// Turn escaped characters into real ones (e.g. "\\n" becomes "\n").
function interpretEscapes(str: string): string {
  const escapes: Record<string, string> = {
    b: "\b",
    f: "\f",
    n: "\n",
    r: "\r",
    t: "\t",
  };
  return str.replace(
    /\\(u[0-9a-fA-F]{4}|[^u])/g,
    (_: string, escape: string) => {
      const type = escape.charAt(0);
      const hex = escape.slice(1);
      if (type === "u") return String.fromCharCode(parseInt(hex, 16));

      if (escapes.hasOwnProperty(type)) return escapes[type];

      return type;
    },
  );
}

export function parseExpression(cursor: Cursor, presedence = 0): Expression {
  cursor.skipwhitespace();
  const char = cursor.charCode;
  let lhs: Expression | undefined;
  if (char === CHAR_OPEN_PAREN) {
    cursor.step();
    cursor.descend([CHAR_CLOSE_PAREN]);
    lhs = parseExpression(cursor, 0);
    cursor.ascend();

    cursor.skipwhitespace();
    if (cursor.charCode !== CHAR_CLOSE_PAREN)
      throw new Error("Expected ')'" + cursor.pos + " " + cursor.charCode);
    cursor.step();
  } else if (char === CHAR_DOUBLE_QUOTE) {
    cursor.step();
    const cursor2 = cursor.fork();
    for (
      cursor2.descend([]);
      cursor2.charCode !== CHAR_DOUBLE_QUOTE;
      cursor2.step()
    ) {
      if (!cursor2.charCode) throw new Error("Unterminated string");
      if (cursor2.charCode === CHAR_BACKSLASH) cursor2.step();
    }
    cursor2.ascend();
    const str = cursor.read(cursor2);
    cursor.sync(cursor2);
    cursor.step();
    lhs = new Expression.Literal(interpretEscapes(str));
  } else if (char === CHAR_SINGLE_QUOTE) {
    cursor.step();
    const cursor2 = cursor.fork();
    for (cursor2.descend([]); ; cursor2.step()) {
      if (!cursor2.charCode) throw new Error("Unterminated string");
      // As in SQL, only a doubled quote is escaped; a backslash is literal
      if (cursor2.charCode === CHAR_SINGLE_QUOTE) {
        if (cursor2.fork().step().charCode !== CHAR_SINGLE_QUOTE) break;
        cursor2.step();
      }
    }
    cursor2.ascend();
    const str = cursor.read(cursor2);
    cursor.sync(cursor2);
    cursor.step();
    lhs = new Expression.Literal(str.replaceAll("''", "'"));
  } else {
    const cursor2 = cursor.fork();
    cursor.walk(
      (c) => c > 32 && c !== CHAR_OPEN_PAREN && c !== CHAR_OPEN_BRACKET,
    );
    const token = cursor2.read(cursor);
    if (!token) throw new Error("Invalid expression");
    if (/^true$/i.test(token)) lhs = new Expression.Literal(true);
    else if (/^false$/i.test(token)) lhs = new Expression.Literal(false);
    else if (/^null$/i.test(token)) lhs = new Expression.Literal(null);
    else if (/^-?(0|[1-9][0-9]*)([.][0-9]+)?([eE][+-]?[0-9]+)?$/.test(token))
      lhs = new Expression.Literal(clamp(Number(token)));
    else if (/^not$/i.test(token)) {
      lhs = new Expression.Unary(
        "NOT",
        parseExpression(cursor, PRECEDENCE["NOT"]),
      );
    } else if (/^case$/i.test(token)) {
      const pairs: [Expression, Expression][] = [];
      for (;;) {
        cursor.skipwhitespace();
        const whenStr = cursor.fork().read(cursor.walk((c) => c > 32));
        if (/^else$/i.test(whenStr)) {
          lhs = parseExpression(cursor);
          continue;
        }
        if (/^end$/i.test(whenStr)) break;
        else if (lhs) throw new Error("Expected END");
        if (!/^when$/i.test(whenStr)) throw new Error("Expected WHEN");
        const condition = parseExpression(cursor);
        cursor.skipwhitespace();
        const thenStr = cursor.fork().read(cursor.walk((c) => c > 32));
        if (!/^then$/i.test(thenStr)) throw new Error("Expected THEN");
        const then = parseExpression(cursor);
        pairs.push([condition, then]);
      }
      if (!lhs) lhs = new Expression.Literal(null);
      while (pairs.length) {
        const [condition, then] = pairs.pop()!;
        lhs = new Expression.Conditional(condition, then, lhs);
      }
    } else if (cursor.charCode === CHAR_OPEN_PAREN && /^cast$/i.test(token)) {
      cursor.step();
      cursor.descend([CHAR_CLOSE_PAREN]);
      const operand = parseExpression(cursor);
      cursor.skipwhitespace();
      const asStr = cursor.fork().read(cursor.walk((c) => c > 32));
      if (!/^as$/i.test(asStr)) throw new Error("Expected AS");
      cursor.skipwhitespace();
      const type = cursor.fork().read(cursor.walk((c) => c > 32));
      if (!/^(boolean|number|string)$/i.test(type))
        throw new Error("Expected BOOLEAN, NUMBER or STRING");
      cursor.skipwhitespace();
      cursor.ascend();
      if ((cursor.charCode as number) !== CHAR_CLOSE_PAREN)
        throw new Error("Expected ')'");
      cursor.step();
      lhs = new Expression.Cast(
        operand,
        type.toUpperCase() as "BOOLEAN" | "NUMBER" | "STRING",
      );
    } else if (cursor.charCode === CHAR_OPEN_PAREN) {
      cursor.step();
      cursor.descend([CHAR_CLOSE_PAREN]);
      cursor.skipwhitespace();
      const args = [] as Expression[];
      while (cursor.charCode) {
        cursor.descend([CHAR_COMMA], false);
        const e = parseExpression(cursor);
        args.push(e);
        cursor.ascend();
        cursor.skipwhitespace();
        if ((cursor.charCode as number) !== CHAR_COMMA) break;
        cursor.step();
      }
      cursor.ascend();
      if ((cursor.charCode as number) !== CHAR_CLOSE_PAREN)
        throw new Error("Expected ')'");
      cursor.step();
      lhs = new Expression.FunctionCall(token, args);
    } else {
      const p = parsePath(cursor2);
      lhs = new Expression.Parameter(p);
      cursor.sync(cursor2);
    }
  }

  for (;;) {
    cursor.skipwhitespace();
    const cursor2 = cursor.fork();
    const op = findOperator(cursor2);
    const p = PRECEDENCE[op];
    if (p <= presedence) return lhs;
    if (IS_OPERATORS.includes(op)) {
      lhs = new Expression.Unary(op, lhs);
    } else if (op === "LIKE" || op === "NOT LIKE") {
      const rhs = parseExpression(cursor2, p);
      const cursor3 = cursor2.fork();
      let esc: Expression | undefined;
      if (/^escape$/i.test(cursor2.read(cursor3.walk((c) => c > 32)))) {
        esc = parseExpression(cursor3, p);
        cursor2.sync(cursor3);
      }
      lhs = new Expression.Like(op, lhs, rhs, esc);
    } else if (BINARY_OPERATORS.includes(op)) {
      lhs = new Expression.Binary(op, lhs, parseExpression(cursor2, p));
    } else if (op) throw new Error("Unrecognized operator: " + op);
    else break;
    cursor.sync(cursor2);
  }
  return lhs;
}

// Parse old-format alias value: unquoted, double-quoted, or single-quoted.
// Returns the parsed string value. Cursor is advanced past the value.
function parseOldAliasValue(cursor: Cursor): string {
  cursor.walk((c) => c <= 32); // skip leading whitespace
  const c = cursor.charCode;
  if (c === CHAR_DOUBLE_QUOTE) {
    // Double-quoted: use JSON.parse semantics (handles \", \n, \uXXXX etc.)
    // Descend with no boundaries so commas/brackets inside quotes are not
    // treated as terminators.
    const start = cursor.pos;
    cursor.step();
    cursor.descend([]);
    while (cursor.charCode) {
      if (cursor.charCode === CHAR_BACKSLASH) {
        cursor.step();
        if (!cursor.charCode) break;
      } else if (cursor.charCode === CHAR_DOUBLE_QUOTE) {
        cursor.ascend();
        cursor.step();
        return JSON.parse(cursor.input.slice(start, cursor.pos)) as string;
      }
      cursor.step();
    }
    throw new Error("Unterminated string");
  }
  if (c === CHAR_SINGLE_QUOTE) {
    // Single-quoted: strip quotes, no escape processing
    cursor.step();
    cursor.descend([]);
    const start = cursor.pos;
    while (cursor.charCode && cursor.charCode !== CHAR_SINGLE_QUOTE)
      cursor.step();
    if (!cursor.charCode) throw new Error("Unterminated string");
    const value = cursor.input.slice(start, cursor.pos);
    cursor.ascend();
    cursor.step();
    return value;
  }
  // Unquoted: read until , or ] (respecting boundary), trim result
  const start = cursor.pos;
  cursor.walk(() => true);
  return cursor.input.slice(start, cursor.pos).trim();
}

// Parse old-format alias content: key:value,key:value,...
// Cursor should be positioned at the start of bracket content
// (after '[', with ']' set as boundary).
// Returns an Expression: Binary("AND", ...) chain of Binary("=", param, literal).
// Empty content returns Literal(true).
function parseOldAlias(cursor: Cursor): Expression {
  cursor.skipwhitespace();
  if (!cursor.charCode) return new Expression.Literal(true);

  let result: Expression | null = null;
  for (;;) {
    cursor.skipwhitespace();
    // Parse key as a path (supports nested aliases via parsePath).
    // Add colon and comma as boundaries so the path stops there.
    cursor.descend([CHAR_COLON, CHAR_COMMA], false);
    const keyPath = parsePath(cursor);
    cursor.ascend();

    // After ascend, check for the colon separator
    cursor.skipwhitespace();
    if ((cursor.charCode as number) !== CHAR_COLON)
      throw new Error("Expected ':'");
    cursor.step();

    // Parse value (reads until boundary , or ])
    cursor.descend([CHAR_COMMA], false);
    const value = parseOldAliasValue(cursor);
    cursor.ascend();

    const pair = new Expression.Binary(
      "=",
      new Expression.Parameter(keyPath),
      new Expression.Literal(value),
    );
    result = result ? new Expression.Binary("AND", result, pair) : pair;

    cursor.skipwhitespace();
    if ((cursor.charCode as number) !== CHAR_COMMA) break;
    cursor.step();
  }
  return result;
}

function aliasDepth(cur: Cursor): number {
  let depth = cur.boundry === ALIAS_BOUNDRY ? 1 : 0;
  for (const b of cur.boundryStack) if (b === ALIAS_BOUNDRY) ++depth;
  return depth;
}

export function parsePath(cur: Cursor): Path {
  const segments: (string | Expression)[] = [];
  let colon = 0;
  const cur2 = cur.fork();
  for (;;) {
    let char = cur2.charCode;
    let exp: Expression | undefined;

    if (char === CHAR_OPEN_BRACKET) {
      if (cur2.pos !== cur.pos) throw new Error("Invalid path");
      if (aliasDepth(cur2) >= MAX_ALIAS_DEPTH)
        throw new Error("Alias nesting too deep");
      cur2.step();
      cur2.descend(ALIAS_BOUNDRY);
      // Try parsing as expression first
      const cur3 = cur2.fork();
      let err: unknown;
      try {
        exp = parseExpression(cur3);
      } catch (e) {
        err = e;
      }
      // Fall back to old alias format if not a valid expression or produced
      // a bare Parameter (old format like [a:1] mis-parsed as a path).
      if (err || exp instanceof Expression.Parameter) {
        exp = parseOldAlias(cur2);
      } else {
        cur2.sync(cur3);
      }
      cur2.ascend();
      char = cur2.charCode;
      if (char !== CHAR_CLOSE_BRACKET) throw new Error("Expected ']'");
      char = cur2.step().charCode;
    }

    if (!PATH_CHARS.has(char)) {
      if (cur2.pos <= cur.pos) throw new Error("Invalid path");

      if (char === CHAR_COLON) {
        if (colon) throw new Error("Multiple colons");
        colon = segments.length + 1;
      }

      if (exp) segments.push(exp);
      else segments.push(cur.read(cur2));

      if (char !== CHAR_PERIOD && char !== CHAR_COLON) break;
      cur2.step();
      cur.sync(cur2);
      continue;
    }

    if (exp) throw new Error("Invalid path");
    cur2.step();
  }
  cur.sync(cur2);

  if (colon) colon = segments.length - colon;
  return new Path(segments, colon);
}

export function stringifyExpression(
  exp: Expression,
  level = 0,
  exact = false,
): string {
  const print = (e: Expression, l = 0): string =>
    stringifyExpression(e, l, exact);

  function wrap(e: string, op: string): string {
    if (PRECEDENCE[op] <= level) return `(${e})`;
    else return e;
  }

  if (exp instanceof Expression.Literal) {
    if (exact && exp instanceof Expression.Fraction) {
      const f = Expression.Fraction.from(new Expression.Literal(exp.value));
      if (f.numerator * exp.denominator !== exp.numerator * f.denominator)
        return wrap(`${exp.numerator} / ${exp.denominator}`, "/");
    }
    if (exp.value == null) return "NULL";
    if (exp.value === true) return "TRUE";
    if (exp.value === false) return "FALSE";
    return JSON.stringify(exp.value);
  } else if (exp instanceof Expression.Unary) {
    if (exp.operator === "NOT") {
      return wrap(`NOT ${print(exp.operand, PRECEDENCE[exp.operator])}`, "NOT");
    } else if (IS_OPERATORS.includes(exp.operator)) {
      return wrap(
        `${print(exp.operand, PRECEDENCE[exp.operator])} ${exp.operator}`,
        exp.operator,
      );
    }
  } else if (exp instanceof Expression.Binary) {
    const op = exp.operator;
    if (!(op in PRECEDENCE)) throw new Error("Invalid operator");
    let str = `${print(exp.left, PRECEDENCE[op] - 1)} ${exp.operator} ${print(exp.right, PRECEDENCE[op])}`;
    if (exp instanceof Expression.Like && exp.escape)
      str += ` ESCAPE ${print(exp.escape, PRECEDENCE[op])}`;
    return wrap(str, op);
  } else if (exp instanceof Expression.Parameter) {
    return exp.path.toString();
  } else if (exp instanceof Expression.FunctionCall) {
    return `${exp.name}(${exp.args.map((a) => print(a)).join(", ")})`;
  } else if (exp instanceof Expression.Cast) {
    return `CAST(${print(exp.operand)} AS ${exp.type})`;
  } else if (exp instanceof Expression.Conditional) {
    let str = `CASE WHEN ${print(exp.condition)} THEN ${print(exp.then)}`;
    if (
      exp.otherwise instanceof Expression.Literal &&
      exp.otherwise.value == null
    )
      str += " END";
    else if (exp.otherwise instanceof Expression.Conditional)
      str += print(exp.otherwise).slice(4);
    else str += ` ELSE ${print(exp.otherwise)} END`;
    return str;
  }

  throw new Error("Invalid expression");
}

// As in SQL, an escape must be one character before %, _ or itself
export function checkLikeEscape(pat: string, esc?: string): void {
  if (esc == null) return;
  if (esc.length !== 1) throw new Error("Invalid escape in 'LIKE' pattern");
  for (let i = 0; i < pat.length; ++i)
    if (pat[i] === esc && ![esc, "%", "_"].includes(pat[++i]))
      throw new Error("Invalid escape in 'LIKE' pattern");
}

export function parseLikePattern(pat: string, esc?: string): string[] {
  checkLikeEscape(pat, esc);
  const chars = pat.split("");

  for (let i = 0; i < chars.length; ++i) {
    const c = chars[i];
    if (c === esc) {
      chars[i] = chars[i + 1];
      chars[i + 1] = "";
    } else if (c === "_") {
      chars[i] = "\\_";
    } else if (c === "%") {
      chars[i] = "\\%";
      while (chars[i + 1] === "%") chars[++i] = "";
    }
  }
  return chars.filter((c) => c);
}

// A loop rather than a regex, which can backtrack for exponential time
export function likeMatches(pat: string, val: string, esc?: string): boolean {
  checkLikeEscape(pat, esc);
  // Where to retry from after the last %, in the pattern and in the value
  let retry = -1;
  let from = 0;
  let p = 0;
  for (let v = 0; v < val.length; ) {
    const escaped = p < pat.length && pat[p] === esc;
    const c = escaped ? pat[p + 1] : pat[p];
    if (c === "%" && !escaped) {
      retry = ++p;
      from = v;
    } else if (c === val[v] || (c === "_" && !escaped)) {
      p += escaped ? 2 : 1;
      ++v;
    } else if (retry >= 0) {
      p = retry;
      v = ++from;
    } else return false;
  }
  while (pat[p] === "%" && pat[p] !== esc) ++p;
  return p === pat.length;
}
