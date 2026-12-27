import test from "node:test";
import assert from "node:assert";
import { parseList } from "../lib/common/expression.ts";
import { parseArgument, serializeArgument } from "../lib/presets.ts";

void test("arguments survive being stored", () => {
  const input = `"a'b", 1, TRUE, NULL, DeviceID.SerialNumber, NOW() - 1`;
  const stored = JSON.parse(
    JSON.stringify(parseList(input).map(serializeArgument)),
  );
  assert.deepStrictEqual(stored.slice(0, 4), ["a'b", 1, true, null]);
  assert.deepStrictEqual(
    stored.map(parseArgument).map(String),
    parseList(input).map(String),
  );
});

void test("arguments stored by v1.2 are understood", () => {
  for (const [arg, expected] of [
    ["DeviceID.SerialNumber", '"DeviceID.SerialNumber"'],
    [["PARAM", "DeviceID.SerialNumber"], "DeviceID.SerialNumber"],
    [["FUNC", "NOW"], "NOW()"],
    [["||", "a", ["PARAM", "b"], "c"], '"a" || b || "c"'],
  ] as const)
    assert.strictEqual(parseArgument(arg).toString(), expected);
  for (const arg of [{}, [], ["CASE", 1, 2], ["PARAM"], { expression: "(" }])
    assert.throws(() => parseArgument(arg), JSON.stringify(arg));
});
