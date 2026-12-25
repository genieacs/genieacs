import { Collection, FindCursor } from "mongodb";
import { Value } from "../common/expression.ts";
import { compareValues } from "../common/expression/evaluate.ts";
import { SortedQuery } from "./synth.ts";

type Doc = Record<string, any>;

function getValue(doc: Doc, field: string): Value {
  const v = field.split(".").reduce((obj, k) => obj?.[k], doc) ?? null;
  return (v instanceof Date ? +v : v) as Value;
}

// Like a MongoDB cursor, but merges the results of several queries in the order
// expressions compare values
export default class MergeCursor {
  private _collection: Collection<any>;
  private _queries: SortedQuery[];
  private _projection: Record<string, 1> | null = null;
  private _sort: [string, number][] = [];
  private _skip = 0;
  private _limit = Infinity;

  constructor(collection: Collection<any>, queries: SortedQuery[]) {
    this._collection = collection;
    this._queries = queries;
  }

  project(projection: Record<string, 1>): this {
    this._projection = projection;
    return this;
  }

  sort(sort: Record<string, number>): this {
    this._sort = Object.entries(sort);
    return this;
  }

  skip(count: number): this {
    this._skip = count;
    return this;
  }

  limit(count: number): this {
    this._limit = count;
    return this;
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<Doc, void, undefined> {
    const end = this._skip + this._limit;
    const waiting = [...this._queries].sort((a, b) =>
      this._compare([a.start], [b.start]),
    );
    const cursors: FindCursor<Doc>[] = [];
    // The next row of each cursor that has more, in order
    const rows: { doc: Doc; key: Value[]; cursor: FindCursor<Doc> }[] = [];

    const readNext = async (cursor: FindCursor<Doc>): Promise<void> => {
      const doc = await cursor.next();
      if (!doc) return;
      const key = this._sort.map(([field]) => getValue(doc, field));
      const i = rows.findIndex((row) => this._compare(key, row.key) < 0);
      rows.splice(i < 0 ? rows.length : i, 0, { doc, key, cursor });
    };

    try {
      for (let i = 0; i < end; ) {
        // With no rows left, move on to where the next query starts
        const position = rows.length ? rows[0].key[0] : waiting[0]?.start;
        if (position === undefined) break;

        const due = waiting
          .filter((q) => this._compare([q.start], [position]) <= 0)
          .map((q) => this._find(q, end - i));
        if (due.length) {
          waiting.splice(0, due.length);
          cursors.push(...due);
          await Promise.all(due.map(readNext));
          continue;
        }

        const { doc, cursor } = rows.shift()!;
        if (i++ >= this._skip) yield doc;
        await readNext(cursor);
      }
    } finally {
      await Promise.all(cursors.map((cursor) => cursor.close()));
    }
  }

  // Compares the values of as many sort fields as a has
  private _compare(a: Value[], b: Value[]): number {
    for (const [i, v] of a.entries()) {
      const c = compareValues(v, b[i]);
      if (c) return c * this._sort[i][1];
    }
    return 0;
  }

  private _find(query: SortedQuery, limit: number): FindCursor<Doc> {
    const cursor = this._collection.find(query.filter as Doc);
    cursor.sort(Object.fromEntries(this._sort) as Record<string, 1 | -1>);
    if (limit < Infinity) cursor.limit(limit);
    if (this._projection) {
      const projection = { ...this._projection };
      // The merge needs the sort fields, unless there as part of a parent
      for (const [field] of this._sort) {
        const isIncluded = Object.keys(projection).some((k) =>
          `${field}.`.startsWith(`${k}.`),
        );
        if (!isIncluded) projection[field] = 1;
      }
      cursor.project(projection);
    }
    return cursor;
  }
}
