import test from "node:test";
import assert from "node:assert";
import Expression from "../lib/common/expression.ts";
import normalize from "../lib/common/expression/normalize.ts";

void test("parse CAST", () => {
  const cases = [
    ["cast(x as number)", "CAST(x AS NUMBER)"],
    ["CAST( x + 1 AS String ) || 'a'", 'CAST(x + 1 AS STRING) || "a"'],
    ["CAST(x LIKE 'a' AS BOOLEAN)", 'CAST(x LIKE "a" AS BOOLEAN)'],
  ];
  for (const [input, output] of cases)
    assert.strictEqual(Expression.parse(input).toString(), output);

  const failCases = [
    ["CAST(x)", "Expected AS"],
    ["CAST(x AS INT)", "Expected BOOLEAN, NUMBER or STRING"],
    ["CAST(x AS 'NUMBER')", "Expected BOOLEAN, NUMBER or STRING"],
    ["CAST(x AS NUMBER + 1)", "Expected ')'"],
  ];
  for (const [input, err] of failCases)
    assert.throws(() => Expression.parse(input), { message: err });
});

void test("parse function calls", () => {
  assert.strictEqual(Expression.parse("F( a , b )").toString(), "F(a, b)");
  for (const input of ["NOW(", "F(a b", "F(a]", "x > F(a"])
    assert.throws(() => Expression.parse(input), { message: "Expected ')'" });
});

void test("evaluate CAST", () => {
  const cases = [
    ["CAST(TRUE AS STRING)", '"true"'],
    ["CAST(FALSE AS NUMBER)", "0"],
    ["CAST('3.5x' AS NUMBER)", "3.5"],
    ["CAST('abc' AS NUMBER)", "NULL"],
    ["'abc' + 1", "NULL"],
    ["CAST('0' AS BOOLEAN)", "TRUE"],
    ["CAST('' AS BOOLEAN)", "FALSE"],
    ["CAST(NULL AS NUMBER)", "NULL"],
    ["CAST(a = 1 AS BOOLEAN)", "a = 1"],
    [
      "CAST(CASE WHEN c THEN a = 1 END AS BOOLEAN)",
      "CASE WHEN c THEN a = 1 END",
    ],
    ["CAST(a AS BOOLEAN)", "CAST(a AS BOOLEAN)"],
    ["TRUE AND a", "CAST(a AS BOOLEAN)"],
    ["NOT NOT a", "CAST(a AS BOOLEAN)"],
    ["TRUE AND a AND b", "a AND b"],
    ["CAST(UPPER(a) AS STRING)", "UPPER(a)"],
  ];
  for (const [input, output] of cases)
    assert.strictEqual(Expression.parse(input).evaluate().toString(), output);
});

void test("evaluate values of different types", () => {
  const cases = [
    ["TRUE = 1", "FALSE"],
    ["TRUE > 'a'", "TRUE"],
    ["'a' > 10", "TRUE"],
    ["10 LIKE '1%'", "NULL"],
    ["TRUE NOT LIKE 't%'", "NULL"],
    ["'1' LIKE 1", "NULL"],
    ["UPPER(TRUE)", "NULL"],
    ["'a' || 1", "NULL"],
    ["TRUE || 'a'", "NULL"],
    ["'10' + 1", "NULL"],
    ["TRUE + 1", "NULL"],
    ["ROUND('3.5')", "NULL"],
    ["CAST('10' AS NUMBER) + 1", "11"],
    ["UPPER(a + 1)", "NULL"],
    ["(a + 1) || 'b'", "NULL"],
    ["(a = 1) LIKE 't%'", "NULL"],
    ["UPPER(a) + 1", "NULL"],
    ["ROUND(UPPER(a))", "NULL"],
  ];
  for (const [input, output] of cases)
    assert.strictEqual(Expression.parse(input).evaluate().toString(), output);
});

void test("evaluate AS_NUMBER, AS_STRING and AS_BOOLEAN", () => {
  const cases = [
    ["AS_NUMBER(1 / 3) * 3", "1"],
    ["AS_NUMBER('1')", "NULL"],
    ["AS_STRING('1')", '"1"'],
    ["AS_BOOLEAN(0)", "NULL"],
    ["AS_STRING(UPPER(a))", "UPPER(a)"],
    ["AS_NUMBER(a || 'b')", "NULL"],
    ["AS_BOOLEAN(a)", "AS_BOOLEAN(a)"],
  ];
  for (const [input, output] of cases)
    assert.strictEqual(Expression.parse(input).evaluate().toString(), output);
});

