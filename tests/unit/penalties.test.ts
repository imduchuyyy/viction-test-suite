import { describe, expect, test } from "bun:test";
import type { Address } from "viem";
import { type DefaultPenaltyInputs, type PenaltyInputs, expectedCheckpointValidators, expectedPenalties, expectedPenaltiesDefault } from "../../src/oracle/penalties.ts";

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

describe("pre-TIPSigning (Default) rule", () => {
  // Checkpoint 60, epoch 30, sign interval 5, TIP2019 at 0: sign blocks 30, 35, …, 55 count.
  const signed = (entries: [number, Address[]][]) => new Map<number, Address[]>(entries);
  const def: DefaultPenaltyInputs = { prevValidators: [c, a, b], checkpoint: 60, epoch: 30, signInterval: 5, tip2019Block: 0, signersByNumber: signed([]) };

  test("every validator that signed some counted block is kept out; the rest are penalized in extraData order", () => {
    expect(expectedPenaltiesDefault(def)).toEqual([c, a, b]);
    expect(expectedPenaltiesDefault({ ...def, signersByNumber: signed([[35, [a]], [55, [b, a]]]) })).toEqual([c]);
  });

  test("no penalty when every previous validator signed", () => {
    expect(expectedPenaltiesDefault({ ...def, signersByNumber: signed([[30, [a, b, c]]]) })).toEqual([]);
  });

  test("only blocks C − epoch … C − 1 count, and after TIP2019 only sign blocks", () => {
    // 60 is outside the window, 29 is before it, 31 is not a sign block.
    expect(expectedPenaltiesDefault({ ...def, signersByNumber: signed([[60, [a]], [29, [b]], [31, [c]]]) })).toEqual([c, a, b]);
    // The window's first block, C − epoch, counts.
    expect(expectedPenaltiesDefault({ ...def, signersByNumber: signed([[30, [c]]]) })).toEqual([a, b]);
  });

  test("before TIP2019 every block counts", () => {
    const pre = { ...def, signersByNumber: signed([[31, [c]], [44, [a]]]) };
    expect(expectedPenaltiesDefault({ ...pre, tip2019Block: 45 })).toEqual([b]);
    expect(expectedPenaltiesDefault({ ...pre, tip2019Block: 40 })).toEqual([a, b]); // 44 is after TIP2019 and not a sign block
    expect(expectedPenaltiesDefault({ ...pre, tip2019Block: undefined })).toEqual([b]);
  });

  test("the first checkpoint has no penalties; creators do not matter", () => {
    expect(expectedPenaltiesDefault({ ...def, checkpoint: 30 })).toEqual([]);
  });
});
