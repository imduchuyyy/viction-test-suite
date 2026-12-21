import { describe, expect, test } from "bun:test";
import { countsForReward } from "../../src/oracle/rewards.ts";

// reward.go CalcRewardsForValidators: `i%ValidatorSignInterval == 0 || !IsTIP2019(i)`.
describe("countsForReward", () => {
  test("from TIP2019 on, only sign blocks count", () => {
    expect([1, 2, 3, 4, 5, 6].map((n) => countsForReward(n, 3, 0))).toEqual([false, false, true, false, false, true]);
  });
  test("before TIP2019 every block counts; the block TIP2019 activates at already follows it", () => {
    expect([1, 2, 3, 4, 5, 6, 7].map((n) => countsForReward(n, 3, 5))).toEqual([true, true, true, true, false, true, false]);
  });
  test("TIP2019 unset: every block counts", () => {
    expect([1, 2, 4].map((n) => countsForReward(n, 3, undefined))).toEqual([true, true, true]);
  });
});
