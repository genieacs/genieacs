import test from "node:test";
import assert from "node:assert";
import { Collection } from "mongodb";
import { Value } from "../lib/common/expression.ts";
import MergeCursor from "../lib/db/merge-cursor.ts";

type Row = { P?: { _value: unknown }; id?: number };

interface FakeCursor {
  rows: Row[];
  sortFields?: Record<string, number>;
  limitCount?: number;
  projection?: Record<string, 1>;
  closed: boolean;
}

// Each query's rows, already sorted as MongoDB would, are in its filter.
// Returns the cursor and those it opens on the collection.
function mergeQueries(
  queries: { rows: Row[]; start: Value; constants?: Record<string, Value> }[],
): [MergeCursor, FakeCursor[]] {
  const opened: FakeCursor[] = [];
  const collection = {
    find: ({ rows }: { rows: Row[] }) => {
      let i = 0;
      const cursor = {
        rows,
        closed: false,
        sort(fields: Record<string, number>) {
          this.sortFields = fields;
          return this;
        },
        limit(count: number) {
          this.limitCount = count;
          return this;
        },
        project(projection: Record<string, 1>) {
          this.projection = projection;
          return this;
        },
        next() {
          const end = Math.min(rows.length, this.limitCount ?? Infinity);
          return Promise.resolve(i < end ? rows[i++] : null);
        },
        close() {
          this.closed = true;
          return Promise.resolve();
        },
      } as FakeCursor & Record<string, unknown>;
      opened.push(cursor);
      return cursor;
    },
  };
  return [
    new MergeCursor(
      collection as unknown as Collection,
      queries.map(({ rows, start, constants = {} }) => ({
        filter: { rows },
        start,
        constants,
      })),
    ),
    opened,
  ];
}

function rowsOf(...values: unknown[]): Row[] {
  return values.map((v) => (v == null ? {} : { P: { _value: v } }));
}

async function readValues(cursor: MergeCursor): Promise<unknown[]> {
  const values = [];
  for await (const doc of cursor) values.push(doc.P?._value ?? null);
  return values;
}

const DATES = [new Date(10), new Date(30)];

void test("MergeCursor sorts dates as numbers", async () => {
  const [ascending] = mergeQueries([
    { rows: rowsOf(null, 5, 20, "x", true), start: null },
    { rows: rowsOf(...DATES), start: -8.64e15 },
  ]);
  assert.deepStrictEqual(await readValues(ascending.sort({ "P._value": 1 })), [
    null,
    5,
    DATES[0],
    20,
    DATES[1],
    "x",
    true,
  ]);

  const [descending] = mergeQueries([
    { rows: rowsOf(true, "x", 20, 5, null), start: true },
    { rows: rowsOf(DATES[1], DATES[0]), start: 8.64e15 },
  ]);
  assert.deepStrictEqual(
    await readValues(descending.sort({ "P._value": -1 })),
    [true, "x", DATES[1], 20, DATES[0], 5, null],
  );
});

void test("MergeCursor sorts rows that tie by the next field", async () => {
  const [cursor] = mergeQueries([
    {
      rows: [
        { P: { _value: 10 }, id: 3 },
        { P: { _value: 10 }, id: 1 },
      ],
      start: null,
    },
    { rows: [{ P: { _value: new Date(10) }, id: 2 }], start: -8.64e15 },
  ]);
  const ids = [];
  for await (const doc of cursor.sort({ "P._value": 1, id: -1 }))
    ids.push(doc.id);
  assert.deepStrictEqual(ids, [3, 2, 1]);
});

void test("MergeCursor sorts by fields that are the same in all rows of a query", async () => {
  const [cursor, opened] = mergeQueries([
    { rows: rowsOf(1, 3), start: null, constants: { tag: null } },
    { rows: rowsOf(1, 2, 3), start: null, constants: { tag: true } },
  ]);
  cursor.project({ id: 1 }).sort({ "P._value": 1, tag: -1 });
  assert.deepStrictEqual(await readValues(cursor), [1, 1, 2, 3, 3]);
  for (const { sortFields, projection } of opened) {
    assert.deepStrictEqual(sortFields, { "P._value": 1 });
    assert.deepStrictEqual(projection, { id: 1, "P._value": 1 });
  }
});

void test("MergeCursor runs a query only once the merge gets to its start", async () => {
  const queries = [
    { rows: rowsOf(...DATES), start: -8.64e15 },
    { rows: rowsOf(null, null, 20), start: null },
  ];
  const [nulls, nullsOpened] = mergeQueries(queries);
  nulls.sort({ "P._value": 1 }).limit(2);
  assert.deepStrictEqual(await readValues(nulls), [null, null]);
  assert.strictEqual(nullsOpened.length, 1);

  // Each query is limited to the rows still needed, with those to skip
  const [page, pageOpened] = mergeQueries(queries);
  page.sort({ "P._value": 1 }).skip(1).limit(3);
  assert.deepStrictEqual(await readValues(page), [null, DATES[0], 20]);
  assert.deepStrictEqual(
    pageOpened.map((c) => c.limitCount),
    [4, 2],
  );
});

void test("MergeCursor runs the next query when the others have no more rows", async () => {
  const [cursor, opened] = mergeQueries([
    { rows: rowsOf(null), start: null },
    { rows: rowsOf(...DATES), start: -8.64e15 },
  ]);
  cursor.sort({ "P._value": 1 }).limit(5);
  assert.deepStrictEqual(await readValues(cursor), [null, ...DATES]);
  assert.strictEqual(opened.length, 2);
});

void test("MergeCursor adds the sort fields to the projection", async () => {
  const queries = [{ rows: rowsOf(1), start: null }];
  const [added, addedOpened] = mergeQueries(queries);
  added.project({ _id: 1, "P._valueX": 1 }).sort({ "P._value": 1 });
  await readValues(added);
  assert.deepStrictEqual(addedOpened[0].projection, {
    _id: 1,
    "P._valueX": 1,
    "P._value": 1,
  });

  // MongoDB rejects a field along with its parent
  const [parent, parentOpened] = mergeQueries(queries);
  parent.project({ P: 1 }).sort({ "P._value": 1 });
  await readValues(parent);
  assert.deepStrictEqual(parentOpened[0].projection, { P: 1 });
});

void test("MergeCursor closes its cursors when the reader stops early", async () => {
  const [cursor, opened] = mergeQueries([
    { rows: rowsOf(5, 20), start: null },
    { rows: rowsOf(...DATES), start: -8.64e15 },
  ]);
  for await (const doc of cursor.sort({ "P._value": 1 })) {
    assert.strictEqual(doc.P._value, 5);
    break;
  }
  assert.deepStrictEqual(
    opened.map((c) => c.closed),
    [true, true],
  );
});
