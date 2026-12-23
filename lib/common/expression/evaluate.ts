import Expression, { Value } from "../expression.ts";
import { likeMatches, parseLikePattern } from "./parser.ts";
import { casefold } from "./casefold.ts";

// Values of different types order as MongoDB sorts them
export const TYPE_ORDER = ["number", "string", "boolean"];

// By code point, as MongoDB and UTF-8 order strings, while UTF-16 puts
// U+10000 and up (surrogate pairs) below U+E000 to U+FFFF
export function compareStrings(a: string, b: string): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; ++i) {
    let x = a.charCodeAt(i);
    let y = b.charCodeAt(i);
    if (x === y) continue;
    if (x >= 0xd800 && y >= 0xd800) {
      x += x < 0xe000 ? 0x2000 : -0x800;
      y += y < 0xe000 ? 0x2000 : -0x800;
    }
    return x < y ? -1 : 1;
  }
  return Math.sign(a.length - b.length);
}

// NULL sorts first, as its type isn't in TYPE_ORDER
export function compareValues(a: Value, b: Value): number {
  if (typeof a !== typeof b)
    return TYPE_ORDER.indexOf(typeof a) - TYPE_ORDER.indexOf(typeof b);
  if (typeof a === "string") return compareStrings(a, b as string);
  return a! > b! ? 1 : a! < b! ? -1 : 0;
}

export function compare(l: Expression.Literal, r: Expression.Literal): number {
  // Rounding keeps the order, so only a fraction equal as a float can differ
  if (
    l.value === r.value &&
    (l instanceof Expression.Fraction || r instanceof Expression.Fraction)
  ) {
    const x = Expression.Fraction.from(l);
    const y = Expression.Fraction.from(r);
    const [p, q] = [x.numerator * y.denominator, y.numerator * x.denominator];
    return p > q ? 1 : p < q ? -1 : 0;
  }
  return compareValues(l.value, r.value);
}

// A gcd takes quadratic time when both numbers are this large
const MAX_GCD = 1n << 4096n;

// In lowest terms, unless that's too slow, with a positive denominator
export function reduced(n: bigint, d: bigint): [bigint, bigint] {
  if (d < 0n) [n, d] = [-n, -d];
  if ((n < 0n ? -n : n) >= MAX_GCD && d >= MAX_GCD) return [n, d];
  let [a, b] = [n, d];
  while (b) [a, b] = [b, a % b];
  if (a < 0n) a = -a;
  return [n / a, d / a];
}

// The nearest float, but overflow stops at the largest
export function toFloat(n: bigint, d: bigint): number {
  const a = n < 0n ? -n : n;
  // A float's 53 bits and two or three more for Number() to round, but none
  // below 2^-1076, two past the smallest float
  const s = Math.min(55 + d.toString(2).length - a.toString(2).length, 1076);
  const [x, y] = s > 0 ? [a << BigInt(s), d] : [a, d << BigInt(-s)];
  // Any remainder sets the lowest bit, so what's just past a tie isn't one
  const q = (x / y) | (x % y ? 1n : 0n);
  // In two steps as 2^-s can be out of range when the result isn't
  const h = s >> 1;
  return clamp((n < 0n ? -1 : 1) * Number(q) * 2 ** -h * 2 ** (h - s));
}

// NULL also where JavaScript gives NaN or Infinity
export function toNumber(a: Value): number | null {
  if (a == null) return null;
  const n = typeof a === "string" ? parseFloat(a) : +a;
  return Number.isFinite(n) ? n : null;
}

// Infinity isn't a value, so overflow stops at the largest number
export function clamp(n: number): number {
  return Math.min(Math.max(n, -Number.MAX_VALUE), Number.MAX_VALUE);
}

const BOOLEAN_OPERATORS = new Set([
  "NOT",
  "IS NULL",
  "IS NOT NULL",
  "IS TRUE",
  "IS NOT TRUE",
  "IS FALSE",
  "IS NOT FALSE",
  "AND",
  "OR",
  "=",
  "<>",
  ">",
  ">=",
  "<",
  "<=",
  "LIKE",
  "NOT LIKE",
]);

const FUNCTION_TYPES: Record<string, string> = {
  AS_NUMBER: "number",
  AS_STRING: "string",
  AS_BOOLEAN: "boolean",
  NOW: "number",
  ROUND: "number",
  UPPER: "string",
  LOWER: "string",
  CASEFOLD: "string",
};

export const CASE_FUNCTIONS = ["UPPER", "LOWER", "CASEFOLD"];

