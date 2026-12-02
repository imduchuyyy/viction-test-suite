import { expect, test } from "bun:test";
import { parseJsonKeepingBigInts } from "../../src/rpc.ts";

test("big integers stay exact as decimal strings; small numbers and strings are untouched", () => {
  const text = '{"result":{"a":16666666666666666666,"b":[166666666666666666666,7],"c":"0x1234567890123456789","d":42}}';
  expect(parseJsonKeepingBigInts(text)).toEqual({
    result: { a: "16666666666666666666", b: ["166666666666666666666", 7], c: "0x1234567890123456789", d: 42 },
  });
});
