import test from "node:test";
import assert from "node:assert";
import {
  covers,
  minimize,
  minimizeWithin,
  unionDiff,
  subtract,
  areEquivalent,
} from "../lib/common/expression/synth.ts";
import Expression, { Value } from "../lib/common/expression.ts";

function isFalse(expr: Expression): boolean {
  return expr instanceof Expression.Literal && expr.value === false;
}

const STRING_VALUES = [null, "", "a", "ab", "ab10", "ab-10"];
const DECIMAL_VALUES = [null, 0, -10, 10, false, true];

const ROWS: Record<string, Value>[] = getPermutations(
  STRING_VALUES,
  DECIMAL_VALUES,
).map(([string, decimal]) => ({ string, decimal }));

// Checked with our own evaluator, as SQLite has no booleans
function query(filter: string): Set<number> {
  const exp = Expression.parse(filter);
  const res = new Set<number>();
  for (const [id, row] of ROWS.entries()) {
    const v = exp.evaluate((e) =>
      e instanceof Expression.Parameter
        ? new Expression.Literal(row[e.path.toString()])
        : e,
    );
    assert.ok(v instanceof Expression.Literal, filter);
    if (v.value) res.add(id);
  }
  return res;
}

function setsEqual(set1: Set<number>, set2: Set<number>): boolean {
  if (set1.size !== set2.size) return false;
  for (const s of set1) if (!set2.has(s)) return false;
  return true;
}

function getPermutations(...arrs: any[][]): any[][] {
  const count = arrs.reduce((total, arr) => total * arr.length, 1);
  const res = [];
  for (let i = 0; i < count; ++i) {
    let j = i;
    const row = [];
    for (const arr of arrs) {
      const v = arr[j % arr.length];
      j = Math.trunc(j / arr.length);
      row.push(v);
    }
    res.push(row);
  }
  return res;
}

