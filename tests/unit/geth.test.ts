import { describe, expect, test } from "bun:test";
import { canonicalHashKey } from "../../src/geth.ts";

describe("geth helpers", () => {
  test("canonicalHashKey is rawdb's \"h\" + uint64 big-endian + \"n\"", () => {
    expect(canonicalHashKey(0)).toBe("0x6800000000000000006e");
    expect(canonicalHashKey(60)).toBe("0x68000000000000003c6e");
    expect(canonicalHashKey(2 ** 40)).toBe("0x6800000100000000006e");
  });
});
