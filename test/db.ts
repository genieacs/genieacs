import test from "node:test";
import assert from "node:assert";
import { EJSON } from "bson";
import { Filter } from "mongodb";
import Expression, { Value } from "../lib/common/expression.ts";
import { convertOldPrecondition } from "../lib/db/util.ts";
import { SortedQuery, toMongoQuery, toSortedQueries } from "../lib/db/synth.ts";
import { bookmarkToExpression } from "../lib/common/expression/pagination.ts";

const EARLIEST_DATE = { $date: { $numberLong: "-8640000000000000" } };

void test("convertOldPrecondition", () => {
  const tests = [
    [{}, "TRUE"],
    [{ test: "test" }, 'test = "test"'],
    [{ test: { $eq: "test" } }, 'test = "test"'],
    [{ test: { $ne: "test" } }, 'test <> "test" OR test IS NULL'],
    [{ test: { $gte: "test" } }, 'test >= "test"'],
    [{ "Tags.test": true }, "Tags.test IS NOT NULL"],
    [{ "Tags.test": false }, "Tags.test IS NULL"],
    [{ "Tags.test": { $exists: true } }, "Tags.test IS NOT NULL"],
    [{ "Tags.test": { $exists: false } }, "Tags.test IS NULL"],
    [{ "Tags.test": { $ne: true } }, "Tags.test IS NULL"],
    [{ "Tags.test": { $ne: false } }, "Tags.test IS NOT NULL"],
    [{ "Tags.test": { $eq: true } }, "Tags.test IS NOT NULL"],
    [{ "Tags.test": { $eq: false } }, "Tags.test IS NULL"],
    [{ _tags: "test" }, "Tags.test IS NOT NULL"],
    [{ _tags: { $ne: "test" } }, "Tags.test IS NULL"],
    [{ _tags: { $eq: "test" } }, "Tags.test IS NOT NULL"],
    [
      { $and: [{ test: "test" }, { test: { $ne: "test" } }] },
      'test = "test" AND (test <> "test" OR test IS NULL)',
    ],
    [{ test: "test", test2: "test2" }, 'test = "test" AND test2 = "test2"'],
    [
      { $or: [{ test: "test" }, { test: { $ne: "test" } }] },
      'test = "test" OR test <> "test" OR test IS NULL',
    ],
    [
      { test: { $gte: "test1", $ne: "test2" } },
      'test >= "test1" AND (test <> "test2" OR test IS NULL)',
    ],
    [
      { test: "test", test2: { $ne: "test2" } },
      'test = "test" AND (test2 <> "test2" OR test2 IS NULL)',
    ],
  ];

  const shouldFailTests = [
    [{ test: { $gee: "test" } }, "Operator $gee not supported"],
    [{ test: [] }, "Invalid type"],
    [{ "Tags.test": { $gt: true } }, "Invalid tag query"],
    [{ _tags: [] }, "Invalid type"],
    [{ _tags: { $gt: "test" } }, "Invalid tag query"],
    [{ $nor: [] }, "Operator $nor not supported"],
  ] as [Filter<unknown>, string][];

  for (const t of tests) {
    assert.strictEqual(
      convertOldPrecondition(t[0] as Record<string, unknown>).toString(),
      t[1],
    );
  }

  for (const t of shouldFailTests) {
    const func = (): void => {
      convertOldPrecondition(t[0]);
    };
    assert.throws(func, new Error(t[1]));
  }
});

