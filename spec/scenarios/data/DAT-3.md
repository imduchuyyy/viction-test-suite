# DAT-3 Export and import

Tier: Data · Milestone: 4 · Test: [tests/data/DAT-3.test.ts](../../../tests/data/DAT-3.test.ts) (`DAT-3 ...`)

## Purpose

`geth export` then `geth import` into a fresh datadir reproduces the same head and state root.

## Setup

- Profile: `default` plus `lateNodes: 1`.

## Steps

1. Wait until every node has passed `3 × epoch + 5` (95).
2. Stop the archive node (excluded from the monitor), export its chain 0 … head to
   `.run/<run-id>/export.rlp` with `geth export`, restart it.
3. Import the file into `late-0`'s datadir (genesis only) with `geth import`, then start `late-0`.
4. A second export of blocks 31 … 60 only, imported into a new datadir that already holds 0 … 30
   (imported from a first-range export), to cover a range starting after a checkpoint.

## Pass criteria

1. `geth export` and `geth import` exit 0; the import log has no `BAD BLOCK` and reports the expected
   block count.
2. After import, `late-0`'s head is the exported head, and every block's hash and state root equal the
   archive node's.
3. Started, `late-0` syncs the rest of the chain from peers and then follows the head (as DAT-1 criterion 1).
4. The ranged import reaches block 60 with the canonical hash.
5. The SPEC §6 invariants hold.

## Oracle

- The archive node's chain.

## Related

- [SPEC §4.2](../../README.md#42-network): the harness's fault injection.
- `.agents/status.md` blocker 3 (a node importing a checkpoint and its parent in one batch waits about
  20 minutes, `consensus/posv/verifier.go:56-85`) is still present on `7ac322f`. `geth import` puts the whole file in one batch, so every import here that holds a checkpoint stalls on it. Agreed with the
  user on 2026-12-14: keep the scenario as written; the test fails fast (each `geth import` is killed after 3 minutes) with a message naming
  blocker 3, and passes once vic-geth fixes it.
- `geth import` on `7ac322f` builds an ethash engine for a PoSV chain (`MakeChain`,
  `cmd/utils/flags.go:1903-1915`) and rejects block 1 with `extra-data too long: 97 > 32`
  (`run-2026-12-14T04-43-08-697Z`). Until vic-geth fixes it, DAT-3 fails at criterion 1 before blocker 3
  is reached.
