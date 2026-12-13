import Expression from "../expression.ts";
import { asType, reduce, reduced } from "./evaluate.ts";

class Indeterminates {
  declare public map: Map<Expression, number>;
  declare public sortedKeys: Expression[];

  public constructor(exp?: Expression) {
    this.map = new Map();
    if (exp) {
      this.map.set(exp, 1);
      this.sortedKeys = [exp];
    } else {
      this.sortedKeys = [];
    }
  }

  public reciprocal(): Indeterminates {
    const res = new Indeterminates();
    res.sortedKeys = this.sortedKeys;
    res.map = new Map();
    for (const [k, v] of this.map) res.map.set(k, 0 - v);
    return res;
  }

  public static multiply(
    indeterminates1: Indeterminates,
    indeterminates2: Indeterminates,
  ): Indeterminates {
    const res = new Indeterminates();
    res.sortedKeys = indeterminates1.sortedKeys.slice();
    res.map = new Map(indeterminates1.map);
    const strMap: Map<string, Expression> = new Map();
    for (const k of res.map.keys()) strMap.set(k.toString(true), k);

    for (const [key, val] of indeterminates2.map) {
      const k = strMap.get(key.toString(true));
      if (!k) {
        res.map.set(key, val);
        res.sortedKeys.push(key);
      } else {
        const v2 = val + res.map.get(k)!;
        if (!v2) {
          res.map.delete(k);
          res.sortedKeys = res.sortedKeys.filter((s) => s !== k);
        } else {
          res.map.set(k, v2);
        }
      }
    }

    res.sortedKeys.sort((a, b) => {
      const str1 = a.toString(true);
      const str2 = b.toString(true);
      if (str1.length !== str2.length) return str2.length - str1.length;
      else if (str1 > str2) return 1;
      else if (str1 < str2) return -1;
      return 0;
    });

    return res;
  }

  public static compare(a: Indeterminates, b: Indeterminates): number {
    if (a.sortedKeys.length !== b.sortedKeys.length)
      return b.sortedKeys.length - a.sortedKeys.length;
    for (let i = 0; i < a.sortedKeys.length; ++i) {
      const k1 = a.sortedKeys[i];
      const w1 = a.map.get(k1)!;
      const k2 = b.sortedKeys[i];
      const w2 = b.map.get(k2)!;
      if (w1 !== w2) return w2 - w1;
      const s1 = k1.toString(true);
      const s2 = k2.toString(true);
      if (s1.length > s2.length) return -1;
      else if (s1.length < s2.length) return 1;
      else if (s1 > s2) return 1;
      else if (s1 < s2) return -1;
    }
    return 0;
  }
}

interface Term {
  indeterminates: Indeterminates;
  coefficientNumerator: bigint;
  coefficientDenominator: bigint;
}

class Polynomial extends Expression {
  declare public terms: Term[];

  public constructor(terms: Term[]) {
    super();
    this.terms = terms;
  }

  map(): Polynomial {
    return this;
  }

  async mapAsync(): Promise<Polynomial> {
    return this;
  }

  // For equals(), which prints nodes alone; not printable inside another node
  toString(exact = false): string {
    return this.toExpression().toString(exact);
  }

  public static simplifyTerms(terms: Term[]): Term[] {
    const ts = terms
      .slice()
      .sort((a: Term, b: Term) =>
        Indeterminates.compare(a.indeterminates, b.indeterminates),
      );

    for (let i = 1; i < ts.length; ++i) {
      const t1 = ts[i - 1];
      const t2 = ts[i];
      if (Indeterminates.compare(t1.indeterminates, t2.indeterminates) === 0) {
        const numerator =
          t1.coefficientNumerator * t2.coefficientDenominator +
          t2.coefficientNumerator * t1.coefficientDenominator;

        const denominator =
          t1.coefficientDenominator * t2.coefficientDenominator;

        const [n, d] = reduced(numerator, denominator);

        ts[i] = {
          indeterminates: t2.indeterminates,
          coefficientNumerator: n,
          coefficientDenominator: d,
        };
        ts[i - 1] = {
          indeterminates: t1.indeterminates,
          coefficientNumerator: 0n,
          coefficientDenominator: t1.coefficientDenominator,
        };
      }
    }
    return ts.filter((v) => v.coefficientNumerator !== 0n);
  }