void test("minimize", () => {
  const cases: string[] = [];

  cases.push("null");
  cases.push("false");
  cases.push("true");
  cases.push("string");
  cases.push("(string + decimal) IS NULL");
  cases.push("(string + decimal) = NULL");
  cases.push("COALESCE(string, decimal) = 0");
  cases.push("decimal >= string");
  cases.push("1 / decimal > 1 OR NOT 1 / decimal > 1");
  cases.push("string % decimal > 1 OR NOT string % decimal > 1");
  cases.push("decimal = FALSE AND decimal <> 0");
  cases.push("(decimal = 1 AND decimal = 2) = FALSE");
  cases.push("CAST(decimal = 1 OR string = '' AS NUMBER) AND decimal IS NULL");
  cases.push("(decimal > 0) IS TRUE");
  cases.push("(decimal = 10) IS NOT TRUE");
  cases.push("(string = 'a' OR decimal > 0) IS FALSE");
  cases.push("(string LIKE 'ab%') IS NOT FALSE");
  cases.push("decimal > 'u' AND decimal LIKE 't%'");
  cases.push("decimal > 'u' AND UPPER(decimal) LIKE 'T%'");
  cases.push("decimal < '1' AND UPPER(decimal) LIKE '1%'");
  cases.push("(decimal LIKE '1%') IS NULL");
  cases.push("string > 'B' AND UPPER(string) LIKE 'A%'");
  cases.push("(string || 'ſ') LIKE 'ſ%' AND UPPER(string || 'ſ') LIKE 'S%'");
  cases.push(
    "('\uFFFD' || string) < '😀' AND ('\uFFFD' || string) LIKE '\uFFFD%'",
  );
  cases.push("('👍🏿' || string) > '👍🏿' AND ('👍🏿' || string) LIKE '👍🏿%'");
  cases.push("AS_NUMBER(decimal) <> 0 OR AS_STRING(string) > 'a'");
  cases.push("AS_BOOLEAN(decimal) = FALSE OR AS_NUMBER(decimal) IS NULL");

  for (const [s1, s2, s3, op1, op2] of getPermutations(
    STRING_VALUES.filter((s) => s),
    STRING_VALUES.filter((s) => s),
    STRING_VALUES.filter((s) => s),
    [">", "=", "<"],
    ["<>", ">="],
  )) {
    cases.push(
      `string ${op1} "${s1}" OR string ='${s2}' OR NOT string ${op2} '${s3}'`,
    );
  }

  for (const [s1, s2] of getPermutations(
    STRING_VALUES.filter((s) => s),
    STRING_VALUES.filter((s) => s),
  ))
    cases.push(`string > "${s1}" AND string < '${s2}'`);

  for (const c of cases) {
    const res1 = query(c);
    const min = minimize(
      new Expression.Unary("IS TRUE", Expression.parse(c)),
    ).toString();
    const res2 = query(min);
    assert.strictEqual(setsEqual(res1, res2), true);
  }

  const valueCases = [
    ["CASE WHEN decimal = 1 AND decimal = 2 THEN string END", "NULL"],
    [
      "CASE WHEN decimal = 1 AND decimal = 2 THEN string ELSE decimal END",
      "decimal",
    ],
    ["string IS NULL AND UPPER(string) IS NOT NULL", "FALSE"],
    ["(decimal IS NULL AND decimal IS NOT NULL) = FALSE", "TRUE"],
    ["(decimal > 0) = FALSE", "decimal <= 0"],
    ["(decimal > 0) < 5", "decimal IS NULL AND NULL"],
    ["(decimal < string) = FALSE", "decimal >= string"],
    [
      "decimal < string OR decimal >= string OR decimal IS NULL OR string IS NULL",
      "TRUE",
    ],
    [
      "(decimal > 0) = (string > 'a') OR decimal > 0 AND string > 'a'",
      'decimal > 0 = (string > "a")',
    ],
    [
      "((decimal > 0) = (string > 'a') AND decimal > 0 AND string <= 'a') IS TRUE",
      "FALSE",
    ],
    ["((decimal > 0) > (string > 'a') AND string > 'a') IS TRUE", "FALSE"],
    ["AS_BOOLEAN(decimal) = TRUE AND decimal = TRUE", "decimal = TRUE"],
    ["NOT AS_BOOLEAN(decimal) AND decimal = FALSE", "decimal = FALSE"],
    ["NOT AS_STRING(string) AND string = ''", 'string = ""'],
    ["(AS_NUMBER(decimal) AND decimal = 0) IS TRUE", "FALSE"],
    [
      "(AS_BOOLEAN(decimal) AND decimal) IS TRUE",
      "AS_BOOLEAN(decimal) IS TRUE",
    ],
    ["(decimal LIKE '1%') IS NULL OR decimal IS NOT NULL", "TRUE"],
    [
      "(UPPER(string) LIKE 'A%') IS NULL OR string IS NULL",
      '(UPPER(string) LIKE "A%") IS NULL',
    ],
    ["AS_NUMBER(decimal) > 4 AND decimal < 3", "decimal IS NULL AND NULL"],
    ["AS_NUMBER(decimal) > 4 OR decimal > 4", "decimal > 4"],
    ["decimal < 3 AND AS_NUMBER(decimal) IS NOT NULL", "(decimal < 3) IS TRUE"],
    [
      "AS_NUMBER(string) IS NOT NULL AND AS_STRING(string) IS NOT NULL",
      "FALSE",
    ],
    ["(string LIKE 'a%') IS NOT NULL AND string = 5", "FALSE"],
    [
      "CASEFOLD(string) LIKE 'a%' OR string = 'Ac'",
      'CASEFOLD(string) LIKE "a%"',
    ],
    [
      "(string LIKE 'a%' AND string >= 'a' AND string < 'b') IS TRUE",
      '(string LIKE "a%") IS TRUE',
    ],
    ["(string LIKE 'a_' AND string > 'b') IS TRUE", "FALSE"],
    ["CASEFOLD(string) IS NULL AND string = 'a'", "string IS NULL AND NULL"],
    ["(decimal * 2) IS NULL AND decimal = 5", "decimal IS NULL AND NULL"],
    ["decimal = 1 AND decimal = 2", "decimal IS NULL AND NULL"],
    ["decimal IS NOT NULL AND decimal = 1", "(decimal = 1) IS TRUE"],
    ["EXT('a') IS NULL", 'EXT("a") IS NULL'],
    ["(NOW() > 5) IS TRUE", "NOW() > 5"],
    ["(decimal > 1 OR decimal IS NULL) IS NULL", "FALSE"],
    [
      "CASE WHEN string THEN COALESCE(decimal IS NULL, 1) ELSE 2 END",
      "CASE WHEN string THEN decimal IS NULL ELSE 2 END",
    ],
    ["(AS_NUMBER(decimal) > 4 AND decimal < 3) IS TRUE", "FALSE"],
    [
      "CASE WHEN (decimal > 1) IS TRUE THEN string END",
      "CASE WHEN decimal > 1 THEN string END",
    ],
    [
      "(CASE WHEN decimal > 1 THEN string = 'a' ELSE decimal < 0 END) IS TRUE",
      '(string = "a" AND decimal > 1 OR decimal < 0) IS TRUE',
    ],
    [
      "CASE WHEN (decimal > 1) IS TRUE THEN string = 'a' ELSE FALSE END",
      'string = "a" AND (decimal > 1) IS TRUE',
    ],
    ["string IS FALSE", "string IS FALSE"],
  ];
  for (const [input, output] of valueCases)
    assert.strictEqual(minimize(Expression.parse(input)).toString(), output);
});

