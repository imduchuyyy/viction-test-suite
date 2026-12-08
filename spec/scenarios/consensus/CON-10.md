# CON-10 Validator restart

Tier: Consensus · Milestone: 2 · Test: [tests/consensus/CON-10.test.ts](../../../tests/consensus/CON-10.test.ts) (`CON-10 a validator restarted mid-epoch and at a checkpoint resumes creating blocks in turn without a fork`)

## Purpose

A validator restarted mid-epoch, and one restarted right at a checkpoint, resume creating blocks in
turn, and no node forks.

Both restarts happen after the first epoch, where every block needs its attestor's signature, so a
restart also briefly removes an attestor.

## Setup

- Network: the `default` profile (3 validators, `posv.epoch` 30).
- The test sends no transactions.
- Harness: stopping a node (`SIGTERM`, then wait for the process to exit) and starting it again with
  the same datadir, keys, and flags (`restartNode`). A restarted node dials the nodes after it in the
  static-peer order itself, because they redial it only after their dial backoff (about 35s).

## Steps

1. **Mid-epoch.** Wait for the first block B ≥ `posv.epoch` + 3 (33) seen on the full node, and call
   its creator V. Stop V, then restart it at once, and wait until it has a peer and has caught up
   with the head the other nodes had when it started (block R1).
2. **At a checkpoint.** Let C be the first checkpoint more than 3 × validators blocks after R1. Wait
   until the full node reaches C − 1, and call W the validator in turn for C (the one after the
   creator of C − 1 in the list of checkpoint C − epoch). Stop W, then restart it at once
   (block R2 when it has caught up).
3. Wait until every node has reached R2 + 3 × validators (block E).
4. Read the hash of every block 1 … E from every node, and `debug_getBadBlocks` from every node.

## Pass criteria

1. Every node reaches E, and all nodes have the same hash at every block in 1 … E.
2. `debug_getBadBlocks` is empty on every node.
3. V creates at least one block in R1 + 1 … R1 + 3 × validators that the turn oracle reports as in turn
   (0 hops); so does W in R2 + 1 … E.
4. The §6 invariants hold, apart from the restarted node while it is stopped and catching up.

## Oracle

The turn oracle (`turnOf` in [src/oracle/turn.ts](../../../src/oracle/turn.ts)), from headers only: the
validator list of checkpoint `checkpointOf(k − 1)`, creators from `recoverCreator`. The in-turn
validator for C is the one at `(p + 1) % n`, where p is the index of the creator of C − 1.

## Related

- [CON-1](CON-1.md): out-of-turn replacement while a validator stays down.
- [DAT-2](../data/DAT-2.md): a restarted node keeps its state.
