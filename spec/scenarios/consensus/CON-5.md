# CON-5 Comeback

Tier: Consensus · Milestone: 2 · Test: [tests/consensus/CON-5.test.ts](../../../tests/consensus/CON-5.test.ts) (`CON-5 a penalized validator that keeps signing comes back penaltyEpochCount + 1 epochs after its penalty`, `CON-5 a penalized validator that stops signing is penalized again penaltyEpochCount + 1 epochs after its penalty`)

## Purpose

Comeback: a validator penalized at checkpoint P is left out until checkpoint P + (`penaltyEpochCount` + 1)
× epoch. There it returns if it sent a block-sign transaction in the last `penaltyComebackBlockCount`
blocks, and is penalized again if it did not.

A penalized validator stays a candidate, so it is still allowed to send block-sign transactions while
it is left out of the validator list.

## Setup

- Network: the `default` profile (3 validators, `posv.epoch` 30, `penaltyEpochCount` 2,
  `penaltyComebackBlockCount` 10, `validatorSignInterval` 5). The comeback checkpoint is
  60 + 3 × 30 = 150.
- The penalized validator X is `validator-1`, penalized at 60 as in [CON-4](CON-4.md): it stops
  creating blocks (`miner_stop`) before block 30 and stays online through the second epoch.
- Each case runs on its own network, one after the other.
- X is never restarted during its penalty: a restarted node would catch up across checkpoints 90 and
  120, and a catch-up batch holding a checkpoint and its parent stalls vic-geth `3d79a29` for about
  20 minutes (see `.agents/status.md`).

## Steps

Both cases:

1. Wait until the full node is at block 25 or later (fail as a setup error at 30 or later), then stop
   X's miner.
2. Wait for checkpoint 60, and check it against the oracle.

**Keeps signing:**

3. X stays online. Once the full node is past block 130, start X's miner again (`miner_start`), so it
   can create blocks once it is listed again.
4. Wait for checkpoints 90, 120, and 150, and check each against the oracle.
5. Wait until every node has reached 150 + 3 × validators (159).

**Stops signing:**

3. Once every node has reached 60, stop X's node, and leave it stopped.
4. Wait for checkpoints 90, 120, and 150, and check each against the oracle.

## Pass criteria

1. At every checkpoint read (60, 90, 120, 150), every running node has the same hash, and the header's
   `Penalties` and validator list equal the oracle's, in vic-geth's order.
2. `Penalties` of 60 is exactly [X].
3. Keeps signing: the oracle's comeback inputs for 150 list X as penalized at 60 and as a signer in
   blocks 140 … 149; checkpoint 150 has empty `Penalties` and lists X; and X creates at least one block
   in 151 … 159 that the turn oracle reports as in turn.
4. Stops signing: checkpoint 150's `Penalties` is exactly [X], and its validator list does not contain X.
5. The §6 invariants hold, apart from X once it is stopped.

## Oracle

`expectedCheckpoint` ([src/oracle/penalties.ts](../../../src/oracle/penalties.ts)), as in
[CON-4](CON-4.md). For the comeback part: a validator in the `Penalties` of checkpoint
C − (`penaltyEpochCount` + 1) × epoch that is still in the set elected at C's gap block is penalized again
at C, unless it sent a successful `sign` transaction, included in blocks C − `penaltyComebackBlockCount`
… C − 1, for the hash of a block in that range whose number is a multiple of `validatorSignInterval`.
Signatures come from blocks and receipts, not from an RPC method.

In-turn blocks use the turn oracle (`turnOf` in [src/oracle/turn.ts](../../../src/oracle/turn.ts)).

## Related

- [CON-4](CON-4.md): the penalty itself.
- [CON-6](CON-6.md): a validator that stops sending block-sign transactions while it is listed.
