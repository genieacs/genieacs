import test from "node:test";
import assert from "node:assert";
import * as soap from "../lib/soap.ts";
import { parseXml } from "../lib/xml-parser.ts";

void test("faults are well-formed", () => {
  const { data } = soap.response({
    id: "1",
    cwmpVersion: "1.0",
    acsFault: {
      faultCode: "Server",
      faultString: "CWMP fault",
      detail: { faultCode: "8000", faultString: "Method not supported" },
    },
  });
  const envelope = parseXml(data).children[0];
  const body = envelope.children.find((e) => e.localName === "Body")!;
  assert.strictEqual(body.children[0].name, "soap-env:Fault");
});
