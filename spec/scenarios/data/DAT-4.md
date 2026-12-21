# DAT-4 `debug_setHead` across a checkpoint

Tier: Data · Milestone: 4 · Test: [tests/data/DAT-4.test.ts](../../../tests/data/DAT-4.test.ts) (`DAT-4 ...`)

## Purpose

`debug_setHead` rewinds across a checkpoint; the chain regrows and nodes reconverge.

## Setup

- Profile: `default`. Rewinds on the full node and on the archive node (not on validators: a rewound
  validator could seal a side block).

## Steps

1. Wait until every node has passed `2 × epoch + 10` (70).
2. On the full node: `debug_setHead(2 × epoch − 3)` (57: after gap block 55, before checkpoint 60), so
   the re-import of checkpoint 60 must use the election stored at the gap block, which stays in place.
3. On the archive node: `debug_setHead(2 × epoch − 7)` (53, before gap block 55).
4. Wait until both are back at the network's head.

## Pass criteria

1. Right after `debug_setHead`, `eth_blockNumber` on the rewound node is the target, and block target + 1
   is not served.
2. Both nodes re-sync within 2 minutes; afterwards every block 0 … head equals the validators' chain
   (hash, state root).
3. After re-sync, `posv_getSnapshot(60)`, `posv_getValidators(60)`, `posv_getSigners(head)` and
   `posv_getRewardByNumber(60)` on each rewound node equal the values read from validator-0 (and
   `posv_getRewardByNumber(60)` equals `expectedReward`).
4. No `BAD BLOCK`, `validators mismatch`, or `Waiting for gap block` in the rewound nodes' logs.
5. The SPEC §6 invariants hold, with each rewound node excluded until it has re-synced.

## Oracle

- Validator-0's chain and the reward oracle.

## Related

- vic-geth #147 (merged): the validator election is bound to the imported gap block; a rewind across the
  gap block exercises that binding on re-import.
- `.agents/status.md` blocker 3 (a node importing a checkpoint and its parent in one batch waits about
  20 minutes, `consensus/posv/verifier.go:56-85`) is still present on `7ac322f`. Both rewound nodes re-sync across checkpoint 60, so criterion 2 can fail on it. Agreed with the
  user on 2026-12-14: keep the scenario as written; the test fails fast (the re-sync wait is 2 minutes) with a message naming
  blocker 3, and passes once vic-geth fixes it.