// The string UPPER(), LOWER() or CASEFOLD() gives for s
export function changeCase(fn: string, s: string): string {
  if (fn === "UPPER") return s.toUpperCase();
  if (fn === "LOWER") return s.toLowerCase();
  return casefold(s);
}

// The type AS_NUMBER(), AS_STRING() or AS_BOOLEAN() keeps, giving NULL for
// any other
export function asType(exp: Expression): string | null {
  if (!(exp instanceof Expression.FunctionCall) || exp.args.length !== 1)
    return null;
  const m = /^AS_(NUMBER|STRING|BOOLEAN)$/.exec(exp.name);
  return m ? m[1].toLowerCase() : null;
}

// Whether every value of exp but NULL has the type
export function hasType(exp: Expression, type: string): boolean {
  if (exp instanceof Expression.Literal)
    return exp.value == null || typeof exp.value === type;
  if (exp instanceof Expression.Conditional)
    return hasType(exp.then, type) && hasType(exp.otherwise, type);
  if (exp instanceof Expression.Cast) return exp.type.toLowerCase() === type;
  if (exp instanceof Expression.FunctionCall) {
    if (exp.name === "COALESCE") return exp.args.every((a) => hasType(a, type));
    return FUNCTION_TYPES[exp.name] === type;
  }
  if (exp instanceof Expression.Unary || exp instanceof Expression.Binary) {
    if (BOOLEAN_OPERATORS.has(exp.operator)) return type === "boolean";
    if (exp.operator === "||") return type === "string";
    return (
      type === "number" && ["+", "-", "*", "/", "%"].includes(exp.operator)
    );
  }
  return false;
}

// Whether exp is NULL or of another type, wherever it's evaluated
function lacksType(exp: Expression, type: string): boolean {
  if (exp instanceof Expression.Literal) return typeof exp.value !== type;
  return !hasType(exp, type) && TYPE_ORDER.some((t) => hasType(exp, t));
}

function neverNull(exp: Expression): boolean {
  if (exp instanceof Expression.Literal) return exp.value != null;
  if (exp instanceof Expression.Unary)
    return exp.operator === "NOT"
      ? neverNull(exp.operand)
      : exp.operator.startsWith("IS ");
  if (exp instanceof Expression.Binary)
    return (
      ["AND", "OR", "=", "<>", ">", ">=", "<", "<="].includes(exp.operator) &&
      neverNull(exp.left) &&
      neverNull(exp.right)
    );
  if (exp instanceof Expression.Conditional)
    return neverNull(exp.then) && neverNull(exp.otherwise);
  if (exp instanceof Expression.Cast)
    return exp.type !== "NUMBER" && neverNull(exp.operand);
  if (exp instanceof Expression.FunctionCall)
    return (
      exp.name === "NOW" ||
      (exp.name === "COALESCE" && exp.args.some(neverNull))
    );
  return false;
}

// The operands, each with a type, where exp is NULL exactly where one doesn't
// have its type, through nested operations that give the type, or null if exp
// isn't NULL that way
export function typedOperands(exp: Expression): [Expression, string][] | null {
  let operands: Expression[] = [];
  let type: string | null = "string";
  if (exp instanceof Expression.FunctionCall) {
    if (exp.name === "ROUND") {
      type = "number";
      operands = exp.args.slice(0, 2);
    } else if (exp.args.length === 1) {
      if (!CASE_FUNCTIONS.includes(exp.name)) type = asType(exp);
      operands = exp.args;
    }
  } else if (exp instanceof Expression.Like) {
    // Else also NULL for an invalid pattern
    if (
      exp.right instanceof Expression.Literal &&
      (!exp.escape || exp.escape instanceof Expression.Literal)
    )
      operands = [exp.left];
  } else if (exp instanceof Expression.Binary) {
    if (["+", "-", "*"].includes(exp.operator)) {
      // Not / and %, which are also NULL for a zero divisor
      type = "number";
      operands = [exp.left, exp.right];
    } else if (exp.operator === "||") {
      operands = [exp.left, exp.right];
    }
  }
  if (!type || !operands.length) return null;
  // A constant operand has the type, or reduce() would have made exp NULL
  return operands.flatMap((o): [Expression, string][] => {
    if (o instanceof Expression.Literal) return [];
    return (hasType(o, type) && typedOperands(o)) || [[o, type]];
  });
}

