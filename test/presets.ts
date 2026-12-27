import test from "node:test";
import assert from "node:assert";
import { parseList } from "../lib/common/expression.ts";
import {
  compilePreset,
  parseArgument,
  serializeArgument,
} from "../lib/presets.ts";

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

void test("presets of v1.0 are converted", () => {
  const preset = {
    _id: "x",
    weight: 0,
    channel: "",
    events: {},
    precondition: '{"_tags":"a"}',
    configurations: [
      { type: "age" as const, name: "A", age: 60 },
      { type: "value" as const, name: "B", value: "1" },
      { type: "add_tag" as const, tag: "c" },
      { type: "add_object" as const, name: "D", object: "o" },
      { type: "delete_object" as const, name: "D", object: "o" },
    ],
  };
  const objects = [
    { _id: "o", _keys: ["k"], k: "1", v: 2 },
    { _id: "other", _keys: [] },
  ];
  const compiled = compilePreset(preset, objects);
  assert.strictEqual(compiled.channel, "default");
  assert.strictEqual(compiled.precondition.toString(), "Tags.a IS NOT NULL");
  assert.deepStrictEqual(
    compiled.provisions.map((p) => p.join(" ")),
    [
      'refresh "A" 60',
      'value "B" "1"',
      'tag "c" TRUE',
      'instances "D.[k:\\"1\\"]" 1',
      'value "D.[k:\\"1\\"].v" 2',
      'instances "D.[k:\\"1\\"]" 0',
    ],
  );
});

void test("presets that can't be used are told apart", () => {
  for (const preset of [
    {},
    { configurations: "x" },
    { configurations: [null] },
    { configurations: [{ type: "nothing" }] },
    { configurations: [{ type: "provision" }] },
    { configurations: [{ type: "provision", name: "x", args: "x" }] },
    { configurations: [{ type: "provision", name: "x", args: [{}] }] },
    { configurations: [], precondition: "(((" },
    { configurations: [], precondition: {} },
    { configurations: [], schedule: 1 },
  ])
    assert.throws(
      () => compilePreset({ _id: "x", ...preset } as any, []),
      JSON.stringify(preset),
    );
});
