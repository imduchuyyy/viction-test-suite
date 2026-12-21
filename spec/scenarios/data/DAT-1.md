# DAT-1 Fresh full node sync

Tier: Data · Milestone: 4 · Test: [tests/data/DAT-1.test.ts](../../../tests/data/DAT-1.test.ts) (`DAT-1 ...`)

## Purpose

A fresh full node syncs from the validators; every block hash and state root matches.

## Setup

- Profile: `default` plus `lateNodes: 1` (new profile `profiles/late.json`).
- The network runs to `3 × epoch + 10` (100), so the late node must sync across three checkpoints, three
  gap blocks and two reward checkpoints.

## Steps

1. Wait until every node has passed block 100.
2. Start `late-0` with an empty datadir (genesis only).
3. Wait until `late-0` reaches the archive node's head at the time it started (timeout: 3 minutes,
   about 4× the normal import rate; blocker 3's 20-minute stall would exceed it).
4. Compare blocks 0 … that head between `late-0` and the archive node.

## Pass criteria

1. `late-0` reaches the head within the timeout and keeps following the chain (its head advances with the
   others for 5 more blocks).
2. For every block 0 … head: same hash, state root, receipts root on `late-0` and the archive node.
3. `posv_getSnapshot` at each checkpoint (30, 60, 90) and `posv_getSigners` at the head are identical on
   `late-0` and the archive node; `late-0` logs no `BAD BLOCK` and no `Waiting for gap block`.
4. The SPEC §6 invariants hold (with `late-0` included once it has synced).

## Oracle

- The archive node, which imported every block live, is the reference; hashes and roots are compared
  field by field.

## Related

- `.agents/status.md` blocker 3 (a node catching up across a checkpoint stalls about 20 minutes): DAT-1
  is the direct reproduction. If blocker 3 is still present on `7ac322f`, DAT-1 fails at criterion 1.
