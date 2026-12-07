import { describe, expect, test } from "bun:test";
import { blocksToNextCheckpoint, checkpointOf, isCheckpoint, isGapBlock, isSignBlock, nextGapBlock, rewardWindow } from "../../src/chain/epoch.ts";

describe("epoch math (epoch 30, gap 5)", () => {
  test("checkpoints", () => {
    expect([0, 30, 60].every((n) => isCheckpoint(n, 30))).toBe(true);
    expect([1, 29, 31].some((n) => isCheckpoint(n, 30))).toBe(false);
    expect(checkpointOf(0, 30)).toBe(0);
    expect(checkpointOf(29, 30)).toBe(0);
    expect(checkpointOf(30, 30)).toBe(30);
    expect(checkpointOf(59, 30)).toBe(30);
  });

  test("blocks to the next checkpoint", () => {
    expect([0, 28, 29, 30].map((n) => blocksToNextCheckpoint(n, 30))).toEqual([30, 2, 1, 30]);
  });

  test("gap block is epoch - gap within each epoch", () => {
    expect(isGapBlock(25, 30, 5)).toBe(true);
    expect(isGapBlock(55, 30, 5)).toBe(true);
    expect(isGapBlock(30, 30, 5)).toBe(false);
  });

  test("next gap block at or after a block", () => {
    expect(nextGapBlock(0, 30, 5)).toBe(25);
    expect(nextGapBlock(24, 30, 5)).toBe(25);
    expect(nextGapBlock(25, 30, 5)).toBe(25);
    expect(nextGapBlock(26, 30, 5)).toBe(55);
    expect(nextGapBlock(30, 30, 5)).toBe(55);
    expect(nextGapBlock(56, 30, 5)).toBe(85);
  });

  test("sign blocks", () => {
    expect(isSignBlock(5, 5)).toBe(true);
    expect(isSignBlock(6, 5)).toBe(false);
  });

  test("no reward at non-checkpoints or the first checkpoint", () => {
    expect(rewardWindow(0, 30)).toBeUndefined();
    expect(rewardWindow(30, 30)).toBeUndefined();
    expect(rewardWindow(45, 30)).toBeUndefined();
  });

  test("reward at checkpoint N covers N-2E+1..N-E, scanned up to N-1", () => {
    expect(rewardWindow(60, 30)).toEqual({
      validatorsCheckpoint: 0,
      rewardedFrom: 1,
      rewardedTo: 30,
      scanFrom: 1,
      scanTo: 59,
    });
    expect(rewardWindow(90, 30)).toEqual({
      validatorsCheckpoint: 30,
      rewardedFrom: 31,
      rewardedTo: 60,
      scanFrom: 31,
      scanTo: 89,
    });
  });
});