  public static fromIndeterminate(indeterminate: Expression): Polynomial {
    const indeterminates = new Indeterminates(indeterminate);
    const terms = [
      {
        indeterminates: indeterminates,
        coefficientNumerator: 1n,
        coefficientDenominator: 1n,
      },
    ];
    return new Polynomial(terms);
  }

  public static fromConstant(constant: Expression.Literal): Polynomial {
    const { numerator, denominator } = Expression.Fraction.from(constant);
    const terms = [
      {
        indeterminates: new Indeterminates(),
        coefficientNumerator: numerator,
        coefficientDenominator: denominator,
      },
    ];

    return new Polynomial(terms);
  }

  public negation(): Polynomial {
    const terms = this.terms.map((t) => ({
      indeterminates: t.indeterminates,
      coefficientNumerator: t.coefficientNumerator * -1n,
      coefficientDenominator: t.coefficientDenominator,
    }));

    return new Polynomial(terms);
  }

  public reciprocal(): Polynomial {
    // The reciprocal of a sum isn't the sum of reciprocals
    if (this.terms.length > 1)
      return Polynomial.fromIndeterminate(this.toExpression()).reciprocal();
    const terms = this.terms.map((t) => ({
      indeterminates: t.indeterminates.reciprocal(),
      coefficientNumerator: t.coefficientDenominator,
      coefficientDenominator: t.coefficientNumerator,
    }));
    return new Polynomial(terms);
  }

  public constant(): Polynomial {
    const terms = this.terms.filter((t) => !t.indeterminates.sortedKeys.length);
    return new Polynomial(terms);
  }

  public add(rhs: Polynomial): Polynomial {
    return new Polynomial(
      Polynomial.simplifyTerms(this.terms.concat(rhs.terms)),
    );
  }

  public subtract(rhs: Polynomial): Polynomial {
    return this.add(rhs.negation());
  }

  public multiply(rhs: Polynomial): Polynomial {
    const terms: Term[] = [];

    for (const t1 of this.terms) {
      for (const t2 of rhs.terms) {
        const numerator = t1.coefficientNumerator * t2.coefficientNumerator;
        const denominator =
          t1.coefficientDenominator * t2.coefficientDenominator;
        const [n, d] = reduced(numerator, denominator);

        terms.push({
          indeterminates: Indeterminates.multiply(
            t1.indeterminates,
            t2.indeterminates,
          ),
          coefficientNumerator: n,
          coefficientDenominator: d,
        });
      }
    }

    return new Polynomial(Polynomial.simplifyTerms(terms));
  }

  public toExpression(): Expression {
    const add: Expression[] = [];
    for (const t of this.terms) {
      const coefficient = new Expression.Fraction(
        t.coefficientNumerator,
        t.coefficientDenominator,
      );

      const mul: Expression[] = [];
      if (t.indeterminates.sortedKeys.length) {
        for (const k of t.indeterminates.sortedKeys) {
          const w = t.indeterminates.map.get(k)!;
          for (let i = Math.abs(w); i > 0; --i) {
            if (w > 0) mul.push(k);
            else
              mul.push(
                new Expression.Binary("/", new Expression.Literal(1), k),
              );
          }
        }

        if (coefficient.numerator !== coefficient.denominator)
          mul.push(coefficient);

        let mulResult = mul[mul.length - 1];
        for (let i = mul.length - 2; i >= 0; --i)
          mulResult = new Expression.Binary("*", mul[i], mulResult);
        add.push(mulResult);
      } else {
        add.push(coefficient);
      }
    }

    if (!add.length) return new Expression.Literal(0);
    // The arithmetic is gone, but not its NULL for what isn't a number
    if (add.length === 1 && this.terms[0].indeterminates.map.has(add[0]))
      return reduce(new Expression.FunctionCall("AS_NUMBER", [add[0]]));
    let addResult = add[add.length - 1];
    for (let i = add.length - 2; i >= 0; --i)
      addResult = new Expression.Binary("+", add[i], addResult);
    return addResult;
  }
}

