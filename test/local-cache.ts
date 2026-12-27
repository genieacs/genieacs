import test from "node:test";
import assert from "node:assert";
import { LocalCache } from "../lib/local-cache.ts";

void test("LocalCache doesn't hang after a failure", async () => {
  // There's no database here so it always fails
  const cache = new LocalCache("x", () => Promise.reject(new Error("x")));
  const timeout = new Promise((_, reject) =>
    setTimeout(() => reject(new Error("Timed out")), 1000).unref(),
  );
  for (let i = 0; i < 3; ++i)
    await assert.rejects(
      Promise.race([cache.getRevision(), timeout]),
      (err: Error) => err.message !== "Timed out",
    );
});
