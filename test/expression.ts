import test from "node:test";
import assert from "node:assert";
import Expression, { parseList } from "../lib/common/expression.ts";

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

void test("parseList tells constants apart from parameters", () => {
  const parse = (input: string): string[] =>
    parseList(input).map((e) => `${e.constructor.name} ${e.toString()}`);
  assert.deepStrictEqual(parse('TRUE,2, "a,b" ,c.d,F(1,2),"a" || b.c'), [
    "Literal TRUE",
    "Literal 2",
    'Literal "a,b"',
    "Parameter c.d",
    "FunctionCall F(1, 2)",
    'Binary "a" || b.c',
  ]);
  assert.deepStrictEqual(parse(" "), []);
  for (const input of ["1,", ",1", "1 2", '"a'])
    assert.throws(() => parseList(input), input);
});
