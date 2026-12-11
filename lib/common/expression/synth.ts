import { espresso, complement, tautology } from "espresso-iisojs";
import Expression from "../expression.ts";
import { likeMatches, parseLikePattern } from "./parser.ts";
import {
  CASE_FUNCTIONS,
  TYPE_ORDER,
  asType,
  changeCase,
  compare as compareValues,
  compareStrings,
  reduce,
  typedOperands,
} from "./evaluate.ts";
import normalize from "./normalize.ts";

type Minterm = number[];

export abstract class SynthContextBase<
  T extends { toString: () => string } = { toString: () => string },
  U extends { toString: () => string } = { toString: () => string },
> {
  public variables = new Map<string, number>();
  protected clauses = new Map<number, U>();

  public getVar(c: U): number {
    const str = c.toString();
    let idx = this.variables.get(str);
    if (idx == null) {
      idx = this.variables.size;
      this.variables.set(str, idx);
      this.clauses.set(idx, c);
    }
    return idx;
  }

  public getClause(v: number): U | undefined {
    return this.clauses.get(v);
  }

  abstract getMinterms(exp: T, res: number): Minterm[];
  abstract getDcSet(minterms: Minterm[]): Minterm[];
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  canRaise(idx: number, set: Set<number>): boolean {
    return true;
  }

  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  canLower(idx: number, set: Set<number>): boolean {
    return true;
  }

  bias(a: number, b: number): number {
    // Bias towards 1 then lower index
    return (a & 1) - (b & 1) || b - a;
  }

  sanitizeMinterms(minterms: Minterm[]): Minterm[] {
    return minterms;
  }

  minimize(minterms: Minterm[], dcSet: Minterm[] = []): Minterm[] {
    minterms = this.sanitizeMinterms(minterms);
    const canRaise = this.canRaise.bind(this);
    const canLower = this.canLower.bind(this);
    const bias = this.bias.bind(this);

    return espresso(
      minterms,
      [...this.getDcSet([...minterms, ...dcSet]), ...dcSet],
      {
        canRaise,
        canLower,
        bias,
      },
    );
  }
}

function* findIsNullDeps(exp: Expression): IterableIterator<Expression> {
  if (exp instanceof Expression.Literal) return;
  else if (exp instanceof Expression.Unary) {
    if (exp.operator.startsWith("IS ")) return;
    yield* findIsNullDeps(exp.operand);
  } else if (exp instanceof Expression.Binary) {
    // Also NULL for an operand that isn't a string, or an invalid LIKE escape
    if (["LIKE", "NOT LIKE", "||"].includes(exp.operator)) yield exp;
    // Also NULL for a zero divisor or an operand that isn't a number
    else if (["+", "-", "*", "/", "%"].includes(exp.operator)) yield exp;
    // Not NULL wherever an operand is, as FALSE AND NULL is FALSE
    else if (exp.operator === "AND" || exp.operator === "OR") yield exp;
    else {
      yield* findIsNullDeps(exp.left);
      yield* findIsNullDeps(exp.right);
    }
  } else if (exp instanceof Expression.FunctionCall) {
    if (exp.name === "NOW") return;
    else if ([...CASE_FUNCTIONS, "ROUND"].includes(exp.name) || asType(exp))
      yield exp;
  } else if (exp instanceof Expression.Cast && exp.type !== "NUMBER") {
    yield* findIsNullDeps(exp.operand);
  } else yield exp;
}

// The operands an expression is NULL wherever they are
function nullOperands(exp: Expression): Expression[] {
  if (exp instanceof Expression.Like && exp.escape)
    return [exp.left, exp.right, exp.escape];
  if (exp instanceof Expression.Binary)
    return ["AND", "OR"].includes(exp.operator) ? [] : [exp.left, exp.right];
  if (exp instanceof Expression.FunctionCall)
    return [...CASE_FUNCTIONS, "ROUND"].includes(exp.name) || asType(exp)
      ? exp.args
      : [];
  return [];
}

// A clause is built from the opposite operator, then negated
const OPPOSITES: Record<string, string> = {
  "<>": "=",
  ">=": "<",
  "<=": ">",
  "NOT LIKE": "LIKE",
};

export abstract class Clause {
  private _isNullable: Set<string> | undefined;
  protected _expression: Expression | undefined;
  abstract getMinterms(
    context: SynthContextBase<Clause>,
    res: number,
  ): Minterm[];
  expression(): Expression {
    if (this._expression === undefined) this._expression = synthesize(this);
    return this._expression;
  }
  isBoolean(): boolean {
    return true;
  }
  isNullable(c: Clause.IsNull): boolean {
    if (!this._isNullable) {
      this._isNullable = new Set(
        [...this.getNullables()].map((n) => n.toString()),
      );
    }
    return this._isNullable.has(c.toString());
  }
  *getNullables(): IterableIterator<Clause.IsNull> {
    const exp = this.expression();
    for (const e of findIsNullDeps(exp)) {
      if (e === exp) yield new Clause.IsNull(this);
      else yield new Clause.IsNull(new Clause.Exp(e));
    }
  }
  toString(): string {
    return this.expression().toString(true);
  }
}