export function reduce(exp: Expression): Expression {
  if (exp instanceof Expression.Literal) return exp;

  if (exp instanceof Expression.Unary) {
    const op = exp.operator;
    if (op.startsWith("IS ") && neverNull(exp.operand)) {
      if (op.endsWith("NULL"))
        return new Expression.Literal(op.includes("NOT"));
      if (op.endsWith("TRUE") === op.includes("NOT"))
        return reduce(new Expression.Unary("NOT", exp.operand));
      if (hasType(exp.operand, "boolean")) return exp.operand;
    }
    // NOT swaps TRUE and FALSE and keeps NULL
    if (
      op.startsWith("IS ") &&
      exp.operand instanceof Expression.Unary &&
      exp.operand.operator === "NOT"
    ) {
      const swapped = op.endsWith("TRUE")
        ? op.replace("TRUE", "FALSE")
        : op.replace("FALSE", "TRUE");
      return reduce(new Expression.Unary(swapped, exp.operand.operand));
    }
    if (exp.operator === "NOT") {
      if (exp.operand instanceof Expression.Literal) {
        if (exp.operand.value == null) return exp.operand;
        return new Expression.Literal(!exp.operand.value);
      } else if (exp.operand instanceof Expression.Unary) {
        if (exp.operand.operator === "NOT") {
          const e = exp.operand.operand;
          return hasType(e, "boolean") ? e : new Expression.Cast(e, "BOOLEAN");
        }
        // An IS test is never NULL, so NOT just flips it
        const test = exp.operand.operator;
        if (test.startsWith("IS ")) {
          const flipped = test.includes("NOT")
            ? test.replace("NOT ", "")
            : test.replace("IS ", "IS NOT ");
          return new Expression.Unary(flipped, exp.operand.operand);
        }
      } else if (
        exp.operand instanceof Expression.Cast &&
        exp.operand.type === "BOOLEAN"
      ) {
        return new Expression.Unary("NOT", exp.operand.operand);
      }
    } else if (exp.operator === "IS NULL") {
      if (exp.operand instanceof Expression.Literal) {
        return new Expression.Literal(exp.operand.value == null);
      }
    } else if (exp.operator === "IS NOT NULL") {
      if (exp.operand instanceof Expression.Literal) {
        return new Expression.Literal(exp.operand.value != null);
      }
    } else if (/^IS (NOT )?(TRUE|FALSE)$/.test(exp.operator)) {
      if (exp.operand instanceof Expression.Literal) {
        const v = exp.operand.value;
        const is = v != null && !!v === exp.operator.endsWith("TRUE");
        return new Expression.Literal(is !== exp.operator.includes("NOT"));
      }
      // These convert their operand anyway
      if (
        exp.operand instanceof Expression.Cast &&
        exp.operand.type === "BOOLEAN"
      )
        return new Expression.Unary(exp.operator, exp.operand.operand);
    }
  } else if (exp instanceof Expression.Binary) {
    if (exp.operator === "AND") {
      return Expression.and(exp.left, exp.right);
    } else if (exp.operator === "OR") {
      return Expression.or(exp.left, exp.right);
    } else if (["=", ">", "<", "<>", ">=", "<="].includes(exp.operator)) {
      if (exp.left instanceof Expression.Literal && exp.left.value == null)
        return exp.left;
      if (exp.right instanceof Expression.Literal && exp.right.value == null)
        return exp.right;
      if (
        exp.left instanceof Expression.Literal &&
        exp.right instanceof Expression.Literal
      ) {
        const c = compare(exp.left, exp.right);
        switch (exp.operator) {
          case "=":
            return new Expression.Literal(c === 0);
          case ">":
            return new Expression.Literal(c > 0);
          case "<":
            return new Expression.Literal(c < 0);
          case "<>":
            return new Expression.Literal(c !== 0);
          case ">=":
            return new Expression.Literal(c >= 0);
          case "<=":
            return new Expression.Literal(c <= 0);
        }
      }
    } else if (["+", "-", "*", "/", "%"].includes(exp.operator)) {
      // Numbers only, as nothing converts implicitly
      for (const e of [exp.left, exp.right])
        if (lacksType(e, "number")) return new Expression.Literal(null);
      if (
        exp.left instanceof Expression.Literal &&
        exp.right instanceof Expression.Literal
      ) {
        if (exp.operator === "%") {
          const d = Math.trunc(exp.right.value as number);
          if (d === 0) return new Expression.Literal(null);
          return new Expression.Literal((exp.left.value as number) % d);
        }
        const { numerator: n1, denominator: d1 } = Expression.Fraction.from(
          exp.left,
        );
        const { numerator: n2, denominator: d2 } = Expression.Fraction.from(
          exp.right,
        );
        switch (exp.operator) {
          case "+":
            return new Expression.Fraction(n1 * d2 + n2 * d1, d1 * d2);
          case "-":
            return new Expression.Fraction(n1 * d2 - n2 * d1, d1 * d2);
          case "*":
            return new Expression.Fraction(n1 * n2, d1 * d2);
          case "/":
            if (!n2) return new Expression.Literal(null);
            return new Expression.Fraction(n1 * d2, d1 * n2);
        }
      }
    } else if (exp.operator === "||") {
      // Strings only, as nothing converts implicitly
      for (const e of [exp.left, exp.right])
        if (lacksType(e, "string")) return new Expression.Literal(null);
      if (
        exp.left instanceof Expression.Literal &&
        exp.right instanceof Expression.Literal
      )
        return new Expression.Literal(
          (exp.left.value as string) + (exp.right.value as string),
        );
    } else if (exp.operator === "LIKE" || exp.operator === "NOT LIKE") {
      const esc = exp instanceof Expression.Like ? exp.escape : undefined;
      // Strings only, as nothing converts implicitly
      for (const e of [exp.left, exp.right, esc])
        if (e && lacksType(e, "string")) return new Expression.Literal(null);
      if (!esc || esc instanceof Expression.Literal) {
        const pat = exp.right instanceof Expression.Literal ? exp.right : null;
        let pattern: string[];
        try {
          // With the pattern unknown, still check the escape itself
          pattern = parseLikePattern(
            (pat?.value as string) ?? "",
            esc?.value as string | undefined,
          );
        } catch {
          // An invalid escape is NULL here, where SQL raises an error
          return new Expression.Literal(null);
        }
        if (pat && exp.left instanceof Expression.Literal) {
          const res = likeMatches(pattern, exp.left.value as string);
          return new Expression.Literal(res === (exp.operator === "LIKE"));
        }
      }
    }
  } else if (exp instanceof Expression.FunctionCall) {
    if (exp.name === "COALESCE") {
      const args = exp.args.filter(
        (arg) => !(arg instanceof Expression.Literal && arg.value == null),
      );
      if (!args.length) return new Expression.Literal(null);
      if (args.length === 1) return args[0];
      if (args[0] instanceof Expression.Literal) return args[0];
      if (args.length !== exp.args.length)
        return new Expression.FunctionCall("COALESCE", args);
    } else if (CASE_FUNCTIONS.includes(exp.name)) {
      const a = exp.args[0];
      if (lacksType(a, "string")) return new Expression.Literal(null);
      if (a instanceof Expression.Literal)
        return new Expression.Literal(changeCase(exp.name, a.value as string));
    } else if (exp.name === "ROUND") {
      if (exp.args.slice(0, 2).some((a) => lacksType(a, "number")))
        return new Expression.Literal(null);
      let p = 0;
      if (exp.args.length > 1) {
        if (!(exp.args[1] instanceof Expression.Literal)) return exp;
        p = Math.trunc(exp.args[1].value as number);
      }
      if (exp.args[0] instanceof Expression.Literal) {
        const n = exp.args[0].value as number;
        const d = 10 ** p;
        const m = n * d * (1 + Number.EPSILON);
        // Too large to have digits at that precision
        if (!Number.isFinite(m)) return new Expression.Literal(n);
        if (!d) return new Expression.Literal(0);
        return new Expression.Literal(clamp(Math.round(m) / d));
      }
    } else if (asType(exp)) {
      const a = exp.args[0];
      if (hasType(a, asType(exp)!)) return a;
      if (lacksType(a, asType(exp)!)) return new Expression.Literal(null);
    }
  } else if (exp instanceof Expression.Cast) {
    if (exp.operand instanceof Expression.Literal) {
      const v = exp.operand.value;
      if (v == null) return exp.operand;
      if (exp.type === "NUMBER") {
        // Already a number, and a fraction's value would be rounded
        if (typeof v === "number") return exp.operand;
        return new Expression.Literal(toNumber(v));
      }
      if (exp.type === "STRING") return new Expression.Literal(String(v));
      return new Expression.Literal(!!v);
    }
    if (hasType(exp.operand, exp.type.toLowerCase())) return exp.operand;
  } else if (exp instanceof Expression.Conditional) {
    if (exp.condition instanceof Expression.Literal) {
      if (exp.condition.value) return exp.then;
      return exp.otherwise;
    } else if (
      exp.condition instanceof Expression.Cast &&
      exp.condition.type === "BOOLEAN"
    ) {
      return new Expression.Conditional(
        exp.condition.operand,
        exp.then,
        exp.otherwise,
      );
    }
  }

  return exp;
}
