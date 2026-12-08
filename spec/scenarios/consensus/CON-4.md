# CON-4 Penalty

Tier: Consensus · Milestone: 2 · Test: [tests/consensus/CON-4.test.ts](../../../tests/consensus/CON-4.test.ts) (`CON-4 a validator that creates no block in an epoch is penalized and left out for penaltyEpochCount more epochs`)

## Purpose

A validator that creates fewer than `validatorMinBlockPerEpochCount` blocks in an epoch shows up in the
next checkpoint's `Penalties` field and is left out of that checkpoint's validator list and of the
next `penaltyEpochCount` checkpoints' lists.

TIPSigning is active from the genesis in the `default` profile, so this is vic-geth's TIPSigning
penalty rule: it counts the blocks each validator created, not its block-sign transactions.

## Setup

- Network: the `default` profile (3 validators, `posv.epoch` 30, `penaltyEpochCount` 2,
  `validatorMinBlockPerEpochCount` 1).
- The penalized validator X is `validator-1`. It stops creating blocks (`miner_stop`) but stays
  online, so it still attests the blocks of the creator paired with it and sends block-sign
  transactions. A stopped node would leave that creator without an attestor from block
  `posv.epoch` + 1 on.

## Steps

1. Wait until the full node is at block `posv.epoch` − `posv.gap` (25) or later. If it is already at
   `posv.epoch` (30) or later, fail as a setup error. Stop X's miner.
2. For each checkpoint C in 2 × epoch, 3 × epoch, 4 × epoch (60, 90, 120): wait until every node has
   reached C, read C's hash from every node, and decode C's header from the full node.
3. Read the creators of blocks `posv.epoch` + 1 … 4 × `posv.epoch` (31 … 120).

## Pass criteria

1. X created no block in 31 … 120.
2. At each of 60, 90, and 120, every node has the same hash, and the header's `Penalties` and validator
   list equal the oracle's, in vic-geth's order.
3. `Penalties` of 60 is exactly [X]; `Penalties` of 90 and 120 are empty; none of the three validator
   lists contains X.
4. The §6 invariants hold.

## Oracle

`expectedCheckpoint` ([src/oracle/penalties.ts](../../../src/oracle/penalties.ts)), from headers, blocks,
receipts, and the validator contract's state at the gap block (read on the archive node). For checkpoint C:

- **Penalties:** the validators of checkpoint C − epoch that created none of blocks C − epoch + 1 … C − 1,
  then the creators of those blocks with fewer than `validatorMinBlockPerEpochCount` blocks, then the
  comeback validators that did not sign recently (see [CON-5](CON-5.md)).
- **Validators:** the set elected at the gap block C − gap (`expectedNextValidators`), without C's
  penalties and without the penalties of the `penaltyEpochCount` checkpoints before C, in ascending
  address order.

It mirrors `PenalizeValidatorsTIPSigning` in vic-geth's `internal/victionapi/penalty.go` and the checkpoint
branch of `Prepare` in `consensus/posv/posv.go`. The first checkpoint never has penalties.

## Related

- [CON-5](CON-5.md): the penalized validator's comeback.
- [CON-6](CON-6.md): a validator that stops sending block-sign transactions.
- [CON-1](CON-1.md): how the turns of a validator that does not create blocks are taken out of turn.
