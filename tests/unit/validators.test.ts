import { expect, test } from "bun:test";
import type { Address } from "viem";
import { type RankedCandidate, rankingMismatch } from "../../src/oracle/validators.ts";

const a: Address = "0x000000000000000000000000000000000000000A";
const b: Address = "0x000000000000000000000000000000000000000B";
const c: Address = "0x000000000000000000000000000000000000000C";
const d: Address = "0x000000000000000000000000000000000000000D";

// a and b tie at 50, c and d follow at 30 and 10.
const ranking: RankedCandidate[] = [
  { candidate: a, cap: 50n },
  { candidate: b, cap: 50n },
  { candidate: c, cap: 30n },
  { candidate: d, cap: 10n },
];

test("candidates with equal capacity may come in any order", () => {
  expect(rankingMismatch([a, b, c, d], ranking)).toBeUndefined();
  expect(rankingMismatch([b, a, c, d], ranking)).toBeUndefined();
  // Case-insensitive, as RPC results are checksummed or not.
  expect(rankingMismatch([b.toLowerCase() as Address, a, c, d], ranking)).toBeUndefined();
});

test("all three equal: the reversal vic-geth returns matches", () => {
  const tied: RankedCandidate[] = [a, b, c].map((candidate) => ({ candidate, cap: 50n }));
  expect(rankingMismatch([c, b, a], tied)).toBeUndefined();
});

test("a different capacity order, set, length or a duplicate does not match", () => {
  expect(rankingMismatch([a, c, b, d], ranking)).toContain("has cap 30, want cap 50");
  expect(rankingMismatch([a, b, d, c], ranking)).toContain("has cap 10, want cap 30");
  expect(rankingMismatch([a, b, c], ranking)).toContain("3 candidates, want 4");
  const e: Address = "0x000000000000000000000000000000000000000E";
  expect(rankingMismatch([a, b, c, e], ranking)).toContain("is not an expected candidate");
  expect(rankingMismatch([a, a, c, d], ranking)).toContain("appears twice");
});
