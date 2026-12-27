import test from "node:test";
import assert from "node:assert";
import Expression from "../lib/common/expression.ts";

void test("string literals may be followed by an operator", () => {
  for (const [input, expected] of [
    ['"a" || b.c', '"a" || b.c'],
    ["'a' || b.c", '"a" || b.c'],
    ['F("a" || b.c, 1)', 'F("a" || b.c, 1)'],
  ]) {
    const str = Expression.parse(input).toString();
    assert.strictEqual(str, expected);
    assert.strictEqual(Expression.parse(str).toString(), expected);
  }
  assert.throws(() => Expression.parse('"a" b'));
});
