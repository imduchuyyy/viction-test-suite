import { expect, test } from "bun:test";
import type { Genesis } from "../../src/genesis/index.ts";
import { saigonFundAt } from "../../src/invariants/index.ts";

const genesisWith = (saigonBlock: number | undefined, interval: number, repeat: number) =>
  ({ config: { saigonBlock, viction: { saigonFundInterval: interval, saigonFundRepeat: repeat, saigonFundAmount: "1000" } } }) as unknown as Genesis;

test("Saigon fund is minted at the Saigon block and every interval for `repeat` times", () => {
  const g = genesisWith(100, 50, 3);
  expect([99, 100, 101, 150, 200, 250].map((n) => saigonFundAt(g, n))).toEqual([0n, 1000n, 0n, 1000n, 1000n, 0n]);
});

test("no Saigon fund without Saigon, or on the devnet where it would fall on block 0", () => {
  expect(saigonFundAt(genesisWith(undefined, 50, 3), 100)).toBe(0n);
  // Default profile: saigonBlock 0, repeat 1 -> only block 0, which is never processed.
  expect(saigonFundAt(genesisWith(0, 13_800_000, 1), 1)).toBe(0n);
});
