import test from "node:test";
import assert from "node:assert";
import { sanitizeTask } from "../lib/api-functions.ts";

void test("sanitizeTask rejects invalid tasks", () => {
  assert.throws(
    () => sanitizeTask({ name: "getParameterValues" }),
    /Missing 'parameterNames' property/,
  );
  assert.throws(
    () => sanitizeTask({ name: "setParameterValues" }),
    /Missing 'parameterValues' property/,
  );
  assert.throws(
    () => sanitizeTask({ name: "noSuchTask" }),
    /Invalid task name/,
  );
});

void test("sanitizeTask accepts valid tasks", () => {
  assert.doesNotThrow(() =>
    sanitizeTask({
      name: "getParameterValues",
      parameterNames: ["Device.DeviceInfo.UpTime"],
    }),
  );
});
