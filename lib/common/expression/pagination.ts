import { complement } from "espresso-iisojs";
import Expression, { Value } from "../expression.ts";
import { compareValues } from "./evaluate.ts";
import normalize from "./normalize.ts";
import {
  Clause,
  SynthContext,
  litVar,
  notFalseLit,
  notTrueLit,
  trueLit,
} from "./synth.ts";
import Path from "../path.ts";

type Bookmark = Record<string, null | boolean | number | string>;

type Minterm = number[];

export function toBookmark(
  sort: Record<string, number>,
  row: Record<string, string | number | boolean | null | { value: [string] }>,
): Bookmark {
  const bookmark: Bookmark = {};
  for (const param of Object.keys(sort)) {
    if (row[param] == null) bookmark[param] = null;
    else if (typeof row[param] !== "object") bookmark[param] = row[param];
    else bookmark[param] = row[param].value?.[0];
  }
  return bookmark;
}

// Orders rows as bookmarkToExpression() does
export function compareFunction(
  sort: Record<string, number>,
): (a: unknown, b: unknown) => number {
  const getValue = (row: unknown, param: string): Value => {
    const v = (row as Record<string, unknown>)[param];
    if (v == null || typeof v !== "object") return (v ?? null) as Value;
    return (v as { value?: Value[] }).value?.[0] ?? null;
  };

  return (a, b) => {
    for (const [param, asc] of Object.entries(sort)) {
      const c = compareValues(getValue(a, param), getValue(b, param));
      if (c) return Math.sign(c) * asc;
    }
    return 0;
  };
}

export function bookmarkToExpression(
  bookmark: Bookmark,
  sort: Record<string, number>,
): Expression {
  return Object.entries(sort)
    .reverse()
    .reduce(
      (cur, kv) => {
        const [param, asc] = kv;
        const p = new Expression.Parameter(Path.parse(param));
        const b = new Expression.Literal(bookmark[param]);
        if (asc < 0) {
          if (bookmark[param] == null) {
            return Expression.or(
              new Expression.Unary("IS NOT NULL", p),
              Expression.and(new Expression.Unary("IS NULL", p), cur),
            );
          }
          return new Expression.Binary(
            "OR",
            new Expression.Binary(">", p, b),
            new Expression.Binary("AND", new Expression.Binary("=", p, b), cur),
          );
        } else {
          let f: Expression = new Expression.Unary("IS NULL", p);
          if (bookmark[param] == null) return Expression.and(f, cur);
          f = Expression.or(f, new Expression.Binary("<", p, b));
          return Expression.or(
            f,
            Expression.and(new Expression.Binary("=", p, b), cur),
          );
        }
      },
      new Expression.Literal(true) as Expression,
    );
}

function getCover(
  context: SynthContext,
  minterm: Minterm,
  allSort: [string, number][],
): Minterm[] {
  if (!allSort.length) return [[]];
  const [param, sort] = allSort[0];

  const cov: Minterm = [];
  const nextCov: Minterm = [];

  if (sort > 0) {
    const lhs = new Clause.Exp(new Expression.Parameter(Path.parse(param)));
    const isNull = context.getVar(new Clause.IsNullVar(lhs));
    cov.push(notTrueLit(isNull));
  }

  for (const m of minterm) {
    const clause = context.getClause(litVar(m));
    if (clause instanceof Clause.IsNull) {
      if (!(clause.operand instanceof Clause.Exp)) continue;
      if (!(clause.operand.exp instanceof Expression.Parameter)) continue;
      if (clause.operand.exp.path.toString() !== param) continue;
      nextCov.push(m);
      if (sort < 0 && m & 1) cov.push(m, m ^ 1);
    } else if (clause instanceof Clause.Compare) {
      if (!(clause.lhs instanceof Clause.Exp)) continue;
      if (!(clause.lhs.exp instanceof Expression.Parameter)) continue;
      if (clause.lhs.exp.path.toString() !== param) continue;
      if (!(m & 1) && sort > 0) continue;
      nextCov.push(m);

      const negate = (m ^ (m >> 1)) & 1;

      if (sort > 0) {
        if (
          (clause.op === "=" && !negate) ||
          (clause.op === ">" && !negate) ||
          (clause.op === "<" && negate)
        ) {
          const c = new Clause.Compare(clause.lhs, ">", clause.rhs);
          const v = context.getVar(c);
          cov.push(trueLit(v));
        }
      } else if (sort < 0) {
        if (
          (clause.op === "=" && !negate) ||
          (clause.op === ">" && negate) ||
          (clause.op === "<" && !negate)
        ) {
          const c = new Clause.Compare(clause.lhs, "<", clause.rhs);
          const v = context.getVar(c);
          cov.push(notFalseLit(v));
        }
      }
    }
  }

  const next = getCover(context, minterm, allSort.slice(1));

  return [cov, ...next.map((n) => [...nextCov, ...n])];
}

// Finds the first gap in what's been fetched of `toFetch`, in sort order. Returns
// a filter for everything from there on, whether or not it's in `toFetch`, or
// FALSE if there's no gap.
export function paginate(
  fetched: Expression,
  toFetch: Expression,
  sort: Record<string, number>,
): Expression {
  toFetch = normalize(toFetch);
  if (toFetch instanceof Expression.Literal && !toFetch.value)
    return new Expression.Literal(false);

  fetched = normalize(fetched);
  if (fetched instanceof Expression.Literal && !fetched.value)
    return new Expression.Literal(true);

  const synth1 = Clause.fromExpression(fetched);
  const synth2 = Clause.fromExpression(toFetch);

  const context = new SynthContext();

  const fetchedMinterms = synth1.getMinterms(context, 0b100);
  const toFetchMinterms = synth2.getMinterms(context, 0b100);

  // Minimized, as complement() spells out what the DC set rules out
  const gaps = context.minimize(
    complement([...fetchedMinterms, ...context.getDcSet(fetchedMinterms)]),
  );

  // The parts of the gaps that are in `toFetch`. One pair at a time, as leaving
  // it to complement() is slow if `toFetch` is a long list of IDs.
  const gapsToFetch = toFetchMinterms.flatMap((m) =>
    gaps.flatMap((gap) => context.minimize([[...m, ...gap]])),
  );

  // One gap at a time, as minimizing all of them together is slow
  const sortEntries = Object.entries(sort);
  const afterGap = gapsToFetch.reduce<Minterm[]>(
    (cur, gap) =>
      context.minimize([...cur, ...getCover(context, gap, sortEntries)]),
    [],
  );

  return context.toExpression(afterGap);
}
