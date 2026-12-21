import type { Address } from "viem";
import { blocksToNextCheckpoint } from "../chain/epoch.ts";

/**
 * Out-of-turn wait per hop, and per hop when the creator is at least as many hops away as there are
 * blocks left to the checkpoint. Constants in vic-geth's source, not in the chain config:
 * posvWaitPeriod and posvWaitPeriodCheckpoint in miner/worker_posv.go.
 */
export const OUT_OF_TURN_WAIT_SECONDS = 10;
export const CHECKPOINT_OUT_OF_TURN_WAIT_SECONDS = 20;

export interface Turn {
  creator: Address;
  /** Validators skipped before the creator; 0 when it is in turn. */
  hops: number;
  difficulty: number;
  /** Least time from the parent's timestamp to this block's: `period` in turn, the out-of-turn wait otherwise. */
  waitSeconds: number;
}

/**
 * Turn of `creator` for the block after `parent` (by `parentCreator`; undefined for the genesis),
 * with the validators of the parent's checkpoint. A parent creator not among them (removed at that
 * checkpoint) counts as index -1, so the first validator is in turn. Mirrors IsMyTurn and calcDifficulty in
 * consensus/posv/posv_extend.go, and the wait in preCommitNewWorkForPosv in miner/worker_posv.go.
 */
export function turnOf(
  validators: Address[],
  parentCreator: Address | undefined,
  parent: number,
  creator: Address,
  epoch: number,
  period: number,
): Turn {
  const n = validators.length;
  const p = parentIndex(validators, parentCreator, parent);
  const i = indexOf(validators, creator);
  const distance = i > p ? i - p : n + i - p;
  const hops = distance - 1;
  const nearCheckpoint = hops >= blocksToNextCheckpoint(parent, epoch);
  const perHop = nearCheckpoint ? CHECKPOINT_OUT_OF_TURN_WAIT_SECONDS : OUT_OF_TURN_WAIT_SECONDS;
  return { creator, hops, difficulty: n - distance + 1, waitSeconds: hops === 0 ? period : hops * perHop };
}

/**
 * Turn of the block after `parent` when only the validators in `running` produce blocks: the first
 * running validator in rotation order from the in-turn one, as it is the first whose wait expires.
 */
export function expectedTurn(
  validators: Address[],
  parentCreator: Address | undefined,
  parent: number,
  running: ReadonlySet<Address>,
  epoch: number,
  period: number,
): Turn {
  const n = validators.length;
  const p = parentIndex(validators, parentCreator, parent);
  for (let hops = 0; hops < n; hops++) {
    const candidate = validators[(p + 1 + hops) % n]!;
    if (running.has(candidate)) return turnOf(validators, parentCreator, parent, candidate, epoch, period);
  }
  throw new Error(`no running validator among ${validators.join(", ")}`);
}

/** Index of the parent's creator, -1 for the genesis or a creator not in the list, as common.IndexOf in IsMyTurn. */
function parentIndex(validators: Address[], parentCreator: Address | undefined, parent: number): number {
  return parent > 0 ? validators.indexOf(parentCreator!) : -1;
}

function indexOf(validators: Address[], address: Address): number {
  const i = validators.indexOf(address);
  if (i === -1) throw new Error(`${address} is not among the validators ${validators.join(", ")}`);
  return i;
}