void test("toMongoQuery", async () => {
  const queries: [string, Filter<unknown> | false][] = [
    ["true", {}],
    ["Tags.tag1 = true", { _tags: { $eq: "tag1" } }],
    ["Tags.tag1 <> false", { _tags: { $eq: "tag1" } }],
    ["Tags.tag1 IS NULL", { _tags: { $ne: "tag1" } }],
    ["Tags.tag1 = 123", false],
    ["Tags.tag1 > 4", { _tags: { $eq: "tag1" } }],
    ["Tags.tag1 LIKE 't%'", false],
    ["CAST(Tags.tag1 AS NUMBER) = 1", { _tags: { $eq: "tag1" } }],
    ["Param1 = 'value1'", { "Param1._value": { $eq: "value1" } }],
    [
      "Param1 <> 'value1'",
      {
        "Param1._value": { $ne: "value1" },
        $and: [{ "Param1._value": { $ne: null } }],
      },
    ],
    [
      "Param1 <> 1657844103524",
      {
        "Param1._value": { $ne: 1657844103524 },
        $and: [
          {
            "Param1._value": { $ne: { $date: "2022-07-15T00:15:03.524Z" } },
          },
          { "Param1._value": { $ne: null } },
        ],
      },
    ],
    [
      "Param1 = 1657844103524",
      {
        $or: [
          { "Param1._value": { $eq: 1657844103524 } },
          { "Param1._value": { $eq: { $date: "2022-07-15T00:15:03.524Z" } } },
        ],
      },
    ],
    [
      "Param1 > 'value'",
      {
        $or: [
          { "Param1._value": { $gt: "value" } },
          { "Param1._value": { $type: "bool" } },
        ],
      },
    ],
    ["Param1 = TRUE", { "Param1._value": { $eq: true } }],
    ["(Param1 = TRUE) <> FALSE", { "Param1._value": { $eq: true } }],
    ["Param1 > FALSE", { "Param1._value": { $eq: true } }],
    [
      "AS_BOOLEAN(Param1) = AS_BOOLEAN(Param2)",
      {
        $or: [
          { "Param1._value": { $eq: true }, "Param2._value": { $eq: true } },
          { "Param1._value": { $eq: false }, "Param2._value": { $eq: false } },
        ],
      },
    ],
    [
      "AS_BOOLEAN(Param1) > AS_BOOLEAN(Param2)",
      { "Param1._value": { $eq: true }, "Param2._value": { $eq: false } },
    ],
    ["Param1 >= FALSE", { "Param1._value": { $type: "bool" } }],
    [
      "Param1 < TRUE",
      {
        $or: [
          { "Param1._value": { $eq: false } },
          { "Param1._value": { $type: "string" } },
          { "Param1._value": { $gte: EARLIEST_DATE } },
          { "Param1._value": { $type: "number" } },
        ],
      },
    ],
    ["Param1 IS NOT NULL", { "Param1._value": { $ne: null } }],
    [
      "Param1 LIKE 'value'",
      {
        "Param1._value": {
          $regularExpression: { options: "s", pattern: "^value\\z" },
        },
      },
    ],
    [
      "CASEFOLD(Param1) LIKE 'value'",
      {
        "Param1._value": {
          $regularExpression: { options: "is", pattern: "^value\\z" },
        },
      },
    ],
    [
      "CASEFOLD(Param1) = 'a.b'",
      {
        "Param1._value": {
          $regularExpression: { options: "is", pattern: "^a\\.b\\z" },
        },
      },
    ],
    ["CASEFOLD(Param1) LIKE 'Value'", false],
    ["CASEFOLD(Param1) = '😀' AND CASEFOLD(Param1) LIKE '__'", false],
    [
      "Param1 LIKE '%😀b%'",
      {
        "Param1._value": {
          $regularExpression: {
            options: "s",
            pattern: "^(?:[^😀]*+😀(?!b))*+[^😀]*+😀b",
          },
        },
      },
    ],
    [
      "(Param1 LIKE 'value') IS NULL",
      { "Param1._value": { $not: { $type: "string" } } },
    ],
    [
      "(Param1 || Param2) IS NULL",
      {
        $or: [
          { "Param1._value": { $not: { $type: "string" } } },
          { "Param2._value": { $not: { $type: "string" } } },
        ],
      },
    ],
    [
      "Param1 LIKE 'ſ%' AND CASEFOLD(Param1) LIKE 's%'",
      {
        "Param1._value": {
          $regularExpression: { options: "is", pattern: "^s" },
        },
        $and: [
          {
            "Param1._value": {
              $regularExpression: { options: "s", pattern: "^ſ" },
            },
          },
        ],
      },
    ],
    [
      "Param1 LIKE 'f%' AND Param1 <> 'x'",
      {
        "Param1._value": {
          $regularExpression: { options: "s", pattern: "^f" },
        },
      },
    ],
    ["Param1 LIKE 'f%' AND Param1 = 'fx'", { "Param1._value": { $eq: "fx" } }],
    [
      "Param1 LIKE 'f%' AND Param1 >= 'f' AND Param1 < 'g'",
      {
        "Param1._value": {
          $regularExpression: { options: "s", pattern: "^f" },
        },
      },
    ],
    ["Param1 LIKE 'f%' AND Param1 > 'g'", false],
    [
      "Param1 <> 'value2' OR NOT (Param2 = 'value1' OR Param1 < 'value2')",
      {
        $or: [
          {
            "Param2._value": { $ne: "value1" },
            $and: [{ "Param2._value": { $ne: null } }],
            "Param1._value": { $eq: "value2" },
          },
          {
            "Param1._value": { $ne: "value2" },
            $and: [{ "Param1._value": { $ne: null } }],
          },
        ],
      },
    ],
    [
      "Param1 <> 'value2' OR Param1 IS NULL",
      { "Param1._value": { $ne: "value2" } },
    ],
    [
      "CAST(Events.Inform AS NUMBER) > 1657844103524",
      { _lastInform: { $gt: { $date: "2022-07-15T00:15:03.524Z" } } },
    ],
    [
      "Events.Inform + 300000 > 1657844403524",
      { _lastInform: { $gt: { $date: "2022-07-15T00:15:03.524Z" } } },
    ],
    [
      "Param1 + 1 > 5",
      {
        $or: [
          { "Param1._value": { $gt: 4 } },
          { "Param1._value": { $gt: { $date: "1970-01-01T00:00:00.004Z" } } },
        ],
      },
    ],
    ["Param1 > '😀' AND Param1 < '\uFFFD'", false],
    ["Param1 = 1 / 3", false],
    ["Param1 <> 1 / 3", { "Param1._value": { $ne: null } }],
    [
      "Param1 < 1 / 3",
      {
        $or: [
          { "Param1._value": { $lte: 0.3333333333333333 } },
          { "Param1._value": { $lte: { $date: "1970-01-01T00:00:00Z" } } },
        ],
      },
    ],
    ["Tags.tag1 = 1 + 1e-20", false],
    [
      "Events.Inform >= 1657844103524.5",
      { _lastInform: { $gt: { $date: "2022-07-15T00:15:03.524Z" } } },
    ],
    ["Events.Inform = 1657844103524.5", false],
    [
      "Events.Inform < 1e20",
      {
        _lastInform: {
          $lte: { $date: { $numberLong: "8640000000000000" } },
        },
      },
    ],
    [
      "UPPER(Param1) IS NULL OR Param1 = 'value'",
      {
        "Param1._value": { $not: { $gt: "value" } },
        $and: [{ "Param1._value": { $not: { $lt: "value" } } }],
      },
    ],
    ["AS_STRING(Param1)", { "Param1._value": { $gt: "" } }],
    ["Param1 = 'b' AND Param1 <> 'c'", { "Param1._value": { $eq: "b" } }],
    [
      "Param1 = 'b' AND Param1 > 'a' AND Param1 < 'c'",
      { "Param1._value": { $eq: "b" } },
    ],
    ["Param1 LIKE 'a%' AND Param1 = FALSE AND Param1 > 5", false],
    [
      "AS_NUMBER(Param1) > 4",
      {
        $or: [
          { "Param1._value": { $gt: 4 } },
          { "Param1._value": { $gt: { $date: "1970-01-01T00:00:00.004Z" } } },
        ],
      },
    ],
    [
      "AS_NUMBER(Param1) <> 4",
      {
        $or: [
          {
            "Param1._value": {
              $gte: EARLIEST_DATE,
              $ne: { $date: "1970-01-01T00:00:00.004Z" },
            },
          },
          { "Param1._value": { $type: "number", $ne: 4 } },
        ],
      },
    ],
    [
      "AS_NUMBER(Param1) IS NULL",
      {
        "Param1._value": { $not: { $type: "number" } },
        $and: [{ "Param1._value": { $not: { $gte: EARLIEST_DATE } } }],
      },
    ],
    [
      "Param1",
      {
        "Param1._value": { $ne: null },
        $and: [
          { "Param1._value": { $ne: false } },
          { "Param1._value": { $ne: 0 } },
          { "Param1._value": { $ne: { $date: "1970-01-01T00:00:00Z" } } },
          { "Param1._value": { $ne: "" } },
        ],
      },
    ],
    [
      "NOT Param1",
      {
        $or: [
          { "Param1._value": { $eq: false } },
          { "Param1._value": { $eq: 0 } },
          { "Param1._value": { $eq: { $date: "1970-01-01T00:00:00Z" } } },
          { "Param1._value": { $eq: "" } },
        ],
      },
    ],
    ["AS_BOOLEAN(Param1)", { "Param1._value": { $eq: true } }],
    ["NOT CASEFOLD(LOWER(Param1))", { "Param1._value": { $eq: "" } }],
    [
      "CAST(Param1 AS BOOLEAN) OR NOT Param1",
      { "Param1._value": { $ne: null } },
    ],
    ["NOT Tags.tag1", false],
    [
      "Events.Inform > 4 AND Events.Inform <> 5",
      {
        _lastInform: {
          $ne: { $date: "1970-01-01T00:00:00.005Z" },
          $gt: { $date: "1970-01-01T00:00:00.004Z" },
        },
      },
    ],
  ];

  for (const [expStr, expect] of queries) {
    const exp = Expression.parse(expStr);
    let query = toMongoQuery(exp, "devices");
    if (query) query = EJSON.serialize(query);
    assert.deepStrictEqual(query, expect);
  }

  const failQueries: [any, string][] = [
    ["Param1 = Param2", "Right-hand operand must be a literal value"],
    ["Param1 LIKE Param2", "Right-hand operand of 'LIKE' must be a string"],
    ["NOW() = 1", "Left-hand operand must be a parameter"],
    ["CAST(Param1 AS NUMBER) > 4", "Invalid query expression"],
    ["CASEFOLD(Param1) > 'a'", "Invalid query expression"],
    [
      "LOWER(Param1) LIKE 'value'",
      "Use CASEFOLD() rather than UPPER() or LOWER() with LIKE",
    ],
  ];

  for (const [expStr, err] of failQueries) {
    const exp = Expression.parse(expStr);
    assert.throws(() => toMongoQuery(exp, "devices"), {
      message: err,
    });
  }
});

