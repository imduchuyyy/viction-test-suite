import { expect, test } from "bun:test";
import type { Address } from "viem";
import { expectedPairs } from "../../src/oracle/pairs.ts";

const a: Address = "0x000000000000000000000000000000000000000A";
const b: Address = "0x000000000000000000000000000000000000000B";
const c: Address = "0x000000000000000000000000000000000000000C";

test("pairs rotate by an offset every `validators` blocks within the epoch", () => {
  // Checkpoint lists [a, b, c] with attestor indices [1, 2, 0].
  const at = (n: number) => Object.fromEntries(expectedPairs([a, b, c], [1, 2, 0], n, 30));
  expect(at(31)).toEqual({ [a]: b, [b]: c, [c]: a }); // offset 0
  expect(at(33)).toEqual({ [a]: c, [b]: a, [c]: b }); // offset 1
  expect(at(36)).toEqual({ [a]: a, [b]: b, [c]: c }); // offset 2: every validator attests itself
  expect(at(39)).toEqual({ [a]: b, [b]: c, [c]: a }); // offset 3 % 3 = 0
});

test("fewer attestor indices than validators is an error", () => {
  expect(() => expectedPairs([a, b], [0], 31, 30)).toThrow();
});