const SWAPPED_OPS: Record<string, string> = {
  "=": "=",
  "<>": "<>",
  ">": "<",
  ">=": "<=",
  "<": ">",
  "<=": ">=",
};

function toPolynomial(e: Expression): Polynomial | null {
  if (e instanceof Polynomial) return e;
  if (e instanceof Expression.Literal) {
    if (typeof e.value !== "number") return null;
    return Polynomial.fromConstant(e);
  }
  return Polynomial.fromIndeterminate(e);
}

// Each indeterminate of the polynomials, and whether it divides
function powers(polys: Polynomial[]): Map<string, boolean> {
  const res = new Map<string, boolean>();
  for (const p of polys) {
    for (const t of p.terms) {
      for (const [k, w] of t.indeterminates.map) {
        const str = k.toString(true);
        res.set(str, res.get(str) || w < 0);
      }
    }
  }
  return res;
}

// Whether simplifying the operands to res loses where they're NULL
function cancels(res: Polynomial, operands: Polynomial[]): boolean {
  const kept = powers([res]);
  for (const [str, divides] of powers(operands)) {
    // Gone, as in x * 0, which is NULL where x is
    if (!kept.has(str)) return true;
    // No longer divides, as in x * x / x, which is NULL where x is 0
    if (divides && !kept.get(str)) return true;
  }
  return false;
}

// At any depth, as reduce can move one down, such as when it regroups an AND
function fromPolynomial(e: Expression): Expression {
  if (e instanceof Polynomial) return e.toExpression();
  return e.map(fromPolynomial);
}

// Maps exp's operands, which reduce() can regroup in an AND or OR chain
function mapOperands(
  exp: Expression,
  fn: (e: Expression) => Expression,
): Expression {
  const op = exp instanceof Expression.Binary ? exp.operator : "";
  const visit = (e: Expression): Expression =>
    ["AND", "OR"].includes(op) &&
    e instanceof Expression.Binary &&
    e.operator === op
      ? e.map(visit)
      : fn(e);
  return exp.map(visit);
}

