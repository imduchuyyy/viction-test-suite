import { expect, test } from "bun:test";
import type { Address } from "viem";
import { expectedTurn, turnOf } from "../../src/oracle/turn.ts";

const a: Address = "0x000000000000000000000000000000000000000A";
const b: Address = "0x000000000000000000000000000000000000000B";
const c: Address = "0x000000000000000000000000000000000000000C";
const validators = [a, b, c];
const all = new Set(validators);
const epoch = 30;
const period = 2;

test("the validator after the parent's creator is in turn and waits one period", () => {
  expect(expectedTurn(validators, a, 10, all, epoch, period)).toEqual({ creator: b, hops: 0, difficulty: 3, waitSeconds: 2 });
  // Rotation wraps around the list.
  expect(expectedTurn(validators, c, 10, all, epoch, period)).toEqual({ creator: a, hops: 0, difficulty: 3, waitSeconds: 2 });
  // The genesis has no creator: the first validator is in turn for block 1.
  expect(expectedTurn(validators, undefined, 0, all, epoch, period).creator).toBe(a);
});

test("a stopped in-turn validator is replaced by the next one after 10s per hop", () => {
  expect(expectedTurn(validators, a, 10, new Set([a, c]), epoch, period)).toEqual({ creator: c, hops: 1, difficulty: 2, waitSeconds: 10 });
  // Two hops: the parent's own creator, at difficulty 1.
  expect(expectedTurn(validators, a, 10, new Set([a]), epoch, period)).toEqual({ creator: a, hops: 2, difficulty: 1, waitSeconds: 20 });
});

test("the wait doubles when the hops reach the blocks left to the checkpoint", () => {
  // Parent 29: one block left, so one hop already waits 20s.
  expect(expectedTurn(validators, a, 29, new Set([a, c]), epoch, period).waitSeconds).toBe(20);
  // Parent 28: two blocks left; one hop waits 10s, two hops wait 2 x 20s.
  expect(expectedTurn(validators, a, 28, new Set([a, c]), epoch, period).waitSeconds).toBe(10);
  expect(expectedTurn(validators, a, 28, new Set([a]), epoch, period).waitSeconds).toBe(40);
});

test("turnOf reports the turn of an actual creator, in turn or not", () => {
  expect(turnOf(validators, b, 5, c, epoch, period)).toEqual({ creator: c, hops: 0, difficulty: 3, waitSeconds: 2 });
  expect(turnOf(validators, b, 5, a, epoch, period)).toEqual({ creator: a, hops: 1, difficulty: 2, waitSeconds: 10 });
});

test("a parent created by a validator no longer in the list puts the first validator in turn", () => {
  // As IsMyTurn: common.IndexOf gives -1 for a parent creator removed at the checkpoint.
  const removed: Address = "0x000000000000000000000000000000000000000D";
  expect(turnOf(validators, removed, 30, a, epoch, period)).toEqual({ creator: a, hops: 0, difficulty: 3, waitSeconds: 2 });
  expect(turnOf(validators, removed, 30, c, epoch, period)).toEqual({ creator: c, hops: 2, difficulty: 1, waitSeconds: 20 });
  expect(expectedTurn(validators, removed, 30, new Set([b, c]), epoch, period)).toEqual({ creator: b, hops: 1, difficulty: 2, waitSeconds: 10 });
});

test("unknown creators and an empty running set are errors", () => {
  expect(() => turnOf(validators, a, 5, "0x000000000000000000000000000000000000000D", epoch, period)).toThrow();
  expect(() => expectedTurn(validators, a, 5, new Set(), epoch, period)).toThrow();
});
