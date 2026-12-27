import test from "node:test";
import assert from "node:assert";
import * as soap from "../lib/soap.ts";
import { InformRequest } from "../lib/types.ts";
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

void test("CDATA sections are supported", () => {
  const parse = (value: string): unknown => {
    const { cpeRequest } = soap.request(
      `<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/" xmlns:cwmp="urn:dslforum-org:cwmp-1-0"><soap:Header><cwmp:ID soap:mustUnderstand="1">1</cwmp:ID></soap:Header><soap:Body><cwmp:Inform><DeviceId><Manufacturer>x</Manufacturer><OUI>001122</OUI><ProductClass>x</ProductClass><SerialNumber>1</SerialNumber></DeviceId><Event></Event><ParameterList><ParameterValueStruct><Name>Device.X</Name><Value>${value}</Value></ParameterValueStruct></ParameterList></cwmp:Inform></soap:Body></soap:Envelope>`,
      [],
    );
    return (cpeRequest as InformRequest).parameterList[0][1];
  };
  assert.strictEqual(parse("a<![CDATA[<b> & ]]>c"), "a<b> & c");
  assert.strictEqual(parse("<![CDATA[]]>"), "");
});