// eslint-disable-next-line @typescript-eslint/no-namespace
export namespace Clause {
  export class Not extends Clause {
    constructor(public operand: Clause) {
      super();
    }
    getMinterms(context: SynthContextBase<Clause>, res: number): Minterm[] {
      let r = res & 0b001;
      if (res & 0b010) r |= 0b100;
      if (res & 0b100) r |= 0b010;
      return this.operand.getMinterms(context, r);
    }
  }

  export class And extends Clause {
    constructor(public operands: Clause[]) {
      super();
    }
    getMinterms(context: SynthContextBase<Clause>, res: number): Minterm[] {
      res = res & 0b111;
      if (!res) return [];
      if (res === 0b111) return [[]];

      if (res === 0b110)
        return [
          ...this.getMinterms(context, 0b010),
          ...this.getMinterms(context, 0b100),
        ];

      if (!(res & 0b010)) return complement(this.getMinterms(context, ~res));

      const minterms: Minterm[] = [];
      for (const o of this.operands) {
        const m = o.getMinterms(context, res);
        if (m.length === 1 && !m[0].length) return [[]];
        minterms.push(...m);
      }

      return minterms;
    }
  }

  export class IsTrue extends Clause {
    constructor(public operand: Clause) {
      super();
    }
    getMinterms(context: SynthContextBase<Clause>, res: number): Minterm[] {
      const r = (res & 0b100) | (res & 0b010 ? 0b011 : 0);
      if (!r) return [];
      if (r === 0b111) return [[]];
      return this.operand.getMinterms(context, r);
    }
    *getNullables(): IterableIterator<IsNull> {
      // Never returns null
    }
  }

  export class IsNull extends Clause {
    constructor(public operand: Clause) {
      super();
    }
    getMinterms(context: SynthContextBase<Clause>, res: number): Minterm[] {
      res = res & 0b111;
      const minterms: Minterm[] = [];
      if ((res & 0b110) === 0b110) return [[]];
      if (res & 0b100)
        minterms.push(...this.operand.getMinterms(context, 0b001));
      if (res & 0b010)
        minterms.push(...this.operand.getMinterms(context, 0b110));
      return minterms;
    }
    isBoolean(): boolean {
      return true;
    }
    *getNullables(): IterableIterator<IsNull> {
      // Never returns null
    }
    expression(): Expression {
      const nullables = [...this.operand.getNullables()];
      if (nullables.length === 1 && nullables[0].operand === this.operand)
        return new Expression.Unary("IS NULL", this.operand.expression());
      return super.expression();
    }
  }

  export class Exp extends Clause {
    constructor(public exp: Expression) {
      super();
    }
    getMinterms(context: SynthContextBase<Clause>, res: number): Minterm[] {
      if (!(this.exp instanceof Expression.Literal))
        return context.getMinterms(this, res);
      if (this.exp.value == null) return res & 0b001 ? [[]] : [];
      if (this.exp.value && res & 0b100) return [[]];
      if (!this.exp.value && res & 0b010) return [[]];
      return [];
    }
    expression(): Expression {
      return this.exp;
    }
    isBoolean(): boolean {
      if (this.exp instanceof Expression.Literal) {
        return (
          this.exp.value === true ||
          this.exp.value === false ||
          this.exp.value == null
        );
      }
      return false;
    }
  }

  export class Compare extends Clause {
    constructor(
      public lhs: Clause,
      public op: ">" | "<" | "=",
      public rhs: Expression.Literal,
    ) {
      super();
    }
    getMinterms(context: SynthContextBase<Clause>, res: number): Minterm[] {
      res = res & 0b111;
      if (!res) return [];
      if (res === 0b111) return [[]];
      if (res === 0b001 || res === 0b110)
        return this.lhs.getMinterms(context, res);
      return context.getMinterms(this, res);
    }
    *getNullables(): IterableIterator<IsNull> {
      yield* this.lhs.getNullables();
    }
    isBoolean(): boolean {
      return true;
    }
    expression(): Expression {
      return new Expression.Binary(this.op, this.lhs.expression(), this.rhs);
    }
  }

  export class Like extends Clause {
    // UPPER, LOWER or CASEFOLD on lhs, if any
    public readonly fn?: string;
    // The pattern has letters fn can't give, so it never matches
    public readonly contradiction: boolean;
    public readonly pattern: string[];
    public readonly lhs: Clause;

    constructor(
      lhs: Clause,
      public rhs: string,
      public esc?: string,
    ) {
      super();
      // normalize() has turned an invalid escape into NULL
      this.pattern = parseLikePattern(rhs, esc);
      // Case is checked without the escape characters
      const text = this.pattern.join("");
      const exp = lhs.expression();
      let contradiction = false;
      if (
        exp instanceof Expression.FunctionCall &&
        CASE_FUNCTIONS.includes(exp.name)
      ) {
        contradiction = changeCase(exp.name, text) !== text;
        this.fn = exp.name;
        lhs = new Exp(exp.args[0]);
      }
      this.lhs = lhs;
      this.contradiction = contradiction;
    }
    getMinterms(context: SynthContextBase<Clause>, res: number): Minterm[] {
      res = res & 0b111;
      if (!res) return [];
      if (res === 0b111) return [[]];
      return context.getMinterms(this, res);
    }
    isBoolean(): boolean {
      return true;
    }
    expression(): Expression {
      let lhs = this.lhs.expression();
      if (this.fn) lhs = new Expression.FunctionCall(this.fn, [lhs]);
      const rhs = new Expression.Literal(this.rhs);
      const esc =
        this.esc != null ? new Expression.Literal(this.esc) : undefined;
      return new Expression.Like("LIKE", lhs, rhs, esc);
    }
  }

