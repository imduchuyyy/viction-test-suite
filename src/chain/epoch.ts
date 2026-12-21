/** PoSV epoch math, mirroring params.PosvConfig and the reward window in victionapi/reward.go. */

export function isCheckpoint(number: number, epoch: number): boolean {
  return number % epoch === 0;
}

/** Nearest checkpoint at or before `number`. */
export function checkpointOf(number: number, epoch: number): number {
  return number - (number % epoch);
}

/** Blocks from `number` to the next checkpoint after it (1 when `number + 1` is the checkpoint). */
export function blocksToNextCheckpoint(number: number, epoch: number): number {
  return epoch - (number % epoch);
}

/** The block where the next epoch's validator snapshot is taken. */
export function isGapBlock(number: number, epoch: number, gap: number): boolean {
  return number % epoch === epoch - gap;
}

/** First gap block at or after `number`; the validator set in state after it is the next epoch's. */
export function nextGapBlock(number: number, epoch: number, gap: number): number {
  const inThisEpoch = checkpointOf(number, epoch) + epoch - gap;
  return inThisEpoch >= number ? inThisEpoch : inThisEpoch + epoch;
}

/** Blocks whose block-sign transactions count towards rewards (TIP2019 active). */
export function isSignBlock(number: number, signInterval: number): boolean {
  return number % signInterval === 0;
}

export interface RewardWindow {
  /** Checkpoint whose extraData lists the validators eligible for this reward. */
  validatorsCheckpoint: number;
  /** First and last block whose signatures are rewarded. */
  rewardedFrom: number;
  rewardedTo: number;
  /** First and last block scanned for block-sign transactions. */
  scanFrom: number;
  scanTo: number;
}

/**
 * Window of the reward paid at `checkpoint`, or undefined when no reward is paid there
 * (non-checkpoint blocks and the first checkpoint).
 */
export function rewardWindow(checkpoint: number, epoch: number): RewardWindow | undefined {
  if (!isCheckpoint(checkpoint, epoch) || checkpoint <= epoch) return undefined;
  const prev = checkpoint - 2 * epoch;
  return {
    validatorsCheckpoint: prev,
    rewardedFrom: prev + 1,
    rewardedTo: prev + epoch,
    scanFrom: prev + 1,
    scanTo: checkpoint - 1,
  };
}

/**
 * Whether block `number` is in the randomize commit phase, when validators send setSecret: its position
 * in the epoch is in [commitNth, revealNth) and not 0. Mirrors VictionConfig.IsRandomizerCommitPhase.
 */
export function isRandomizeCommitPhase(number: number, epoch: number, commitNth: number, revealNth: number): boolean {
  const b = number % epoch;
  return b > 0 && b >= commitNth && b < revealNth;
}

/**
 * Whether block `number` is in the randomize reveal phase, when validators send setOpening: its position
 * in the epoch is in [revealNth, finaleNth] and not 0. Mirrors VictionConfig.IsRandomizerOpeningPhase.
 */
export function isRandomizeRevealPhase(number: number, epoch: number, revealNth: number, finaleNth: number): boolean {
  const b = number % epoch;
  return b > 0 && b >= revealNth && b <= finaleNth;
}