function normalizeCallback(exp: Expression): Expression {
  if (exp instanceof Expression.FunctionCall) {
    if (exp.name === "COALESCE") {
      let e: Expression = new Expression.Literal(null);
      for (let i = exp.args.length - 1; i >= 0; --i) {
        e = normalizeCallback(
          new Expression.Conditional(
            normalizeCallback(
              reduce(new Expression.Unary("IS NOT NULL", exp.args[i])),
            ),
            exp.args[i],
            e,
          ),
        );
      }
      return e;
    }
  }

  if (exp instanceof Expression.Conditional) {
    const e = reduce(
      new Expression.Conditional(
        fromPolynomial(exp.condition),
        exp.then,
        exp.otherwise,
      ),
    );
    if (!(e instanceof Expression.Conditional)) return e;

    if (e.then.equals(e.otherwise)) return e.then;

    if (e.then instanceof Expression.Conditional) {
      return normalizeCallback(
        new Expression.Conditional(
          normalizeCallback(Expression.and(e.condition, e.then.condition)),
          e.then.then,
          normalizeCallback(
            new Expression.Conditional(
              e.condition,
              e.then.otherwise,
              e.otherwise,
            ),
          ),
        ),
      );
    }

    return e;
  }

  const cases: Expression.Conditional[] = [];
  mapOperands(exp, (e) => {
    if (e instanceof Expression.Conditional) cases.push(e);
    return e;
  });

  // One CASE at a time, so the CASE flattening above ANDs the conditions
  if (cases.length) {
    const c = cases[0];
    const branch = (b: Expression): Expression =>
      normalizeCallback(reduce(mapOperands(exp, (e) => (e === c ? b : e))));
    return normalizeCallback(
      new Expression.Conditional(
        c.condition,
        branch(c.then),
        branch(c.otherwise),
      ),
    );
  }

  if (exp instanceof Expression.FunctionCall && asType(exp) === "number")
    return toPolynomial(exp.args[0]) ?? new Expression.Literal(null);
  // Arithmetic is a number already
  if (
    exp instanceof Expression.Cast &&
    exp.type === "NUMBER" &&
    exp.operand instanceof Polynomial
  )
    return exp.operand;

  if (exp instanceof Expression.Binary) {
    if (["+", "-", "*", "/"].includes(exp.operator)) {
      const lhs = toPolynomial(exp.left);
      const rhs = toPolynomial(exp.right);
      if (lhs == null || rhs == null) return new Expression.Literal(null);
      let res: Polynomial;
      let operands = [lhs, rhs];
      if (exp.operator === "+") res = lhs.add(rhs);
      else if (exp.operator === "-") res = lhs.subtract(rhs);
      else if (exp.operator === "*") res = lhs.multiply(rhs);
      else {
        if (rhs.terms.every((t) => !t.coefficientNumerator))
          return new Expression.Literal(null);
        const r = rhs.reciprocal();
        // Also rhs's divisors, as in 1 / (1 / x), unless a sum, whole in r
        operands = rhs.terms.length > 1 ? [lhs, r] : [lhs, rhs, r];
        res = lhs.multiply(r);
      }
      // Otherwise left as written, as simplifying would lose where it's NULL
      if (!cancels(res, operands)) return res;
    } else if ([">", ">=", "<", "<=", "=", "<>"].includes(exp.operator)) {
      let lhs: Polynomial | undefined;
      let rhs: Polynomial | undefined;

      if (exp.left instanceof Polynomial) lhs = exp.left;
      else if (exp.left instanceof Expression.Literal) {
        if (exp.left.value == null) return exp.left;
        else if (typeof exp.left.value === "number")
          lhs = Polynomial.fromConstant(exp.left);
      }

      if (exp.right instanceof Polynomial) rhs = exp.right;
      else if (exp.right instanceof Expression.Literal) {
        if (exp.right.value == null) return exp.right;
        else if (typeof exp.right.value === "number")
          rhs = Polynomial.fromConstant(exp.right);
      }

      // Rearranging is arithmetic, so both sides must be numbers already, and
      // mustn't cancel out
      if (!lhs || !rhs || cancels(lhs.subtract(rhs), [lhs, rhs])) {
        if (exp.left instanceof Expression.Literal)
          exp = new Expression.Binary(
            SWAPPED_OPS[exp.operator],
            exp.right,
            exp.left,
          );
      } else {
        lhs = lhs.subtract(rhs);
        rhs = lhs.constant().negation();
        lhs = lhs.add(rhs);

        if (!lhs.terms.length) {
          return reduce(
            new Expression.Binary(
              exp.operator,
              lhs.toExpression(),
              rhs.toExpression(),
            ),
          );
        }

        let flipOp = 1;

        const n = lhs.terms[0].coefficientNumerator;
        const d = lhs.terms[0].coefficientDenominator;

        if (n < 0n !== d < 0n) flipOp *= -1;

        const reciprocal = new Polynomial([
          {
            indeterminates: new Indeterminates(),
            coefficientNumerator: d,
            coefficientDenominator: n,
          },
        ]);

        lhs = lhs.multiply(reciprocal);
        rhs = rhs.multiply(reciprocal);

        if (flipOp > 0) exp = new Expression.Binary(exp.operator, lhs, rhs);
        else exp = new Expression.Binary(SWAPPED_OPS[exp.operator], lhs, rhs);
      }
    }
  }

  // Restore polynomial expressions, and reduce now that their types show
  return reduce(exp.map(fromPolynomial));
}

export default function normalize(exp: Expression): Expression {
  return fromPolynomial(exp.evaluate(normalizeCallback));
}