  export class Conditional extends Clause {
    constructor(
      public condition: Clause,
      public then: Clause,
      public otherwise: Clause,
    ) {
      super();
    }
    getMinterms(context: SynthContextBase<Clause>, res: number): Minterm[] {
      const condition = this.condition.getMinterms(context, 0b011);
      if (!condition.length) return this.then.getMinterms(context, res);
      return [
        ...complement([...condition, ...this.then.getMinterms(context, ~res)]),
        ...complement([
          ...complement(condition),
          ...this.otherwise.getMinterms(context, ~res),
        ]),
      ];
    }
    expression(): Expression {
      if (this._expression != null) return this._expression;
      if (this.isBoolean()) {
        this._expression = new Clause.Not(new Clause.Not(this)).expression();
        return this._expression;
      }
      const context = createSynthContext();
      const cases: { when: Minterm[]; then: Expression }[] = [];
      let clause = this as Conditional;

      for (;;) {
        let minterms = clause.condition.getMinterms(context, 0b100);
        const then = clause.then.expression();
        if (
          cases.length &&
          then.toString(true) === cases[cases.length - 1].then.toString(true)
        )
          minterms.push(...cases.pop()!.when);
        minterms = context.minimize(
          minterms,
          cases.flatMap((c) => c.when),
        );
        if (minterms.length) {
          cases.push({ when: minterms, then });
          if (minterms.length === 1 && !minterms[0].length) break;
        }
        if (clause.otherwise instanceof Conditional) clause = clause.otherwise;
        else
          clause = new Conditional(
            new Exp(new Expression.Literal(true)),
            clause.otherwise,
            new Exp(new Expression.Literal(null)),
          );
      }
      while (
        cases.length &&
        cases[cases.length - 1].then instanceof Expression.Literal &&
        (cases[cases.length - 1].then as Expression.Literal).value == null
      )
        cases.pop();
      let res: Expression = new Expression.Literal(null);
      while (cases.length) {
        const c = cases.pop()!;
        if (c.when.length === 1 && !c.when[0].length) {
          res = c.then;
        } else {
          res = reduce(
            new Expression.Conditional(
              context.toExpression(c.when),
              c.then,
              res,
            ),
          );
        }
      }

      this._expression = res;
      return this._expression;
    }

    isBoolean(): boolean {
      return this.then.isBoolean() && this.otherwise.isBoolean();
    }
  }

  export function fromExpression(exp: Expression): Clause {
    if (exp instanceof Expression.Unary) {
      if (exp.operator === "NOT") return new Not(fromExpression(exp.operand));
      if (exp.operator === "IS NULL")
        return new IsNull(fromExpression(exp.operand));
      if (exp.operator === "IS NOT NULL")
        return new Not(new IsNull(fromExpression(exp.operand)));
      if (exp.operator === "IS TRUE")
        return new IsTrue(fromExpression(exp.operand));
      if (exp.operator === "IS NOT TRUE")
        return new Not(new IsTrue(fromExpression(exp.operand)));
      if (exp.operator === "IS FALSE")
        return new IsTrue(new Not(fromExpression(exp.operand)));
      if (exp.operator === "IS NOT FALSE")
        return new Not(new IsTrue(new Not(fromExpression(exp.operand))));
    } else if (exp instanceof Expression.Binary) {
      if (exp.operator === "AND")
        return new And([fromExpression(exp.left), fromExpression(exp.right)]);
      if (exp.operator === "OR") {
        return new Not(
          new And([
            new Not(fromExpression(exp.left)),
            new Not(fromExpression(exp.right)),
          ]),
        );
      }
      const op = OPPOSITES[exp.operator] ?? exp.operator;
      let res: Clause | undefined;
      if (exp.right instanceof Expression.Literal) {
        if (["=", ">", "<"].includes(op)) {
          if (
            ["boolean", "number", "string"].includes(typeof exp.right.value)
          ) {
            res = new Compare(
              fromExpression(exp.left),
              op as ">" | "<" | "=",
              exp.right,
            );
          }
        } else if (op === "LIKE" && typeof exp.right.value === "string") {
          const pat = exp.right.value;
          const esc = exp instanceof Expression.Like ? exp.escape : undefined;
          if (!esc) res = new Like(fromExpression(exp.left), pat);
          else if (
            esc instanceof Expression.Literal &&
            typeof esc.value === "string"
          )
            res = new Like(fromExpression(exp.left), pat, esc.value);
        }
      }
      if (res) return op === exp.operator ? res : new Not(res);
    } else if (exp instanceof Expression.Conditional) {
      return new Conditional(
        fromExpression(exp.condition),
        fromExpression(exp.then),
        fromExpression(exp.otherwise),
      );
    }

    return new Exp(exp);
  }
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

export class SynthContext extends SynthContextBase<Clause, Clause> {
  constructor() {
    super();
  }