void test("minimizeWithin", () => {
  const cases = [
    ["(id = 'a' OR id = 'b') AND n <= 5", "id = 'a' OR id = 'b'", "n <= 5"],
    ["(id = 'a' OR id = 'b') AND n <= 5", "id = 'a' AND n > 2", "n <= 5"],
    ["n > 5 AND n < 20", "n > 10", "n < 20"],
    ["n AND n < 3", "n", "n < 3"],
  ];
  for (const [input, within, output] of cases) {
    const min = minimizeWithin(
      Expression.parse(input),
      Expression.parse(within),
    );
    assert.strictEqual(min.toString(), output);
  }
});

void test("unionDiff", () => {
  const cases = [
    "true",
    "decimal > 0",
    "decimal > 10",
    "UPPER(string || CAST(decimal AS STRING)) LIKE 'AB10'",
    "COALESCE(string, decimal) = 0",
  ];

  for (const [c1, c2] of getPermutations(cases, cases)) {
    const res1 = query(c1);
    const res2 = query(c2);
    const [union, diff] = unionDiff(Expression.parse(c1), Expression.parse(c2));
    const res3 = query(union.toString());
    const res4 = query(diff.toString());

    const unionSet = new Set([...res1, ...res2]);
    const diffSet = new Set(Array.from(res2).filter((r) => !res1.has(r)));

    assert.strictEqual(setsEqual(res3, unionSet), true);
    assert.strictEqual(setsEqual(res4, diffSet), true);
  }
});

void test("covers", () => {
  assert.strictEqual(
    covers(Expression.parse("false"), Expression.parse("false")),
    true,
  );
  assert.strictEqual(
    covers(
      Expression.parse("false"),
      Expression.parse("decimal > 5 AND decimal < 3"),
    ),
    true,
  );
  assert.strictEqual(
    covers(Expression.parse("true"), Expression.parse("decimal > 0")),
    true,
  );
  assert.strictEqual(
    covers(Expression.parse("true"), Expression.parse("false")),
    true,
  );
  assert.strictEqual(
    covers(Expression.parse("false"), Expression.parse("decimal > 0")),
    false,
  );
  assert.strictEqual(
    covers(Expression.parse("decimal >= 0"), Expression.parse("decimal > 0")),
    true,
  );
  assert.strictEqual(
    covers(Expression.parse("decimal > 0"), Expression.parse("decimal >= 0")),
    false,
  );

  const cases = [
    ["decimal >= 0", "decimal > 0"],
    ["decimal > 0", "decimal > 5"],
    ["string IS NOT NULL", "string = 'a'"],
    ["true", "decimal > 0"],
  ];

  for (const [c1, c2] of cases) {
    const res1 = query(c1);
    const res2 = query(c2);
    const coversResult = covers(Expression.parse(c1), Expression.parse(c2));
    const actuallyCovers = Array.from(res2).every((r) => res1.has(r));

    assert.strictEqual(
      coversResult,
      actuallyCovers,
      `covers(${c1}, ${c2}) should match actual coverage`,
    );
  }
});

void test("LIKE-Compare DC set relationships", () => {
  const likeExpr = Expression.parse("string LIKE 'a%'");

  const eqExpr = Expression.parse("string = 'a'");
  const conjExpr: Expression = new Expression.Binary("AND", eqExpr, likeExpr);
  assert.strictEqual(
    isFalse(minimize(new Expression.Unary("IS TRUE", conjExpr))),
    false,
    "(string = 'a') AND (string LIKE 'a%') should NOT minimize to false",
  );

  const nonMatchingExpr = Expression.parse("string = 'b'");
  const conjNonMatch: Expression = new Expression.Binary(
    "AND",
    nonMatchingExpr,
    likeExpr,
  );
  assert.strictEqual(
    isFalse(minimize(new Expression.Unary("IS TRUE", conjNonMatch))),
    true,
    "(string = 'b') AND (string LIKE 'a%') should minimize to false",
  );
});

