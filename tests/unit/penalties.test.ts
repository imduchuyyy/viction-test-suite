import { expect, test } from "bun:test";
import type { Address } from "viem";
import { type PenaltyInputs, expectedCheckpointValidators, expectedPenalties } from "../../src/oracle/penalties.ts";

const a: Address = "0x000000000000000000000000000000000000000A";
const b: Address = "0x000000000000000000000000000000000000000B";
const c: Address = "0x000000000000000000000000000000000000000C";
const d: Address = "0x000000000000000000000000000000000000000d";

const base: PenaltyInputs = {
  prevValidators: [a, b, c],
  creators: [a, b, c, a, b, c],
  minBlocks: 1,
  candidates: [a, b, c],
  comebackPenalties: [],
  comebackSigners: new Set(),
};

test("no penalty when every previous validator created a block", () => {
  expect(expectedPenalties(base)).toEqual([]);
});

test("a previous validator that created no block is penalized", () => {
  expect(expectedPenalties({ ...base, creators: [a, c, a, c] })).toEqual([b]);
});

test("a creator below the minimum block count is penalized", () => {
  expect(expectedPenalties({ ...base, creators: [a, a, b, b, c], minBlocks: 2 })).toEqual([c]);
});

test("a comeback candidate that signed in the window is not penalized again; one that did not is", () => {
  const comeback = { ...base, prevValidators: [a, c], creators: [a, c], comebackPenalties: [b] };
  expect(expectedPenalties({ ...comeback, comebackSigners: new Set([b]) })).toEqual([]);
  expect(expectedPenalties(comeback)).toEqual([b]);
  // Only candidates of the next epoch come back at all.
  expect(expectedPenalties({ ...comeback, candidates: [a, c] })).toEqual([]);
});

test("checkpoint validators drop this and earlier checkpoints' penalties and are sorted ascending", () => {
  expect(expectedCheckpointValidators([d, c, b, a], [b], [[], [d]])).toEqual([a, c]);
  expect(expectedCheckpointValidators([c, a, b], [], [])).toEqual([a, b, c]);
});