  getMinterms(clause: Clause, res: number): number[][] {
    const v = this.getVar(clause);
    switch (res & 0b111) {
      case 0b100:
        return [[(v << 2) ^ 3]];
      case 0b010:
        return [[(v << 2) ^ 1]];
      case 0b001:
        return [[v << 2, (v << 2) ^ 2]];
      case 0b110:
        return [[(v << 2) ^ 3], [(v << 2) ^ 1]];
      case 0b101:
        return [[(v << 2) ^ 3], [v << 2, (v << 2) ^ 2]];
      case 0b011:
        return [[(v << 2) ^ 1], [v << 2, (v << 2) ^ 2]];
      default:
        throw new Error("Invalid minterms");
    }
  }

  getDcSet(minterms: Minterm[]): number[][] {
    const dcSet: number[][] = [];

    const whitelist = new Set([...minterms.flat()].map((v) => v >> 2));

    // AS_NUMBER(x) and the like are TRUE or FALSE as x is where not NULL
    for (const v of [...whitelist]) {
      const c = this.getClause(v);
      if (!(c instanceof Clause.Compare) || !asType(c.lhs.expression()))
        continue;
      const [arg] = (c.lhs.expression() as Expression.FunctionCall).args;
      const x = this.getVar(
        new Clause.Compare(new Clause.Exp(arg), c.op, c.rhs),
      );
      dcSet.push([(v << 2) ^ 3, (x << 2) ^ 2], [(v << 2) ^ 1, (x << 2) ^ 0]);
      whitelist.add(x);
    }

    const allClauses = [...whitelist].map((v) => this.getClause(v));
    const comparisons = allClauses.filter(
      (c) => c instanceof Clause.Compare,
    ) as Clause.Compare[];

    // The IS NULL of each operation that needs x to have a type, by x
    const typed = new Map<string, Map<number, number>>();
    for (const v of whitelist) {
      const c = this.getClause(v)!;
      for (const n of c instanceof Clause.IsNull ? [c] : c.getNullables()) {
        const t = typedOperands(n.operand.expression());
        if (t?.length !== 1) continue;
        const key = t[0][0].toString(true);
        if (!typed.has(key)) typed.set(key, new Map());
        typed.get(key)!.set(this.getVar(n), TYPE_ORDER.indexOf(t[0][1]));
      }
    }

    // Not NULL only where x has the type, which the type order relates to
    // comparisons on x
    for (const [key, nulls] of typed) {
      const entries = [...nulls];
      for (const [i, [n1, t1]] of entries.entries()) {
        for (const [n2, t2] of entries.slice(i + 1)) {
          if (t1 !== t2) dcSet.push([(n1 << 2) ^ 2, (n2 << 2) ^ 2]);
          else
            dcSet.push(
              [(n1 << 2) ^ 2, (n2 << 2) ^ 3],
              [(n1 << 2) ^ 3, (n2 << 2) ^ 2],
            );
        }
      }
      for (const c of comparisons) {
        if (c.lhs.toString() !== key) continue;
        const x = this.getVar(c);
        const t = TYPE_ORDER.indexOf(typeof c.rhs.value);
        // Where TRUE, and where FALSE, x's type is from lo to hi in type order
        const ranges = {
          "=": [t, t, 0, 2],
          "<": [0, t, t, 2],
          ">": [t, 2, 0, t],
        }[c.op];
        for (const i of [0, 1]) {
          const [lo, hi] = ranges.slice(i * 2);
          const lit = (x << 2) ^ (i ? 1 : 3);
          for (const [n, u] of nulls) {
            if (u < lo || u > hi) dcSet.push([(n << 2) ^ 2, lit]);
            else if (lo === hi) dcSet.push([(n << 2) ^ 3, lit]);
          }
        }
      }
    }

    // Comparisons
    for (const [, clauses] of groupBy(comparisons, (c) => c.lhs.toString())) {
      const lhs = clauses[0].lhs;
      // Each value once, as a fraction can equal a float
      const valuesSorted = clauses
        .map((c) => c.rhs)
        .sort(compareValues)
        .filter((v, i, a) => !i || compareValues(a[i - 1], v));

      for (const [i, v] of valuesSorted.entries()) {
        const eq = this.getVar(new Clause.Compare(lhs, "=", v));
        const gt = this.getVar(new Clause.Compare(lhs, ">", v));
        const lt = this.getVar(new Clause.Compare(lhs, "<", v));

        dcSet.push([(eq << 2) ^ 3, (gt << 2) ^ 3]);
        dcSet.push([(lt << 2) ^ 3, (gt << 2) ^ 3]);
        dcSet.push([(lt << 2) ^ 3, (eq << 2) ^ 3]);
        dcSet.push([(lt << 2) ^ 1, (eq << 2) ^ 1, (gt << 2) ^ 1]);

        const negEquivOp = [lt, eq, gt].filter((o) => !whitelist.has(o));
        if (negEquivOp.length === 1) whitelist.add(negEquivOp[0]);

        for (let j = 0; j < i; j++) {
          const eq2 = this.getVar(
            new Clause.Compare(lhs, "=", valuesSorted[j]),
          );
          const gt2 = this.getVar(
            new Clause.Compare(lhs, ">", valuesSorted[j]),
          );
          const lt2 = this.getVar(
            new Clause.Compare(lhs, "<", valuesSorted[j]),
          );

          // This is the minimum clauses required if all relavent vars
          // were included in the DC set.
          // dcSet.push([(eq << 2) ^ 3, (eq2 << 2) ^ 3]);
          // dcSet.push([(lt << 2) ^ 1, (gt2 << 2) ^ 1]);

          // But we use non-minimal set because intermediate vars
          // between any two may not be present in the DC set.
          dcSet.push([(gt2 << 2) ^ 1, (lt << 2) ^ 1]);
          dcSet.push([(eq2 << 2) ^ 3, (lt << 2) ^ 1]);
          dcSet.push([(lt2 << 2) ^ 3, (lt << 2) ^ 1]);
          dcSet.push([(gt2 << 2) ^ 1, (gt << 2) ^ 3]);
          dcSet.push([(gt2 << 2) ^ 1, (eq << 2) ^ 3]);
          dcSet.push([(eq2 << 2) ^ 3, (gt << 2) ^ 3]);
          dcSet.push([(eq2 << 2) ^ 3, (eq << 2) ^ 3]);
          dcSet.push([(lt2 << 2) ^ 3, (gt << 2) ^ 3]);
          dcSet.push([(lt2 << 2) ^ 3, (eq << 2) ^ 3]);
        }
      }
    }

    // LIKE
    const likes = allClauses.filter(
      (c) => c instanceof Clause.Like,
    ) as Clause.Like[];

    for (const [, clauses] of groupBy(likes, (c) => c.lhs.toString())) {
      for (let i1 = 0; i1 < clauses.length; ++i1) {
        const l1 = clauses[i1];
        if (l1.contradiction) {
          dcSet.push([(this.getVar(l1) << 2) ^ 3]);
          continue;
        }
        for (let i2 = i1 + 1; i2 < clauses.length; ++i2) {
          const l2 = clauses[i2];
          // Only with the same function, as case mapping isn't char for char
          // ('ß' is 'SS' in upper case) nor one-to-one ('ſ' and 's' are 'S')
          if (l2.contradiction || l2.fn !== l1.fn) continue;
          const p1 = l1.pattern;
          const p2 = l2.pattern;
          if (likeDisjoint(p1, p2)) {
            dcSet.push([
              (this.getVar(l1) << 2) ^ 3,
              (this.getVar(l2) << 2) ^ 3,
            ]);
          } else if (likeImplies(p1, p2)) {
            dcSet.push([
              (this.getVar(l1) << 2) ^ 2,
              (this.getVar(l2) << 2) ^ 3,
            ]);
            dcSet.push([
              (this.getVar(l1) << 2) ^ 1,
              (this.getVar(l2) << 2) ^ 0,
            ]);
          } else if (likeImplies(p2, p1)) {
            dcSet.push([
              (this.getVar(l1) << 2) ^ 3,
              (this.getVar(l2) << 2) ^ 2,
            ]);
            dcSet.push([
              (this.getVar(l1) << 2) ^ 0,
              (this.getVar(l2) << 2) ^ 1,
            ]);
          }
        }
      }
    }

    for (const [lhsKey, likeGroup] of groupBy(likes, (c) => c.lhs.toString())) {
      const compareGroupAll = comparisons.filter(
        (c) => c.lhs.toString() === lhsKey,
      );

      for (const like of likeGroup) {
        const likeVar = this.getVar(like);
        if (like.contradiction) continue;

        for (const compare of compareGroupAll.filter((c) => c.op === "=")) {
          const rhs = compare.rhs.value;
          if (typeof rhs !== "string") continue;

          const value = like.fn ? changeCase(like.fn, rhs) : rhs;

          const matches = likeMatches(like.pattern, value);
          const eqVar = this.getVar(compare);

          if (matches) {
            dcSet.push([(eqVar << 2) ^ 3, (likeVar << 2) ^ 1]);
            // Don't add eq=true AND like=null as DC; combined with eq=true AND
            // like=false, espresso would treat LIKE as don't-care when eq=true
          } else {
            dcSet.push([(eqVar << 2) ^ 3, (likeVar << 2) ^ 3]);
          }
        }

        // Prefix patterns like 'abc%' match strings in range [prefix, upperBound),
        // but not through UPPER or LOWER, as changing case doesn't keep the order
        const prefix = !like.fn && getPureLikePrefix(like.pattern);
        if (prefix) {
          const upperBound = getLikePrefixUpperBound(prefix);

          // string < prefix means it can't match the pattern
          for (const compare of compareGroupAll.filter((c) => c.op === "<")) {
            const rhs = compare.rhs.value;
            if (typeof rhs !== "string") continue;

            const ltVar = this.getVar(compare);

            if (compareStrings(rhs, prefix) <= 0) {
              dcSet.push([(ltVar << 2) ^ 3, (likeVar << 2) ^ 3]);
            }
          }

          // string > upperBound means it can't match the pattern
          // (string > prefix could still match, e.g., 'abcd' > 'abc' matches 'abc%')
          if (upperBound) {
            for (const compare of compareGroupAll.filter((c) => c.op === ">")) {
              const rhs = compare.rhs.value;
              if (typeof rhs !== "string") continue;

              const gtVar = this.getVar(compare);

              if (compareStrings(rhs, upperBound) >= 0) {
                dcSet.push([(gtVar << 2) ^ 3, (likeVar << 2) ^ 3]);
              }
            }
          }
        }
      }
    }

    for (const v of whitelist) {
      const clause = this.getClause(v);
      const nullables = [...clause!.getNullables()].map((c) => this.getVar(c));
      // IsNull variables have no NULL state to rule out
      if (!(clause instanceof Clause.IsNull)) {
        dcSet.push([
          ...nullables.map((n) => (n << 2) ^ 2),
          (v << 2) ^ 0,
          (v << 2) ^ 2,
        ]);
        for (const n of nullables) {
          dcSet.push([(n << 2) ^ 3, (v << 2) ^ 1]);
          dcSet.push([(n << 2) ^ 3, (v << 2) ^ 3]);
          whitelist.add(n);
        }
      }

      if (clause instanceof Clause.IsNull) {
        // NULL wherever an operand is, through nested operations
        const stack = [clause.operand.expression()];
        while (stack.length) {
          for (const o of nullOperands(stack.pop()!)) {
            for (const d of findIsNullDeps(o)) {
              const n = this.getVar(new Clause.IsNull(new Clause.Exp(d)));
              dcSet.push([(n << 2) ^ 3, (v << 2) ^ 2]);
              stack.push(d);
            }
          }
        }
        if (clause.operand instanceof Clause.Exp) {
          if (clause.operand.exp instanceof Expression.Parameter) {
            const str = clause.operand.exp.path.toString();
            if (str === "DeviceID.ID" || str === "_id")
              dcSet.push([(v << 2) ^ 3]);
          }
        }
      }
    }
    return dcSet.filter((m) => m.every((v) => whitelist.has(v >> 2)));
  }

