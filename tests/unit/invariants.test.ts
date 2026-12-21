import { expect, test } from "bun:test";
import type { Genesis } from "../../src/genesis/index.ts";
import { saigonFundAt } from "../../src/invariants/index.ts";
import { burnedFees, modelBlockFees } from "../../src/oracle/vrc25.ts";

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

test("supply: in the Atlas no-refund window unsponsored transactions burn (gasLimit − gasUsed) × price, sponsored ones nothing", () => {
  const P = 250_000_000n;
  const registry = "0x8c0faeb5C6bEd2129b8674F262Fd45c4e9468bee" as const;
  const token = "0x0000000000000000000000000000000000000c26" as const;
  const tx = (to: `0x${string}`, gas: bigint, gasUsed: bigint, gasPrice: bigint) => ({
    hash: `0x${"22".repeat(32)}` as const, from: "0x00000000000000000000000000000000000000bb" as const, to, gas, gasPrice, gasUsed, value: 0n, input: "0x" as const, success: true,
  });
  const run = (noRefund: boolean) =>
    burnedFees(modelBlockFees({
      registry, vrc25GasPrice: P, noRefund, capacityBefore: (t) => (t === token ? 10n ** 18n : 0n),
      txs: [tx("0x00000000000000000000000000000000000000aa", 50_000n, 21_000n, 3n), tx(token, 100_000n, 40_000n, 0n)],
    }));
  expect(run(true)).toBe((50_000n - 21_000n) * 3n);
  expect(run(false)).toBe(0n);
});
