import test from "node:test";
import assert from "node:assert";
import {
  bookmarkToExpression,
  paginate,
  toBookmark,
} from "../lib/common/expression/pagination.ts";
import Expression, { Value } from "../lib/common/expression.ts";
import { compareValues } from "../lib/common/expression/evaluate.ts";
import { covers, minimize, subtract } from "../lib/common/expression/synth.ts";

const VALUES = [null, -1, false, "a"];
const PARAMS = ["param1", "param2"];

type Row = Record<string, Value> & { id: number };

const ROWS: Row[] = [];
for (let i = 0; i < VALUES.length ** PARAMS.length; ++i) {
  const row: Row = { id: i + 1 };
  for (const [j, p] of PARAMS.entries())
    row[p] = VALUES[Math.trunc(i / VALUES.length ** j) % VALUES.length];
  ROWS.push(row);
}

// Checked with our own evaluator, as SQLite has no booleans
function query(filter: Expression, sort: Record<string, number>): Row[] {
  const rows = ROWS.filter((row) => {
    const v = filter.evaluate((e) =>
      e instanceof Expression.Parameter
        ? new Expression.Literal(row[e.path.toString()])
        : e,
    );
    assert.ok(v instanceof Expression.Literal, filter.toString());
    return !!v.value;
  });
  return rows.sort((a, b) => {
    for (const [k, d] of Object.entries(sort)) {
      const c = compareValues(a[k], b[k]);
      if (c) return c * d;
    }
    return 0;
  });
}

function getAllSortOrders(columns: string[]): Array<Record<string, number>> {
  const sortOrders: Array<Record<string, number>> = [];

  function generateOrders(
    remaining: string[],
    current: Record<string, number>,
  ): void {
    if (remaining.length === 0) {
      sortOrders.push({ ...current });
      return;
    }

    for (const column of remaining) {
      const newRemaining = remaining.filter((c) => c !== column);
      current[column] = -1;
      generateOrders(newRemaining, current);
      current[column] = 1;
      generateOrders(newRemaining, current);
      delete current[column];
    }
  }

  generateOrders(columns, {});
  return sortOrders;
}

function testPaginate(
  q1: Expression,
  q2: Expression,
  sort: Record<string, number>,
): void {
  const allMatches = query(q2, sort);
  const afterGap = paginate(q1, q2, sort);
  const fulfilled = Expression.and(
    q2,
    new Expression.Unary("IS NOT TRUE", afterGap),
  );
  const diff = Expression.and(q2, afterGap);
  assert.ok(covers(q1, fulfilled));

  const fulfilledMatches = query(fulfilled, sort);

  const diffMatches = query(diff, sort);
  assert.deepStrictEqual(allMatches, [...fulfilledMatches, ...diffMatches]);

  if (allMatches.length === fulfilledMatches.length) return;

  const nextMatches = allMatches.slice(
    fulfilledMatches.length,
    fulfilledMatches.length + 1,
  );
  const bookmark = toBookmark(sort, nextMatches[nextMatches.length - 1]);
  const bookmarkFilter = bookmarkToExpression(bookmark, sort);
  const capped = Expression.and(q2, bookmarkFilter);

  assert.ok(!covers(q1, capped));
  const cappedMatches = query(capped, sort);
  assert.deepStrictEqual(cappedMatches, [...fulfilledMatches, ...nextMatches]);
  const min = minimize(
    new Expression.Unary("IS TRUE", Expression.or(q1, capped)),
  );
  testPaginate(min, q2, sort);
}

void test("paginate", () => {
  const cases: [string, string][] = [["param2 < 'a'", "param1 >= 'a'"]];
  const params = ["id", ...PARAMS];
  const sortOrders = getAllSortOrders(params);

  for (const [q1, q2] of cases)
    for (const sort of sortOrders) {
      testPaginate(Expression.parse(q1), Expression.parse(q2), sort);
    }
});