  canRaise(idx: number, set: Set<number>): boolean {
    const clause = this.getClause(idx >> 2);
    if (clause instanceof Clause.IsNull) {
      for (const i of set) {
        if (i === idx || i & 1) continue;
        const c = this.getClause(i >> 2);
        if (c!.isNullable(clause)) return false;
      }
      return true;
    }
    return !(idx & 1) || !set.has(idx ^ 3);
  }

  canLower(idx: number, set: Set<number>): boolean {
    if (idx & 1) return true;
    const clause = this.getClause(idx >> 2);
    if (clause instanceof Clause.IsNull) return true;
    return set.has(idx ^ 3);
  }

  bias(a: number, b: number): number {
    // Bias towards 1 then true
    return (a & 1) - (b & 1) || (a & 2) - (b & 2);
  }

  sanitizeMinterms(minterms: Minterm[]): Minterm[] {
    const res = [] as number[][];

    loop: for (const m of minterms) {
      const merged: Map<number, number> = new Map();
      for (const i of m)
        merged.set(i >> 2, (merged.get(i >> 2) || 0) | (1 << (i & 3)));
      const minterm: number[] = [];
      const perms: number[][] = [];
      for (const [k, v] of merged) {
        if ((v & 0b0011) === 0b0011) continue loop;
        if ((v & 0b1100) === 0b1100) continue loop;
        const clause = this.clauses.get(k);
        if (!clause) throw new Error("Invalid literal");
        if (clause instanceof Clause.IsNull) {
          if (v === 0b0100) minterm.push((k << 2) ^ 2);
          else if (v === 0b1000) minterm.push((k << 2) ^ 3);
          else throw new Error("Invalid literal");
          continue;
        }
        if ((v & 0b1010) === 0b1010) continue loop;
        const isNullVars = [...clause.getNullables()].map((c) =>
          this.getVar(c),
        );
        const t = k << 2;
        if (v === 0b0101) {
          if (isNullVars.length === 1) minterm.push((isNullVars[0] << 2) ^ 3);
          else perms.push(isNullVars.map((n) => (n << 2) ^ 3));
        } else if (v === 0b0001) {
          perms.push([...isNullVars.map((n) => (n << 2) ^ 3), t ^ 3]);
        } else if (v === 0b0100) {
          perms.push([...isNullVars.map((n) => (n << 2) ^ 3), t ^ 1]);
        } else if (v & 0b1000) {
          minterm.push(t ^ 3);
        } else if (v & 0b0010) {
          minterm.push(t ^ 1);
        }
      }
      let ms = [minterm];
      while (perms.length) {
        const newMs: number[][] = [];
        const perm = perms.pop()!;
        for (const p of perm) newMs.push(...ms.map((mm) => [...mm, p]));
        ms = newMs;
      }
      res.push(...ms);
    }
    return res;
  }