void test("evaluate CASEFOLD", () => {
  const cases = [
    ["CASEFOLD('ΟΔΟΣ')", '"οδοσ"'],
    ["CASEFOLD('ſKẞ')", '"skß"'],
    ["CASEFOLD('ßİﬁ')", '"ßİﬁ"'],
    ["CASEFOLD('ꭰ')", '"Ꭰ"'],
    ["CASEFOLD(1)", "NULL"],
    ["AS_STRING(CASEFOLD(a))", "CASEFOLD(a)"],
  ];
  for (const [input, output] of cases)
    assert.strictEqual(Expression.parse(input).evaluate().toString(), output);
});

void test("evaluate strings by code point", () => {
  const cases = [
    ["'\uFFFD' < '😀'", "TRUE"],
    ["'\uFFFF' < '\u{10000}'", "TRUE"],
    ["'😀' LIKE '_'", "TRUE"],
    ["'😀' LIKE '__'", "FALSE"],
    ["'_' LIKE '😀_' ESCAPE '😀'", "TRUE"],
  ];
  for (const [input, output] of cases)
    assert.strictEqual(Expression.parse(input).evaluate().toString(), output);
});

void test("evaluate IS TRUE and IS FALSE", () => {
  const cases = [
    ["NULL IS TRUE", "FALSE"],
    ["NULL IS NOT TRUE", "TRUE"],
    ["NULL IS FALSE", "FALSE"],
    ["NULL IS NOT FALSE", "TRUE"],
    ["'' IS FALSE", "TRUE"],
    ["'0' IS TRUE", "TRUE"],
    ["CAST(a AS BOOLEAN) IS FALSE", "a IS FALSE"],
    ["a = 1 is not true", "(a = 1) IS NOT TRUE"],
    ["(a IS NULL) IS NOT FALSE", "a IS NULL"],
    ["(a IS NULL OR b IS TRUE) IS NOT TRUE", "NOT (a IS NULL OR b IS TRUE)"],
    ["(a IS NULL) IS NULL", "FALSE"],
    ["COALESCE(a = 1, b IS NULL) IS TRUE", "COALESCE(a = 1, b IS NULL)"],
    ["COALESCE(a, 0) IS NOT TRUE", "NOT COALESCE(a, 0)"],
    ["CASE WHEN a THEN 1 ELSE 'b' END IS NULL", "FALSE"],
    ["(NOW() > 1) IS NOT FALSE", "NOW() > 1"],
    ["CAST(COALESCE(a, 1) AS STRING) IS NULL", "FALSE"],
  ];
  for (const [input, output] of cases)
    assert.strictEqual(Expression.parse(input).evaluate().toString(), output);
});

void test("evaluate arithmetic exactly", () => {
  const cases = [
    ["0.1 + 0.2", "0.3"],
    ["1 / 49 * 49", "1"],
    ["9007199254740992 + 1 - 9007199254740992", "1"],
    ["1 / 3 > 0.3333333333333333", "TRUE"],
    ["CAST(1 / 3 AS STRING)", '"0.3333333333333333"'],
  ];
  for (const [input, output] of cases)
    assert.strictEqual(Expression.parse(input).evaluate().toString(), output);
});

void test("evaluate ROUND", () => {
  const cases = [
    ["ROUND(3.14159, 2)", "3.14"],
    ["ROUND(3.14159, y)", "ROUND(3.14159, y)"],
  ];
  for (const [input, output] of cases)
    assert.strictEqual(Expression.parse(input).evaluate().toString(), output);
});

void test("evaluate numbers out of range", () => {
  const cases = [
    ["1e308 * 10", "1.7976931348623157e+308"],
    ["1e308 * 10 > 1.7976931348623157e308", "TRUE"],
    ["CAST('Infinity' AS NUMBER)", "NULL"],
    ["ROUND(1e300, 10)", "1e+300"],
    ["ROUND(1, -400)", "0"],
    ["1e400", "1.7976931348623157e+308"],
  ];
  for (const [input, output] of cases)
    assert.strictEqual(Expression.parse(input).evaluate().toString(), output);
});

