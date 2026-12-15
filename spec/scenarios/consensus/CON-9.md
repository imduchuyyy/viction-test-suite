# CON-9 Partition and heal

Tier: Consensus · Milestone: 4 · Test: [tests/consensus/CON-9.test.ts](../../../tests/consensus/CON-9.test.ts) (`CON-9 ...`)

## Purpose

Partition and heal: one validator is disconnected, both sides advance or stall as PoSV dictates, and after reconnecting all nodes converge on one canonical chain.

## Setup

- Profile: `default`. Partition {validator-0} | {validator-1, validator-2, full, archive}, from block 5
  for 15 blocks of the majority side, healed before gap block 25.
- In epoch 1, because from block `epoch + 1` every block needs its paired attestor's signature, so with
  validator-0 cut off the majority would stall (see CON-1). Agreed with the user on 2026-12-14.
- validator-0 is excluded from the monitor during the partition.

## Steps

1. Wait until every node has passed 5; partition.
2. Wait until the majority side has advanced 15 blocks; record validator-0's head and hashes.
3. Heal; wait until validator-0 is back on the majority head and every node passed checkpoint 60.
   The setup fails if the majority reaches gap block 25 before the heal.

## Pass criteria

1. During the partition the majority side keeps the liveness rate (it advances 15 blocks within
   15 × (period × 3) + out-of-turn wait seconds); validator-0 alone adds at most one block (the recency
   rule allows 1 of every `len(signers)/2 + 1` = 2 blocks from one signer).
2. Validator-0 adopts the majority chain within 1 minute of the heal starting: every block 0 … head
   equals the others' (re-checked from genesis), and its partition-side block, if any, is no longer canonical.
3. Checkpoints 30 and 60 list all 3 validators and match the penalty oracle, with no penalty for
   validator-0, and the chain passes 60.
4. No `BAD BLOCK` on any node. The SPEC §6 invariants hold, with validator-0 excluded during the partition.

## Oracle

- The recency rule and turn oracle (`src/oracle/turn.ts`), the penalty oracle for checkpoints 30 and 60,
  and the majority chain.

## Related

- [SPEC §4.2](../../README.md#42-network): the harness's fault injection.