  toExpression(sop: number[][]): Expression {
    let res: Expression = new Expression.Literal(false);
    for (const s of sop) {
      let conjs: Expression = new Expression.Literal(true);
      for (const i of s) {
        const clause = this.getClause(i >>> 2);
        if (!clause) throw new Error("Invalid literal");
        if (clause instanceof Clause.IsNull) {
          if (!(i & 2)) throw new Error("Invalid literal");
        } else if (!(i & 1)) {
          // Should never be reached if minimized correctly
          const isNullVars = [...clause.getNullables()].map((c) =>
            this.getVar(c),
          );
          conjs = Expression.and(
            conjs,
            this.toExpression([
              [i ^ 3],
              ...isNullVars.map((n) => [(n << 2) ^ 3]),
            ]),
          );
          continue;
        }

        let expr = clause.expression();
        if (!(i & 1) !== !(i & 2)) expr = new Expression.Unary("NOT", expr);
        if (expr instanceof Expression.Unary && expr.operator === "NOT") {
          const e = expr.operand;
          if (e instanceof Expression.Unary) {
            if (e.operator === "IS NULL")
              expr = new Expression.Unary("IS NOT NULL", e.operand);
            else if (e.operator === "IS NOT NULL")
              expr = new Expression.Unary("IS NULL", e.operand);
            else if (e.operator === "NOT") expr = e.operand;
          } else if (e instanceof Expression.Binary) {
            if (e.operator === "LIKE")
              expr = new Expression.Like(
                "NOT LIKE",
                e.left,
                e.right,
                e instanceof Expression.Like ? e.escape : undefined,
              );
            else if (e.operator === "=")
              expr = new Expression.Binary("<>", e.left, e.right);
            else if (e.operator === "<>")
              expr = new Expression.Binary("=", e.left, e.right);
            else if (e.operator === ">")
              expr = new Expression.Binary("<=", e.left, e.right);
            else if (e.operator === ">=")
              expr = new Expression.Binary("<", e.left, e.right);
            else if (e.operator === "<")
              expr = new Expression.Binary(">=", e.left, e.right);
            else if (e.operator === "<=")
              expr = new Expression.Binary(">", e.left, e.right);
          }
        }
        conjs = Expression.and(conjs, expr);
      }
      res = Expression.or(res, conjs);
    }
    return res;
  }
}

// TRUE where the clause is, and NULL or FALSE elsewhere
function whereTrue(clause: Clause): Expression {
  const context = createSynthContext();
  return context.toExpression(
    context.minimize(clause.getMinterms(context, 0b100)),
  );
}

// Whether the printed literal can be NULL, unless getDcSet() rules it out
function nullable(context: SynthContext, i: number): boolean {
  return !!(i & 1) && !(context.getClause(i >> 2) instanceof Clause.IsNull);
}

// Where toExpression(sop) isn't FALSE
function notFalse(context: SynthContext, sop: Minterm[]): Minterm[] {
  return sop.map((m) => m.map((i) => (nullable(context, i) ? i ^ 3 : i)));
}

// Whether m1 is in m2, where it's possible
function covered(context: SynthContext, m1: Minterm[], m2: Minterm[]): boolean {
  return tautology([
    ...context.sanitizeMinterms([...complement(m1), ...m2]),
    ...context.getDcSet([...m1, ...m2]),
  ]);
}

// TRUE, FALSE and NULL where the clause is
function synthesize(clause: Clause): Expression {
  const context = createSynthContext();
  const t = clause.getMinterms(context, 0b100);
  const n = clause.getMinterms(context, 0b001);
  const es = context.minimize(t);
  let e = context.toExpression(es);
  let ef = notFalse(context, es);
  // NULL where the clause is FALSE, so it's made never NULL
  if (!covered(context, ef, [...t, ...n])) {
    e = reduce(new Expression.Unary("IS TRUE", e));
    ef = [];
  }
  // NULL AND g is NULL where g isn't FALSE, so g is FALSE where the clause is
  const gs = context.minimize(n, context.sanitizeMinterms([...t, ...ef]));
  if (!gs.length) return e;
  let g = context.toExpression(gs);
  if (!covered(context, notFalse(context, gs), [...t, ...n]))
    g = reduce(new Expression.Unary("IS TRUE", g));
  return Expression.or(e, Expression.and(new Expression.Literal(null), g));
}

// Classes aren't hoisted in JS but functions are. This function is used to
// create a new SynthContext instance from inside the Clause class.
export function createSynthContext(): SynthContext {
  return new SynthContext();
}

function getLikePrefixUpperBound(prefix: string): string | null {
  if (!prefix) return null;

  // The next code unit in compareStrings() order: up to U+D7FF, U+E000 to
  // U+FFFF, then the surrogates
  for (let i = prefix.length - 1; i >= 0; i--) {
    const c = prefix.charCodeAt(i);
    if (c === 0xdfff) continue;
    const next = c === 0xd7ff ? 0xe000 : c === 0xffff ? 0xd800 : c + 1;
    return prefix.slice(0, i) + String.fromCharCode(next);
  }
  return null;
}

function getPureLikePrefix(pattern: string[]): string | null {
  if (pattern.length === 0) return null;

  let hasTrailingPercent = false;
  let prefix = "";

  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === "\\%") {
      for (let j = i; j < pattern.length; j++) {
        if (pattern[j] !== "\\%") return null;
      }
      hasTrailingPercent = true;
      break;
    } else if (c === "\\_") {
      return null;
    } else {
      prefix += c;
    }
  }

  if (!hasTrailingPercent) return null;
  if (!prefix) return null;

  return prefix;
}