void test("normalize arithmetic in comparisons", () => {
  const cases = [
    ["x + 1 = 5", "AS_NUMBER(x) = 4"],
    ["AS_NUMBER(x) + 1 = 5", "AS_NUMBER(x) = 4"],
    ["x * 1", "AS_NUMBER(x)"],
    ["CAST(x AS NUMBER) + 1 = 5", "CAST(x AS NUMBER) = 4"],
    ["CAST(x + 1 AS NUMBER) > 5", "AS_NUMBER(x) > 4"],
    ["AS_STRING(x + 1) = '2'", "NULL"],
    ["x + 1 > y", "x + 1 > y"],
    ["5 < x", "x > 5"],
    ["x * -0.5 > 1", "AS_NUMBER(x) < -2"],
    ["1 < x * -0.5", "AS_NUMBER(x) < -2"],
    ["x / 0 = 1", "NULL"],
    ["1 / x > 2", "1 / x > 2"],
    ["x / (y + 1) = 2", "1 / (y + 1) * x = 2"],
    ["x * 1e300 * 1e300", "x * 1.7976931348623157e+308"],
    ["x * 0.1 + x * 0.2 > 0.3", "AS_NUMBER(x) > 1"],
    ["x + 1 AND (z AND y)", "x + 1 AND z AND y"],
    ["x + 1 = TRUE", "x + 1 = TRUE"],
    // Left as written, as cancelling loses where they're NULL
    ["x * 0 = 0", "x * 0 = 0"],
    ["y + x - x > 1", "x + y - x > 1"],
    ["x * x / x", "x * x / x"],
    // Different fractions that print the same aren't merged
    [
      "1 / (x + 0.3333333333333333) + 1 / (x + 1 / 3) = 6",
      "1 / (x + 0.3333333333333333) + 1 / (x + 0.3333333333333333) = 6",
    ],
  ];
  for (const [input, output] of cases)
    assert.strictEqual(normalize(Expression.parse(input)).toString(), output);
});

void test("normalize CASE", () => {
  const cases = [
    ["COALESCE(NOW(), z)", "NOW()"],
    [
      "CASE WHEN a THEN CASE WHEN b THEN 1 WHEN c THEN 2 ELSE 3 END ELSE 4 END",
      "CASE WHEN a AND b THEN 1 WHEN a AND c THEN 2 WHEN a THEN 3 ELSE 4 END",
    ],
    [
      "COALESCE(CASE WHEN a THEN 1 ELSE 2 END, z)",
      "CASE WHEN a THEN 1 ELSE 2 END",
    ],
    ["COALESCE(a, TRUE)", "CASE WHEN a IS NOT NULL THEN a ELSE TRUE END"],
    [
      "CASE WHEN a THEN CASE WHEN (CASE WHEN b THEN c ELSE d END) THEN 1 END END",
      "CASE WHEN CASE WHEN b THEN a AND c ELSE a AND d END THEN 1 END",
    ],
    [
      "CASE WHEN a THEN UPPER(b) ELSE 1 END + 1",
      "CASE WHEN a THEN NULL ELSE 2 END",
    ],
    [
      "(CASE WHEN a THEN b ELSE c END) AND (x AND y)",
      "CASE WHEN a THEN b AND x AND y ELSE c AND x AND y END",
    ],
    [
      "(CASE WHEN a THEN 1 END) + (CASE WHEN (CASE WHEN b THEN c END) THEN 2 END)",
      "CASE WHEN CASE WHEN b THEN a AND c ELSE a AND NULL END THEN 3 END",
    ],
    [
      "CASE WHEN a THEN CASE WHEN b THEN 1 ELSE x + 1 END ELSE x + 1 END",
      "CASE WHEN a AND b THEN 1 ELSE x + 1 END",
    ],
    ["CASE WHEN a THEN 1 + 1 ELSE 2 END", "2"],
  ];
  for (const [input, output] of cases)
    assert.strictEqual(normalize(Expression.parse(input)).toString(), output);
});