void test("LIKE-Compare DC set with range operators", () => {
  const likeExpr = Expression.parse("string LIKE 'abc%'");

  const ltExpr = Expression.parse("string < 'abc'");
  const ltConj: Expression = new Expression.Binary("AND", ltExpr, likeExpr);
  assert.strictEqual(
    isFalse(minimize(new Expression.Unary("IS TRUE", ltConj))),
    true,
    "(string < 'abc') AND (string LIKE 'abc%') should be false",
  );

  const ltExpr2 = Expression.parse("string < 'abd'");
  const ltConj2: Expression = new Expression.Binary("AND", ltExpr2, likeExpr);
  assert.strictEqual(
    isFalse(minimize(new Expression.Unary("IS TRUE", ltConj2))),
    false,
    "(string < 'abd') AND (string LIKE 'abc%') should NOT be false",
  );

  const gtExpr = Expression.parse("string > 'abd'");
  const gtConj: Expression = new Expression.Binary("AND", gtExpr, likeExpr);
  assert.strictEqual(
    isFalse(minimize(new Expression.Unary("IS TRUE", gtConj))),
    true,
    "(string > 'abd') AND (string LIKE 'abc%') should be false",
  );

  const gtExpr2 = Expression.parse("string > 'abc'");
  const gtConj2: Expression = new Expression.Binary("AND", gtExpr2, likeExpr);
  assert.strictEqual(
    isFalse(minimize(new Expression.Unary("IS TRUE", gtConj2))),
    false,
    "(string > 'abc') AND (string LIKE 'abc%') should NOT be false",
  );
});

void test("subtract returns same result as unionDiff diff", () => {
  const cases = [
    "true",
    "decimal > 0",
    "decimal > 10",
    "UPPER(string || CAST(decimal AS STRING)) LIKE 'AB10'",
    "COALESCE(string, decimal) = 0",
  ];

  for (const [c1, c2] of getPermutations(cases, cases)) {
    const res1 = query(c1);
    const res2 = query(c2);
    const diffExpr = subtract(Expression.parse(c1), Expression.parse(c2));
    const resDiff = query(diffExpr.toString());

    const expectedDiff = new Set(Array.from(res2).filter((r) => !res1.has(r)));
    assert.strictEqual(
      setsEqual(resDiff, expectedDiff),
      true,
      `subtract(${c1}, ${c2}) should equal expr2 - expr1`,
    );
  }
});

void test("areEquivalent", () => {
  // Equivalent expressions
  assert.strictEqual(
    areEquivalent(Expression.parse("true"), Expression.parse("true")),
    true,
  );
  assert.strictEqual(
    areEquivalent(Expression.parse("false"), Expression.parse("false")),
    true,
  );
  assert.strictEqual(
    areEquivalent(
      Expression.parse("decimal > 0"),
      Expression.parse("decimal > 0"),
    ),
    true,
  );

  // Logically equivalent but syntactically different
  assert.strictEqual(
    areEquivalent(
      Expression.parse("NOT decimal <= 0"),
      Expression.parse("decimal > 0"),
    ),
    true,
  );
  assert.strictEqual(
    areEquivalent(
      Expression.parse("decimal > 0 OR decimal = 0"),
      Expression.parse("decimal >= 0"),
    ),
    true,
  );

  // Non-equivalent expressions
  assert.strictEqual(
    areEquivalent(
      Expression.parse("decimal > 0"),
      Expression.parse("decimal >= 0"),
    ),
    false,
  );
  assert.strictEqual(
    areEquivalent(Expression.parse("true"), Expression.parse("false")),
    false,
  );
  assert.strictEqual(
    areEquivalent(
      Expression.parse("decimal * 3 >= 1"),
      Expression.parse("AS_NUMBER(decimal) >= 0.3333333333333333"),
    ),
    false,
  );

  // Nullable expression tests - these test sanitization
  // decimal > 0 implies decimal IS NOT NULL
  assert.strictEqual(
    areEquivalent(
      Expression.parse("decimal > 0"),
      Expression.parse("decimal > 0 AND decimal IS NOT NULL"),
    ),
    true,
    "decimal > 0 should be equivalent to (decimal > 0 AND decimal IS NOT NULL)",
  );

  // Non-equivalent nullable expressions
  assert.strictEqual(
    areEquivalent(
      Expression.parse("decimal > 0"),
      Expression.parse("decimal > 0 OR decimal IS NULL"),
    ),
    false,
    "decimal > 0 should NOT be equivalent to (decimal > 0 OR decimal IS NULL)",
  );

  // Complex nullable expression - De Morgan with nullable
  assert.strictEqual(
    areEquivalent(
      Expression.parse("NOT (decimal > 0 OR decimal IS NULL)"),
      Expression.parse("decimal <= 0 AND decimal IS NOT NULL"),
    ),
    true,
    "De Morgan with nullable should work",
  );
});