export function likeImplies(pat1: string[], pat2: string[]): boolean {
  let backtrack: [number, number] | null = null;

  for (let i1 = 0, i2 = 0; ; ++i1, ++i2) {
    while (i1 < pat1.length && pat1[i1] === "\\%") backtrack = [i1++, i2];

    if (i2 >= pat2.length) return i1 >= pat1.length;

    const c = i1 < pat1.length ? pat1[i1] : null;

    // _ is one character, where % can be any number of them
    if (c !== pat2[i2] && (c !== "\\_" || pat2[i2] === "\\%")) {
      if (!backtrack) return false;
      [i1, i2] = backtrack;
      ++backtrack[1];
    }
  }
}

// True if no string matches both patterns
export function likeDisjoint(pat1: string[], pat2: string[]): boolean {
  const wild = (c: string): boolean => c === "\\%" || c === "\\_";
  const seen = new Set<number>();
  // Positions in the two patterns that some string can reach together
  const stack: [number, number][] = [[0, 0]];
  while (stack.length) {
    const [i, j] = stack.pop()!;
    const key = i * (pat2.length + 1) + j;
    if (seen.has(key)) continue;
    seen.add(key);
    // Too costly to decide, so not known to be disjoint
    if (seen.size > 10000) return false;
    if (i === pat1.length && j === pat2.length) return false;
    const a = pat1[i];
    const b = pat2[j];
    // A % can match nothing
    if (a === "\\%") stack.push([i + 1, j]);
    if (b === "\\%") stack.push([i, j + 1]);
    // Or both match the same character
    if (a != null && b != null && (a === b || wild(a) || wild(b)))
      stack.push([a === "\\%" ? i : i + 1, b === "\\%" ? j : j + 1]);
  }
  return true;
}