void test("paginate a list of IDs", () => {
  const fetched = Expression.parse("param2 < 'a'");
  const ids = Expression.parse(
    "id = 2 OR id = 5 OR id = 7 OR id = 12 OR id = 15",
  );
  for (const sort of getAllSortOrders(["param1", "id"]))
    testPaginate(fetched, ids, sort);
});

function idsOf(rows: Row[]): Set<number> {
  return new Set(rows.map((r) => r.id));
}

function isFalse(expr: Expression): boolean {
  return expr instanceof Expression.Literal && !expr.value;
}

// Simulates the reactive store's chunked pagination flow: probe the
// pageSize-th uncovered record, bound the filter by its bookmark, request
// subtract(coverage, bounded), accumulate coverage. Verifies the synth
// subtract()/covers() algebra over bookmark-shaped range conditions against
// the evaluator's ground truth at every step.
function testChunkedSubtract(
  filterStr: string,
  sort: Record<string, number>,
  pageSize: number,
): void {
  const filter = Expression.parse(filterStr);
  const ctx = `filter=${filterStr} sort=${JSON.stringify(sort)}`;

  const allMatches = query(filter, sort);
  let coverage: Expression = new Expression.Literal(false);
  const fetched = new Set<number>();

  const maxRounds = Math.ceil(allMatches.length / pageSize) + 1;
  for (let round = 0; ; ++round) {
    const remainder = subtract(coverage, filter);
    if (isFalse(remainder)) break;
    assert.ok(round < maxRounds, `no convergence: ${ctx}`);

    // The remainder must be exactly the uncovered part of the filter
    const remainderMatches = query(remainder, sort);
    const expectedRemainder = allMatches.filter((r) => !fetched.has(r.id));
    assert.deepStrictEqual(
      idsOf(remainderMatches),
      idsOf(expectedRemainder),
      `remainder mismatch (round ${round}): ${ctx}`,
    );

    // Probe the pageSize-th uncovered record; fewer than pageSize left means
    // a null bookmark, i.e. fetch the rest unbounded
    let bounded = filter;
    if (remainderMatches.length > pageSize) {
      const bookmark = toBookmark(sort, remainderMatches[pageSize - 1]);
      bounded = Expression.and(filter, bookmarkToExpression(bookmark, sort));
    }

    // The store would request subtract(coverage, bounded): it must not
    // re-fetch covered records, and must include (at least) the next
    // pageSize records — boundary ties on non-unique sort keys may admit
    // extras, which is fine
    const diff = subtract(coverage, bounded);
    const diffMatches = query(diff, sort);
    const diffIds = idsOf(diffMatches);
    for (const id of diffIds) {
      assert.ok(
        !fetched.has(id),
        `chunk re-fetches covered row ${id} (round ${round}): ${ctx}`,
      );
    }
    for (const r of expectedRemainder.slice(0, pageSize)) {
      assert.ok(
        diffIds.has(r.id),
        `chunk misses row ${r.id} (round ${round}): ${ctx}`,
      );
    }

    for (const id of diffIds) fetched.add(id);
    coverage = minimize(
      new Expression.Unary("IS TRUE", Expression.or(coverage, diff)),
    );
    assert.ok(
      covers(coverage, bounded),
      `bounded region not covered after fetch (round ${round}): ${ctx}`,
    );
  }

  assert.deepStrictEqual(fetched, idsOf(allMatches), `incomplete: ${ctx}`);
}

void test("subtract over bookmark-bounded chunk regions", () => {
  const filters = ["true", "param1 >= 'a'", "param1 >= 'a' OR param2 < 'a'"];

  // Unique sort tuples (id is part of every sort, as applyDefaultSort
  // guarantees in production)
  for (const filter of filters) {
    for (const sort of getAllSortOrders(["id", ...PARAMS]))
      testChunkedSubtract(filter, sort, 3);
  }

  // Non-unique sort tuples: boundary ties get admitted into chunks; the
  // algebra must still converge without ever re-fetching a covered row
  for (const sort of getAllSortOrders(PARAMS))
    testChunkedSubtract("true", sort, 3);
});