// Bookmark pagination depends on the bookmark expressions produced by
// bookmarkToExpression surviving translation to MongoDB queries with the
// right range semantics: device params map to ._value (and special params to
// their raw fields), <+= consolidates to $lte/$gte, IS NULL becomes
// {$eq: null} (matching both null values and missing fields, consistent with
// the client evaluator treating missing as null), and date-bracket params
// translate range bounds to Date values so they compare within MongoDB's
// date type bracket. Counterpart of the client-side ordering parity tests in
// test/reactive-store.ts.
void test("toMongoQuery translates bookmark expressions", () => {
  const cases: [
    Record<string, number>,
    Record<string, string | number | boolean | null>,
    Filter<unknown>,
  ][] = [
    // Composite sort, descending non-unique key + ascending unique key
    [
      { Param1: -1, "DeviceID.ID": 1 },
      { Param1: "abc", "DeviceID.ID": "device-1" },
      {
        $or: [
          { "Param1._value": { $type: "bool" } },
          { "Param1._value": { $eq: "abc" }, _id: { $lte: "device-1" } },
          { "Param1._value": { $gt: "abc" } },
        ],
      },
    ],
    // Boolean bookmark value: every number, date and string sorts before it
    [
      { Param1: 1, "DeviceID.ID": 1 },
      { Param1: false, "DeviceID.ID": "device-1" },
      {
        $or: [
          { "Param1._value": { $eq: false }, _id: { $lte: "device-1" } },
          { "Param1._value": { $type: "string" } },
          { "Param1._value": { $gte: EARLIEST_DATE } },
          { "Param1._value": { $type: "number" } },
          { "Param1._value": { $eq: null } },
        ],
      },
    ],
    // Null bookmark value on the descending key (row had no Param1)
    [
      { Param1: -1, "DeviceID.ID": 1 },
      { Param1: null, "DeviceID.ID": "device-1" },
      {
        $or: [
          { "Param1._value": { $ne: null } },
          { _id: { $lte: "device-1" } },
        ],
      },
    ],
    // Timestamp sort key: flattened to a number on the client, must
    // translate back to a Date bound for MongoDB's date bracket
    [
      { "Events.Inform": 1, "DeviceID.ID": 1 },
      { "Events.Inform": 1657844103524, "DeviceID.ID": "device-1" },
      {
        $or: [
          {
            _lastInform: { $eq: { $date: "2022-07-15T00:15:03.524Z" } },
            _id: { $lte: "device-1" },
          },
          { _lastInform: { $lt: { $date: "2022-07-15T00:15:03.524Z" } } },
          { _lastInform: { $eq: null } },
        ],
      },
    ],
  ];

  for (const [sort, bookmark, expected] of cases) {
    const expr = bookmarkToExpression(bookmark, sort);
    let query = toMongoQuery(expr, "devices");
    assert.notStrictEqual(query, false, `untranslatable: ${expr.toString()}`);
    if (query) query = EJSON.serialize(query);
    assert.deepStrictEqual(query, expected, expr.toString());
  }
});