export function minimize(expr: Expression): Expression {
  return Clause.fromExpression(normalize(expr)).expression();
}

export function unionDiff(
  expr1: Expression,
  expr2: Expression,
): [Expression, Expression] {
  expr2 = normalize(expr2);

  if (expr2 instanceof Expression.Literal && !expr2.value)
    return [expr1, new Expression.Literal(false)];

  const synth2 = Clause.fromExpression(expr2);

  if (expr1 instanceof Expression.Literal && !expr1.value) {
    const e = whereTrue(synth2);
    return [e, e];
  }

  expr1 = normalize(expr1);
  const synth1 = Clause.fromExpression(expr1);

  const context = new SynthContext();

  const expr2Minterms = synth2.getMinterms(context, 0b100);
  const expr1Minterms = synth1.getMinterms(context, 0b100);

  const union = context.minimize([...expr1Minterms, ...expr2Minterms]);

  const diff = context.minimize(
    complement([...expr1Minterms, ...complement(expr2Minterms)]),
  );

  return [context.toExpression(union), context.toExpression(diff)];
}

export function covers(expr1: Expression, expr2: Expression): boolean {
  expr2 = normalize(expr2);
  if (expr2 instanceof Expression.Literal && !expr2.value) return true;
  expr1 = normalize(expr1);
  if (expr1 instanceof Expression.Literal && expr1.value) return true;

  const synt1 = Clause.fromExpression(expr1);
  const synt2 = Clause.fromExpression(expr2);

  const context = new SynthContext();
  const expr1Minterms = synt1.getMinterms(context, 0b100);
  const expr2Minterms = synt2.getMinterms(context, 0b100);

  return tautology([
    ...context.sanitizeMinterms(complement(expr2Minterms)),
    ...context.getDcSet([...expr2Minterms, ...expr1Minterms]),
    ...context.sanitizeMinterms(expr1Minterms),
  ]);
}

export function areEquivalent(expr1: Expression, expr2: Expression): boolean {
  expr1 = normalize(expr1);
  expr2 = normalize(expr2);

  // Both are trivial (true/false)
  if (
    expr1 instanceof Expression.Literal &&
    expr2 instanceof Expression.Literal
  ) {
    return !!expr1.value === !!expr2.value;
  }

  const synth1 = Clause.fromExpression(expr1);
  const synth2 = Clause.fromExpression(expr2);

  const context = new SynthContext();
  const expr1Minterms = synth1.getMinterms(context, 0b100);
  const expr2Minterms = synth2.getMinterms(context, 0b100);
  const dcSet = context.getDcSet([...expr1Minterms, ...expr2Minterms]);

  // Equivalent iff expr1 covers expr2 AND expr2 covers expr1
  // expr1 covers expr2: NOT(expr2) OR expr1 is tautology
  // expr2 covers expr1: NOT(expr1) OR expr2 is tautology
  const notExpr1 = complement(expr1Minterms);
  const notExpr2 = complement(expr2Minterms);

  return (
    tautology([
      ...context.sanitizeMinterms([...notExpr2, ...expr1Minterms]),
      ...dcSet,
    ]) &&
    tautology([
      ...context.sanitizeMinterms([...notExpr1, ...expr2Minterms]),
      ...dcSet,
    ])
  );
}

// Returns expr2 - expr1 (what's in expr2 but not in expr1)
export function subtract(expr1: Expression, expr2: Expression): Expression {
  expr2 = normalize(expr2);
  if (expr2 instanceof Expression.Literal && !expr2.value)
    return new Expression.Literal(false);

  expr1 = normalize(expr1);
  if (expr1 instanceof Expression.Literal && !expr1.value)
    return whereTrue(Clause.fromExpression(expr2));

  if (expr1 instanceof Expression.Literal && expr1.value)
    return new Expression.Literal(false);

  const synth1 = Clause.fromExpression(expr1);
  const synth2 = Clause.fromExpression(expr2);

  const context = new SynthContext();
  const expr1Minterms = synth1.getMinterms(context, 0b100);
  const expr2Minterms = synth2.getMinterms(context, 0b100);

  const diff = context.minimize(
    complement([...expr1Minterms, ...complement(expr2Minterms)]),
  );

  return context.toExpression(diff);
}
