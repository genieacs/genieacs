import Expression from "../expression.ts";
import { checkLikeEscape, likeMatches } from "./parser.ts";

export function compare(l: Expression.Literal, r: Expression.Literal): number {
  let a = l.value!;
  let b = r.value!;
  if (typeof a === "boolean") a = +a;
  if (typeof b === "boolean") b = +b;
  if (typeof a !== typeof b) return typeof a === "string" ? 1 : -1;
  // Rounding keeps the order, so only a fraction equal as a float can differ
  if (
    a === b &&
    (l instanceof Expression.Fraction || r instanceof Expression.Fraction)
  ) {
    const x = Expression.Fraction.from(l);
    const y = Expression.Fraction.from(r);
    const [p, q] = [x.numerator * y.denominator, y.numerator * x.denominator];
    return p > q ? 1 : p < q ? -1 : 0;
  }
  return a > b ? 1 : a < b ? -1 : 0;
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

export function toNumber(a: boolean | number | string): number {
  switch (typeof a) {
    case "number":
      return a;
    case "boolean":
      return +a;
    case "string":
      return clamp(parseFloat(a) || 0);
  }
}

// Infinity isn't a value, so overflow stops at the largest number
export function clamp(n: number): number {
  return Math.min(Math.max(n, -Number.MAX_VALUE), Number.MAX_VALUE);
}

function toString(a: boolean | number | string): string {
  switch (typeof a) {
    case "string":
      return a;
    case "number":
      return a.toString();
    case "boolean":
      return (+a).toString();
  }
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

export function isBoolean(exp: Expression): boolean {
  if (exp instanceof Expression.Literal)
    return exp.value == null || typeof exp.value === "boolean";
  if (exp instanceof Expression.Conditional)
    return isBoolean(exp.then) && isBoolean(exp.otherwise);
  if (exp instanceof Expression.Cast) return exp.type === "BOOLEAN";
  if (exp instanceof Expression.Unary || exp instanceof Expression.Binary)
    return BOOLEAN_OPERATORS.has(exp.operator);
  return false;
}

export function reduce(exp: Expression): Expression {
  if (exp instanceof Expression.Literal) return exp;

  if (exp instanceof Expression.Unary) {
    if (exp.operator === "NOT") {
      if (exp.operand instanceof Expression.Literal) {
        if (exp.operand.value == null) return exp.operand;
        return new Expression.Literal(!exp.operand.value);
      } else if (exp.operand instanceof Expression.Unary) {
        if (exp.operand.operator === "NOT") {
          const e = exp.operand.operand;
          return isBoolean(e) ? e : new Expression.Cast(e, "BOOLEAN");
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
    } else if (["+", "-", "*", "/"].includes(exp.operator)) {
      if (exp.left instanceof Expression.Literal && exp.left.value == null)
        return exp.left;
      if (exp.right instanceof Expression.Literal && exp.right.value == null)
        return exp.right;
      if (
        exp.left instanceof Expression.Literal &&
        exp.right instanceof Expression.Literal
      ) {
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
    } else if (exp.operator === "%") {
      if (exp.left instanceof Expression.Literal && exp.left.value == null)
        return exp.left;
      if (exp.right instanceof Expression.Literal && exp.right.value == null)
        return exp.right;
      if (
        exp.left instanceof Expression.Literal &&
        exp.right instanceof Expression.Literal
      ) {
        const a = toNumber(exp.left.value!);
        const b = Math.trunc(toNumber(exp.right.value!));
        if (b === 0) return new Expression.Literal(null);
        return new Expression.Literal(a % b);
      }
    } else if (exp.operator === "||") {
      if (exp.left instanceof Expression.Literal && exp.left.value == null)
        return exp.left;
      if (exp.right instanceof Expression.Literal && exp.right.value == null)
        return exp.right;
      if (
        exp.left instanceof Expression.Literal &&
        exp.right instanceof Expression.Literal
      ) {
        const a = toString(exp.left.value!);
        const b = toString(exp.right.value!);
        return new Expression.Literal(a + b);
      }
    } else if (exp.operator === "LIKE" || exp.operator === "NOT LIKE") {
      const esc = exp instanceof Expression.Like ? exp.escape : undefined;
      for (const e of [exp.left, exp.right, esc])
        if (e instanceof Expression.Literal && e.value == null) return e;
      if (!esc || esc instanceof Expression.Literal) {
        const e = esc && toString(esc.value!);
        // Not one character, so invalid whatever the pattern
        if (e !== undefined && e.length !== 1)
          return new Expression.Literal(null);
        if (exp.right instanceof Expression.Literal) {
          const pat = toString(exp.right.value!);
          try {
            if (exp.left instanceof Expression.Literal) {
              const res = likeMatches(pat, toString(exp.left.value!), e);
              return new Expression.Literal(res === (exp.operator === "LIKE"));
            }
            // Invalid whatever the value
            checkLikeEscape(pat, e);
          } catch {
            // An invalid escape is NULL here, where SQL raises an error
            return new Expression.Literal(null);
          }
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
    } else if (exp.name === "UPPER") {
      if (exp.args[0] instanceof Expression.Literal) {
        if (exp.args[0].value == null) return exp.args[0];
        const a = toString(exp.args[0].value);
        return new Expression.Literal(a.toUpperCase());
      }
    } else if (exp.name === "LOWER") {
      if (exp.args[0] instanceof Expression.Literal) {
        if (exp.args[0].value == null) return exp.args[0];
        const a = toString(exp.args[0].value);
        return new Expression.Literal(a.toLowerCase());
      }
    } else if (exp.name === "ROUND") {
      let p = 0;
      if (exp.args.length > 1) {
        if (exp.args[1] instanceof Expression.Literal) {
          if (exp.args[1].value == null) return exp.args[1];
          p = Math.trunc(toNumber(exp.args[1].value));
        }
      }
      if (exp.args[0] instanceof Expression.Literal) {
        if (exp.args[0].value == null) return exp.args[0];
        const n = toNumber(exp.args[0].value);
        const d = 10 ** p;
        const m = n * d * (1 + Number.EPSILON);
        // Too large to have digits at that precision
        if (!Number.isFinite(m)) return new Expression.Literal(n);
        if (!d) return new Expression.Literal(0);
        return new Expression.Literal(clamp(Math.round(m) / d));
      }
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
      if (exp.type === "STRING") return new Expression.Literal(toString(v));
      return new Expression.Literal(!!v);
    }
    if (exp.type === "BOOLEAN" && isBoolean(exp.operand)) return exp.operand;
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