void test("toSortedQueries queries dates separately in mixed fields", () => {
  const onlyDates = { $gte: EARLIEST_DATE };
  const noDates = { $not: onlyDates };
  const cases: [string, Record<string, number>, [Filter<unknown>, Value][]][] =
    [
      [
        "TRUE",
        { "Param1._value": 1 },
        [
          [{ "Param1._value": noDates }, null],
          [{ "Param1._value": onlyDates }, -8.64e15],
        ],
      ],
      [
        "Param1 > 5",
        { "Param1._value": -1, _id: 1 },
        [
          [
            {
              $or: [
                { "Param1._value": { $gt: 5 } },
                { "Param1._value": { $type: "bool" } },
                { "Param1._value": { $type: "string" } },
              ],
            },
            true,
          ],
          [
            { "Param1._value": { $gt: { $date: "1970-01-01T00:00:00.005Z" } } },
            8.64e15,
          ],
        ],
      ],
      // No dates to query
      [
        "Param1 > 'abc'",
        { "Param1._value": 1 },
        [
          [
            {
              $or: [
                { "Param1._value": { $gt: "abc" } },
                { "Param1._value": { $type: "bool" } },
              ],
            },
            null,
          ],
        ],
      ],
      // The first field can only have dates
      [
        "Param2 = 'abc'",
        { _lastInform: -1, "Param1._value": 1 },
        [
          [{ "Param2._value": { $eq: "abc" }, "Param1._value": noDates }, true],
          [
            { "Param2._value": { $eq: "abc" }, "Param1._value": onlyDates },
            true,
          ],
        ],
      ],
      ["FALSE", { "Param1._value": 1 }, []],
    ];

  for (const [filter, sort, expected] of cases) {
    const queries = toSortedQueries(Expression.parse(filter), sort, "devices");
    assert.deepStrictEqual(
      queries.map((q) => [EJSON.serialize(q.filter), q.start]),
      expected,
      filter,
    );
  }
});

