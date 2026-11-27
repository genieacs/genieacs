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

void test("evaluate CAST", () => {
  const cases = [
    ["CAST(TRUE AS STRING)", '"1"'],
    ["CAST(FALSE AS NUMBER)", "0"],
    ["CAST('3.5x' AS NUMBER)", "3.5"],
    ["CAST('abc' AS NUMBER)", "0"],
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
  ];
  for (const [input, output] of cases)
    assert.strictEqual(Expression.parse(input).evaluate().toString(), output);
});

void test("normalize arithmetic in comparisons", () => {
  const cases = [
    ["x + 1 = 5", "CAST(x AS NUMBER) = 4"],
    ["x * 1", "CAST(x AS NUMBER)"],
    ["x + 1 > y", "x + 1 > y"],
    ["5 < x", "x > 5"],
    ["x * -0.5 > 1", "CAST(x AS NUMBER) < -2"],
    ["1 < x * -0.5", "CAST(x AS NUMBER) < -2"],
    ["x / 0 = 1", "NULL"],
    ["1 / x > 2", "1 / x > 2"],
    ["x / (y + 1) = 2", "1 / (y + 1) * x = 2"],
  ];
  for (const [input, output] of cases)
    assert.strictEqual(normalize(Expression.parse(input)).toString(), output);
});
