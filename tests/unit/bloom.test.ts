import { expect, test } from "bun:test";
import { type Hex, bytesToHex, hexToBytes, keccak256, pad, stringToBytes } from "viem";
import { BLOOM_BYTES, bloomAdd, logsBloom, orBlooms } from "../../src/oracle/bloom.ts";

test("matches go-ethereum's TestBloomExtensively vector (core/types/bloom9_test.go)", () => {
  const bloom = new Uint8Array(BLOOM_BYTES);
  for (let i = 0; i < 100; i++) bloomAdd(bloom, stringToBytes(`xxxxxxxxxx data ${i} yyyyyyyyyyyyyy`));
  expect(keccak256(bloom)).toBe("0xc8d3ca65cdb4874300a9e39475508f23ed6da09fdbc487f89a2dcf50b09eb263");
});

test("each item sets at most 3 bits, and a log's bloom covers its address and topics", () => {
  const address: Hex = "0x00000000000000000000000000000000000000aa";
  const topic = pad("0x01", { size: 32 });
  const bits = (b: Hex) => [...hexToBytes(b)].reduce((n, byte) => n + byte.toString(2).split("1").length - 1, 0);
  const one = logsBloom([{ address, topics: [] }]);
  expect(bits(one)).toBeGreaterThan(0);
  expect(bits(one)).toBeLessThanOrEqual(3);
  const both = logsBloom([{ address, topics: [topic] }]);
  const topicOnly = new Uint8Array(BLOOM_BYTES);
  bloomAdd(topicOnly, hexToBytes(topic));
  expect(both).toBe(orBlooms([one, bytesToHex(topicOnly)]));
});

test("no logs give the zero bloom", () => {
  expect(logsBloom([])).toBe(bytesToHex(new Uint8Array(BLOOM_BYTES)));
});

test("orBlooms rejects a bloom of the wrong length", () => {
  expect(() => orBlooms(["0x00"])).toThrow();
});