void test("toSortedQueries queries devices with and without a tag separately", () => {
  const tag = "Tags.a0x20b._value";
  const cases: [string, Record<string, number>, SortedQuery[]][] = [
    [
      "TRUE",
      { [tag]: -1, _id: 1 },
      [
        {
          filter: { _tags: { $ne: "a b" } },
          start: null,
          constants: { [tag]: null },
        },
        {
          filter: { _tags: { $eq: "a b" } },
          start: true,
          constants: { [tag]: true },
        },
      ],
    ],
    // Devices with the tag aren't in the filter
    [
      "Tags.a0x20b IS NULL AND Tags.c IS NOT NULL",
      { _id: 1, [tag]: 1 },
      [
        {
          filter: { _tags: { $ne: "a b", $eq: "c" } },
          start: null,
          constants: { [tag]: null },
        },
      ],
    ],
    // Named wrongly for the tag "a.b", so no device has it
    [
      "Tags.a.b IS NULL",
      { "Tags.a.b._value": 1 },
      [
        {
          filter: { "Tags.a.b._value": { $eq: null } },
          start: null,
          constants: {},
        },
      ],
    ],
  ];
  for (const [filter, sort, expected] of cases) {
    assert.deepStrictEqual(
      toSortedQueries(Expression.parse(filter), sort, "devices"),
      expected,
      filter,
    );
  }
});

void test("toSortedQueries limits the number of mixed fields", () => {
  const all = new Expression.Literal(true);
  const sort: Record<string, number> = { _lastInform: 1, _id: 1 };
  for (let i = 1; i <= 4; ++i) sort[`Param${i}._value`] = 1;
  assert.strictEqual(toSortedQueries(all, sort, "devices").length, 16);
  sort["Param5._value"] = 1;
  assert.throws(() => toSortedQueries(all, sort, "devices"), {
    message: "Cannot sort by more than 4 parameters",
  });
});
