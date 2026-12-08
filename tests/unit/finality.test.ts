import { expect, test } from "bun:test";
import { finalityPercent, reconcileFinality, scanStartOf, signedBlockOf } from "../../src/oracle/finality.ts";

test("a block's signed block is the next sign block strictly after it, unless that is not below the head", () => {
  expect(signedBlockOf(31, 5, 100)).toBe(35);
  expect(signedBlockOf(34, 5, 100)).toBe(35);
  // A sign block maps to the next one, not to itself.
  expect(signedBlockOf(35, 5, 100)).toBe(40);
  expect(signedBlockOf(97, 5, 100)).toBe(97);
  expect(signedBlockOf(96, 5, 101)).toBe(100);
});

test("the forward scan starts at the block rounded up to a sign block", () => {
  expect(scanStartOf(31, 5)).toBe(35);
  expect(scanStartOf(35, 5)).toBe(35);
});

test("finality percent rounds down", () => {
  expect(finalityPercent(2, 3)).toBe(66);
  expect(finalityPercent(3, 3)).toBe(100);
  expect(finalityPercent(1, 3)).toBe(33);
  expect(finalityPercent(0, 0)).toBe(0);
});

test("a fully signed block is final without the scan", () => {
  expect(reconcileFinality(100, [{ number: 40, finality: 66 }])).toEqual({ finality: 100, signerFinality: 100 });
});

test("a partly signed block takes the first highest finality ahead, stopping at 100", () => {
  const scan = [
    { number: 35, finality: 66 },
    { number: 40, finality: 66 },
    { number: 45, finality: 100 },
    { number: 50, finality: 100 },
  ];
  expect(reconcileFinality(66, scan)).toEqual({ finality: 100, signerFinality: 66, closest: { number: 45, finality: 100 } });
  // Nothing ahead is higher: the block keeps its own finality, and the scan still reports what it found.
  expect(reconcileFinality(66, scan.slice(0, 2))).toEqual({ finality: 66, signerFinality: 66, closest: { number: 35, finality: 66 } });
  expect(reconcileFinality(33, [])).toEqual({ finality: 33, signerFinality: 33, closest: undefined });
});
