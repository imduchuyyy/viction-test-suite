# CON-12 Checkpoint after a validator-set change

Tier: Consensus · Milestone: 2 · Test: [tests/consensus/CON-12.test.ts](../../../tests/consensus/CON-12.test.ts) (`CON-12 checkpoint after a resign lists the next epoch's validators and is accepted by every node`)

## Purpose

When the validator set changes, the checkpoint that follows must list the **next** epoch's validators
(the set taken at the gap block), and every node must accept it. A producer that writes the current
epoch's validators instead makes every other node reject the checkpoint, and the chain stops one block
before it.

## Setup

- Network: the `default` profile (3 validators, `posv.epoch` 30, `posv.gap` 5).
- The genesis owner owns every genesis candidate.

## Steps

1. The owner sends `resign(validator-2)` to the validator contract and waits for the receipt (block R).
2. Compute G, the first gap block at or after R (`nextGapBlock`), and its checkpoint C = G + gap.
3. Wait until every node has reached block C.
4. Read the hash of block C from every node, and decode its header from the full node.

## Pass criteria

- Every node reaches block C (the chain does not stop before the checkpoint).
- Every node has the same hash at block C.
- The validators in C's `extraData` are exactly the oracle's set (order ignored), which no longer
  contains validator-2.
- C's `Penalties` is empty.

## Oracle

`expectedNextValidators` ([src/oracle/validators.ts](../../../src/oracle/validators.ts)) reads the
validator contract at block G: `getCandidates()` without the zero entries a resign leaves, ranked by
`getCandidateCap()` (highest first), at most `validatorMaxCount`. It mirrors `GetValidators` in vic-geth's
`internal/victionapi/validator.go`, the list `UpdateValidators` stores at the gap block. Header fields are
decoded with [src/chain/header.ts](../../../src/chain/header.ts).

## Related

- [CON-2](CON-2.md) and [CON-3](CON-3.md) cover joining, and unvote, resign, and withdraw in full.
- vic-geth `consensus/posv/posv.go` `Prepare` (the list a producer writes) and
  `consensus/posv/verifier.go` `verifyValidators` (the list a node checks against).
