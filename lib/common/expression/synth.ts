import { espresso, complement, tautology } from "espresso-iisojs";
import Expression from "../expression.ts";
import { likeMatches, likePrefix, parseLikePattern } from "./parser.ts";
import {
  CASE_FUNCTIONS,
  TYPE_ORDER,
  asType,
  changeCase,
  compare,
  compareStrings,
  hasType,
  reduce,
  typedOperands,
} from "./evaluate.ts";
import normalize from "./normalize.ts";

type Minterm = number[];

// Literals of a variable's TRUE and FALSE bits; NULL is neither bit set
export const trueLit = (v: number): number => (v << 2) ^ 3;
export const notTrueLit = (v: number): number => (v << 2) ^ 2;
export const falseLit = (v: number): number => (v << 2) ^ 1;
export const notFalseLit = (v: number): number => v << 2;
export const litVar = (lit: number): number => lit >> 2;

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

  // Whether the minterms cover every case that's possible
  tautology(minterms: Minterm[]): boolean {
    return tautology([...minterms, ...this.getDcSet(minterms)]);
  }

  minimize(minterms: Minterm[], dcSet: Minterm[] = []): Minterm[] {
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
    // Any function but NOW() can be NULL, as EXT() is on a fault
    if (exp.name !== "NOW") yield exp;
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

// The operator for NOT a comparison
const NEGATIONS: Record<string, string> = {
  "=": "<>",
  "<>": "=",
  ">": "<=",
  "<=": ">",
  "<": ">=",
  ">=": "<",
  LIKE: "NOT LIKE",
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
      if (e === exp) yield new Clause.IsNullVar(this);
      else yield new Clause.IsNullVar(new Clause.Exp(e));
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
  }

  // IS NULL as a minimizer variable, printed without simplifying
  export class IsNullVar extends IsNull {
    expression(): Expression {
      return new Expression.Unary("IS NULL", this.operand.expression());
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
      return hasType(this.exp, "boolean");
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
      if (this._expression === undefined)
        this._expression = this.isBoolean()
          ? synthesize(this)
          : synthesizeCase(this);
      return this._expression;
    }

    isBoolean(): boolean {
      return this.then.isBoolean() && this.otherwise.isBoolean();
    }
  }

  // A condition is TRUE, FALSE or NULL, so comparing it with a constant gives
  // the condition, its negation, or the same for TRUE and FALSE
  function compareCondition(
    condition: Clause,
    op: Compare["op"],
    constant: Expression.Literal,
  ): Clause {
    const [ifTrue, ifFalse] = [true, false].map((v) => {
      const order = compare(new Expression.Literal(v), constant);
      return { "<": order < 0, "=": order === 0, ">": order > 0 }[op];
    });
    if (ifTrue !== ifFalse) return ifTrue ? condition : new Not(condition);
    // FALSE, or NULL where the condition is
    const never = new And([condition, new Not(condition)]);
    return ifTrue ? new Not(never) : never;
  }

  // A comparison of two conditions as AND, OR and NOT
  export function expandComparison(exp: Expression): Clause | null {
    if (!(exp instanceof Expression.Binary)) return null;
    if (!["=", ">", "<"].includes(exp.operator)) return null;
    if (!hasType(exp.left, "boolean") || !hasType(exp.right, "boolean"))
      return null;
    const left = fromExpression(exp.left);
    const right = fromExpression(exp.right);
    const or = (...clauses: Clause[]): Clause =>
      new Not(new And(clauses.map((c) => new Not(c))));
    if (exp.operator === "=")
      return or(
        new And([left, right]),
        new And([new Not(left), new Not(right)]),
      );
    const [high, low] = exp.operator === ">" ? [left, right] : [right, left];
    // NULL where either is, though FALSE AND NULL is FALSE
    return or(
      new And([high, new Not(low)]),
      new And([left, new Not(left)]),
      new And([right, new Not(right)]),
    );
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
      // Clauses are only built from =, >, < and LIKE
      const negated = ["<>", "<=", ">=", "NOT LIKE"].includes(exp.operator);
      const op = negated ? NEGATIONS[exp.operator] : exp.operator;
      let res: Clause | undefined;
      if (exp.right instanceof Expression.Literal) {
        if (["=", ">", "<"].includes(op)) {
          if (
            ["boolean", "number", "string"].includes(typeof exp.right.value)
          ) {
            const left = fromExpression(exp.left);
            res = left.isBoolean()
              ? compareCondition(left, op as Compare["op"], exp.right)
              : new Compare(left, op as Compare["op"], exp.right);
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
      res ??= new Exp(negated ? not(exp) : exp);
      return negated ? new Not(res) : res;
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
        return [[trueLit(v)]];
      case 0b010:
        return [[falseLit(v)]];
      case 0b001:
        return [[notFalseLit(v), notTrueLit(v)]];
      case 0b110:
        return [[trueLit(v)], [falseLit(v)]];
      case 0b101:
        return [[trueLit(v)], [notFalseLit(v), notTrueLit(v)]];
      case 0b011:
        return [[falseLit(v)], [notFalseLit(v), notTrueLit(v)]];
      default:
        throw new Error("Invalid minterms");
    }
  }

  getDcSet(minterms: Minterm[]): number[][] {
    const dcSet: number[][] = [];

    const whitelist = new Set(minterms.flat().map(litVar));

    // A comparison of two conditions is TRUE or FALSE as its expansion is
    for (const v of whitelist) {
      const c = this.getClause(v);
      const expanded =
        c instanceof Clause.Exp && Clause.expandComparison(c.exp);
      if (!expanded) continue;
      const rules = [
        ...expanded.getMinterms(this, 0b011).map((m) => [trueLit(v), ...m]),
        ...expanded.getMinterms(this, 0b101).map((m) => [falseLit(v), ...m]),
      ];
      dcSet.push(...rules);
      for (const i of rules.flat()) whitelist.add(litVar(i));
    }

    // AS_NUMBER(x) and the like are TRUE or FALSE as x is where not NULL
    for (const v of [...whitelist]) {
      const c = this.getClause(v);
      if (!(c instanceof Clause.Compare) || !asType(c.lhs.expression()))
        continue;
      const [arg] = (c.lhs.expression() as Expression.FunctionCall).args;
      const x = this.getVar(
        new Clause.Compare(new Clause.Exp(arg), c.op, c.rhs),
      );
      dcSet.push([trueLit(v), notTrueLit(x)], [falseLit(v), notFalseLit(x)]);
      whitelist.add(x);
    }

    // AS_NUMBER(x) and the like as a condition is TRUE or FALSE as x is where
    // not NULL, and FALSE where x is the type's one false value
    for (const v of whitelist) {
      const c = this.getClause(v);
      const type = c instanceof Clause.Exp && asType(c.exp);
      if (!type) continue;
      const x = new Clause.Exp((c.exp as Expression.FunctionCall).args[0]);
      const equals = (value: boolean | number | string): number =>
        this.getVar(new Clause.Compare(x, "=", new Expression.Literal(value)));
      const isX = this.getVar(x);
      const isFalse = equals({ boolean: false, number: 0, string: "" }[type]!);
      dcSet.push(
        [trueLit(v), notTrueLit(isX)],
        [falseLit(v), notFalseLit(isX)],
        [trueLit(v), notFalseLit(isFalse)],
        [falseLit(v), notTrueLit(isFalse)],
      );
      if (type !== "boolean") continue;
      const isTrue = equals(true);
      dcSet.push(
        [trueLit(v), notTrueLit(isTrue)],
        [falseLit(v), notFalseLit(isTrue)],
      );
    }

    // The IS NULL variables of each atom, which the type rules below relate
    for (const v of [...whitelist])
      for (const n of this.getClause(v)!.getNullables())
        whitelist.add(this.getVar(n));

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
          if (t1 !== t2) dcSet.push([notTrueLit(n1), notTrueLit(n2)]);
          else
            dcSet.push(
              [notTrueLit(n1), trueLit(n2)],
              [trueLit(n1), notTrueLit(n2)],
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
          const lit = i ? falseLit(x) : trueLit(x);
          for (const [n, u] of nulls) {
            if (u < lo || u > hi) dcSet.push([notTrueLit(n), lit]);
            else if (lo === hi) dcSet.push([trueLit(n), lit]);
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
        .sort(compare)
        .filter((v, i, a) => !i || compare(a[i - 1], v));

      for (const [i, v] of valuesSorted.entries()) {
        const eq = this.getVar(new Clause.Compare(lhs, "=", v));
        const gt = this.getVar(new Clause.Compare(lhs, ">", v));
        const lt = this.getVar(new Clause.Compare(lhs, "<", v));

        dcSet.push([trueLit(eq), trueLit(gt)]);
        dcSet.push([trueLit(lt), trueLit(gt)]);
        dcSet.push([trueLit(lt), trueLit(eq)]);
        dcSet.push([falseLit(lt), falseLit(eq), falseLit(gt)]);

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
          // dcSet.push([trueLit(eq), trueLit(eq2)]);
          // dcSet.push([falseLit(lt), falseLit(gt2)]);

          // But we use non-minimal set because intermediate vars
          // between any two may not be present in the DC set.
          dcSet.push([falseLit(gt2), falseLit(lt)]);
          dcSet.push([trueLit(eq2), falseLit(lt)]);
          dcSet.push([trueLit(lt2), falseLit(lt)]);
          dcSet.push([falseLit(gt2), trueLit(gt)]);
          dcSet.push([falseLit(gt2), trueLit(eq)]);
          dcSet.push([trueLit(eq2), trueLit(gt)]);
          dcSet.push([trueLit(eq2), trueLit(eq)]);
          dcSet.push([trueLit(lt2), trueLit(gt)]);
          dcSet.push([trueLit(lt2), trueLit(eq)]);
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
          dcSet.push([trueLit(this.getVar(l1))]);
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
            dcSet.push([trueLit(this.getVar(l1)), trueLit(this.getVar(l2))]);
          } else if (likeImplies(p1, p2)) {
            dcSet.push([notTrueLit(this.getVar(l1)), trueLit(this.getVar(l2))]);
            dcSet.push([
              falseLit(this.getVar(l1)),
              notFalseLit(this.getVar(l2)),
            ]);
          } else if (likeImplies(p2, p1)) {
            dcSet.push([trueLit(this.getVar(l1)), notTrueLit(this.getVar(l2))]);
            dcSet.push([
              notFalseLit(this.getVar(l1)),
              falseLit(this.getVar(l2)),
            ]);
          }
        }
      }
    }

    for (const [lhsKey, likeGroup] of groupBy(likes, (c) => c.lhs.toString())) {
      // Each string the LIKE's operand is compared with, once
      const strings = new Map<string, Clause.Compare>();
      for (const c of comparisons)
        if (c.lhs.toString() === lhsKey && typeof c.rhs.value === "string")
          strings.set(c.rhs.value, c);

      for (const like of likeGroup) {
        if (like.contradiction) continue;
        const likeVar = this.getVar(like);
        const prefix = likePrefix(like.pattern);
        for (const [v, { lhs, rhs }] of strings) {
          const compareVar = (op: Clause.Compare["op"]): number =>
            this.getVar(new Clause.Compare(lhs, op, rhs));
          const implies = (op: Clause.Compare["op"]): number[] => [
            trueLit(likeVar),
            falseLit(compareVar(op)),
          ];
          const excludes = (op: Clause.Compare["op"]): number[] => [
            trueLit(likeVar),
            trueLit(compareVar(op)),
          ];
          // = 'fx' implies LIKE 'f%', and = 'x' rules it out
          if (likeMatches(like.pattern, like.fn ? changeCase(like.fn, v) : v))
            // Don't add eq=true AND like=null as DC; combined with eq=true AND
            // like=false, espresso would treat LIKE as don't-care when eq=true
            dcSet.push([trueLit(compareVar("=")), falseLit(likeVar)]);
          else dcSet.push(excludes("="));
          // Changing case changes the order
          if (like.fn) continue;
          // Every match starts with the prefix: 'f%' is from 'f' to before 'g'
          const order = compareStrings(v, prefix);
          if (order <= 0) dcSet.push(excludes("<"));
          if (order < 0) dcSet.push(implies(">"));
          if (order > 0 && !v.startsWith(prefix))
            dcSet.push(implies("<"), excludes(">"));
        }
      }
    }

    for (const v of whitelist) {
      const clause = this.getClause(v);
      const nullables = [...clause!.getNullables()].map((c) => this.getVar(c));
      // An IsNull variable only uses its TRUE bit, so needs neither rule
      if (!(clause instanceof Clause.IsNull)) {
        // Never both TRUE and FALSE
        dcSet.push([trueLit(v), falseLit(v)]);
        dcSet.push([
          ...nullables.map(notTrueLit),
          notFalseLit(v),
          notTrueLit(v),
        ]);
        for (const n of nullables) {
          dcSet.push([trueLit(n), falseLit(v)]);
          dcSet.push([trueLit(n), trueLit(v)]);
          whitelist.add(n);
        }
      }

      if (clause instanceof Clause.IsNull) {
        // NULL wherever an operand is, through nested operations
        const stack = [clause.operand.expression()];
        while (stack.length) {
          for (const o of nullOperands(stack.pop()!)) {
            for (const d of findIsNullDeps(o)) {
              const n = this.getVar(new Clause.IsNullVar(new Clause.Exp(d)));
              dcSet.push([trueLit(n), notTrueLit(v)]);
              stack.push(d);
            }
          }
        }
        if (clause.operand instanceof Clause.Exp) {
          if (clause.operand.exp instanceof Expression.Parameter) {
            const str = clause.operand.exp.path.toString();
            if (str === "DeviceID.ID" || str === "_id")
              dcSet.push([trueLit(v)]);
          }
        }
      }
    }
    return dcSet.filter((m) => m.every((i) => whitelist.has(litVar(i))));
  }

  bias(a: number, b: number): number {
    // Bias towards 1 then true
    return (a & 1) - (b & 1) || (a & 2) - (b & 2);
  }

  // TRUE exactly on the cubes, or with notFalse, not FALSE exactly on them
  toExpression(sop: number[][], notFalse = false): Expression {
    let res: Expression = new Expression.Literal(false);
    cubes: for (const cube of sop) {
      // A bit for each of a variable's literals: not FALSE, FALSE, not TRUE, TRUE
      const literals = new Map<number, number>();
      for (const i of cube) {
        const v = litVar(i);
        literals.set(v, (literals.get(v) ?? 0) | (1 << (i & 3)));
      }
      let conjs: Expression = new Expression.Literal(true);
      for (const [v, bits] of literals) {
        const clause = this.getClause(v);
        if (!clause) throw new Error("Invalid literal");
        // Empty: a bit and its negation, or both TRUE and FALSE
        if ([0b0011, 0b1100, 0b1010].some((b) => (bits & b) === b))
          continue cubes;
        const exp = clause.expression();
        const is = (op: string): Expression =>
          reduce(new Expression.Unary(op, exp));
        let lit: Expression;
        if (clause instanceof Clause.IsNull)
          lit = bits & 0b1000 ? exp : not(exp);
        else if (bits & 0b1000) lit = notFalse ? is("IS TRUE") : exp;
        else if (bits & 0b0010) lit = notFalse ? is("IS FALSE") : not(exp);
        else if (bits === 0b0101) lit = is("IS NULL");
        else if (bits === 0b0001) lit = notFalse ? exp : is("IS NOT FALSE");
        else lit = notFalse ? not(exp) : is("IS NOT TRUE");
        conjs = Expression.and(conjs, lit);
      }
      res = Expression.or(res, conjs);
    }
    return res;
  }
}

// NOT exp, taken into a comparison, LIKE or IS NULL
function not(exp: Expression): Expression {
  if (exp instanceof Expression.Unary) {
    if (exp.operator === "IS NULL")
      return new Expression.Unary("IS NOT NULL", exp.operand);
    if (exp.operator === "IS NOT NULL")
      return new Expression.Unary("IS NULL", exp.operand);
    if (exp.operator === "NOT") return exp.operand;
  } else if (exp instanceof Expression.Binary) {
    const op = NEGATIONS[exp.operator];
    if (exp instanceof Expression.Like)
      return new Expression.Like(
        op as Expression.Like["operator"],
        exp.left,
        exp.right,
        exp.escape,
      );
    if (op) return new Expression.Binary(op, exp.left, exp.right);
  }
  return new Expression.Unary("NOT", exp);
}

// TRUE where the clause is, and NULL or FALSE elsewhere
function whereTrue(clause: Clause): Expression {
  const context = new SynthContext();
  return context.toExpression(
    context.minimize(clause.getMinterms(context, 0b100)),
  );
}

// Whether the printed literal can be NULL, unless getDcSet() rules it out
function nullable(context: SynthContext, i: number): boolean {
  return !!(i & 1) && !(context.getClause(litVar(i)) instanceof Clause.IsNull);
}

// Where printTrue(sop, wrapped) isn't FALSE
function whereNotFalse(
  context: SynthContext,
  sop: Minterm[],
  wrapped: Set<number>[] = [],
): Minterm[] {
  return sop.map((m, k) =>
    m.map((i) => (nullable(context, i) && !wrapped[k]?.has(i) ? i ^ 3 : i)),
  );
}

// The literals of a TRUE cube to print inside IS TRUE: those a cube of
// notFalseMin containing it keeps as they are. The others it relaxes to allow
// NULL, or leaves out, so bare they can't be NULL where the clause is FALSE.
function wrappedLiterals(
  context: SynthContext,
  cube: Minterm,
  notFalseMin: Minterm[],
): Set<number> {
  const nullables = cube.filter((i) => nullable(context, i));
  const container = notFalseMin.find((m) =>
    m.every((i) => cube.includes(i) || nullables.includes(i ^ 3)),
  );
  const kept = nullables.filter((i) => !container || container.includes(i));
  // None bare: wrap all of it, so the cube joins the one shared IS TRUE
  return new Set(kept.length < nullables.length ? kept : cube);
}

// Prints cube k of sop with the literals in wrapped[k] inside IS TRUE, as in
// a AND (b > 1) IS TRUE; cubes with every literal wrapped share one IS TRUE
function printTrue(
  context: SynthContext,
  sop: Minterm[],
  wrapped: Set<number>[],
): Expression {
  const isTrue = (s: Minterm[]): Expression =>
    reduce(new Expression.Unary("IS TRUE", context.toExpression(s)));
  const whole = sop.filter((m, k) => m.every((i) => wrapped[k].has(i)));
  let res = whole.length ? isTrue(whole) : new Expression.Literal(false);
  for (const [k, cube] of sop.entries()) {
    const bare = cube.filter((i) => !wrapped[k].has(i));
    if (!bare.length) continue;
    const inside = cube.filter((i) => wrapped[k].has(i));
    let exp = context.toExpression([bare]);
    if (inside.length) exp = Expression.and(exp, isTrue([inside]));
    res = Expression.or(res, exp);
  }
  return res;
}

// TRUE, FALSE and NULL where the clause is, as trueExp OR (NULL AND nullExp)
function synthesize(clause: Clause): Expression {
  const context = new SynthContext();
  const trueCubes = clause.getMinterms(context, 0b100);
  // TRUE or NULL. NULL alone can take exponential time to work out.
  const notFalseCubes = clause.getMinterms(context, 0b101);
  const trueMin = context.minimize(trueCubes);
  let wrapped = trueMin.map(() => new Set<number>());
  let nullCover = notFalseCubes;
  // a > 1 in trueExp is NULL where a is, so trueExp can be NULL past trueMin
  const bareNotFalse = whereNotFalse(context, trueMin);
  // Where it's NULL the clause must be too, or some literals go inside IS TRUE
  if (!context.tautology([...complement(bareNotFalse), ...notFalseCubes])) {
    // Where the clause isn't FALSE. Never NULL (filters), it would only relax
    // into impossible cases and split up the one IS TRUE, so it's skipped.
    const notFalseMin = context.tautology([
      ...complement(notFalseCubes),
      ...trueCubes,
    ])
      ? []
      : context.minimize(notFalseCubes);
    wrapped = trueMin.map((cube) =>
      wrappedLiterals(context, cube, notFalseMin),
    );
    // The same cubes in fewer terms, so nullMin starts from it
    nullCover = notFalseMin;
  }
  const trueExp = printTrue(context, trueMin, wrapped);
  const trueExpNotFalse = whereNotFalse(context, trueMin, wrapped);
  // NULL AND nullExp is NULL where nullExp isn't FALSE, so it must be FALSE
  // where the clause is, and needn't be anything where trueExp isn't FALSE
  const nullMin = context.minimize(nullCover, trueExpNotFalse);
  if (!nullMin.length) return trueExp;
  const nullExp = context.toExpression(nullMin, true);
  return Expression.or(
    trueExp,
    Expression.and(new Expression.Literal(null), nullExp),
  );
}

// The clause as a CASE, each WHEN minimized with the earlier ones as DC
function synthesizeCase(clause: Clause.Conditional): Expression {
  const context = new SynthContext();
  const cases: { when: Minterm[]; then: Expression }[] = [];

  for (;;) {
    let minterms = clause.condition.getMinterms(context, 0b100);
    const then = clause.then.expression();
    if (cases.length && then.equals(cases[cases.length - 1].then))
      minterms.push(...cases.pop()!.when);
    minterms = context.minimize(
      minterms,
      cases.flatMap((c) => c.when),
    );
    if (minterms.length) {
      cases.push({ when: minterms, then });
      if (minterms.length === 1 && !minterms[0].length) break;
    }
    if (clause.otherwise instanceof Clause.Conditional)
      clause = clause.otherwise;
    else
      clause = new Clause.Conditional(
        new Clause.Exp(new Expression.Literal(true)),
        clause.otherwise,
        new Clause.Exp(new Expression.Literal(null)),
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
        new Expression.Conditional(context.toExpression(c.when), c.then, res),
      );
    }
  }

  return res;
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

// Replaces a condition by TRUE in expr. The parts of an AND are looked for one by
// one, as expr may only have some of them. The inside of a comparison isn't
// searched: the condition n holds for any number but 0, so n < 9 can't become
// TRUE < 9.
function assume(expr: Expression, condition: Expression): Expression {
  if (condition instanceof Expression.Binary && condition.operator === "AND")
    return assume(assume(expr, condition.left), condition.right);
  if (expr.equals(condition)) return new Expression.Literal(true);
  if (!(expr instanceof Expression.Binary)) return expr;
  const { operator, left, right } = expr;
  if (operator === "AND")
    return Expression.and(assume(left, condition), assume(right, condition));
  if (operator === "OR")
    return Expression.or(assume(left, condition), assume(right, condition));
  return expr;
}

// Returns a filter for the same rows as expr among those in `within`. It can be
// anything for other rows, so it's often shorter.
export function minimizeWithin(
  expr: Expression,
  within: Expression,
): Expression {
  // Minimizing would drop `within` from expr too, but slowly if it's a long list
  // of IDs, as the other conditions are first repeated for each of them
  const clause = Clause.fromExpression(normalize(assume(expr, within)));
  const withinClause = Clause.fromExpression(normalize(within));

  const context = new SynthContext();
  const minterms = clause.getMinterms(context, 0b100);
  const outside = withinClause.getMinterms(context, 0b011);

  // A long list of IDs that only `within` names would be slow. So none of them
  // are added to the result, and the rules between two of them are left out.
  const named = new Set(
    [...minterms, ...context.getDcSet(minterms)].flat().map(litVar),
  );
  const isNamed = (l: number): boolean => named.has(litVar(l));
  const rules = context
    .getDcSet([...minterms, ...outside])
    .filter((rule) => rule.length !== 2 || rule.some(isNamed));

  const minimized = espresso(minterms, [...rules, ...outside], {
    canLower: isNamed,
    bias: context.bias,
  });
  return context.toExpression(minimized);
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
  return context.tautology([
    ...synt2.getMinterms(context, 0b011),
    ...synt1.getMinterms(context, 0b100),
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
  return (
    context.tautology([
      ...synth1.getMinterms(context, 0b011),
      ...synth2.getMinterms(context, 0b100),
    ]) &&
    context.tautology([
      ...synth2.getMinterms(context, 0b011),
      ...synth1.getMinterms(context, 0b100),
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
