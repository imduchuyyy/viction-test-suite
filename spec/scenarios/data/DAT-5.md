# DAT-5 Archive vs full node history

Tier: Data · Milestone: 4 · Test: [tests/data/DAT-5.test.ts](../../../tests/data/DAT-5.test.ts) (`DAT-5 ...`)

## Purpose

Archive node answers historical `eth_getBalance` / `eth_call` at old blocks; the full node fails or answers per pruning rules.

## Setup

- Profile: `default`. Runs past `128 + 2 × epoch` (188) so the full node (gcmode full, 128 recent states in
  memory) has pruned the state of blocks before head − 128, while the archive node keeps every state.

## Steps

1. Wait until every node has passed block 190.
2. Query both nodes at an old block (`epoch + 5`, 35), at checkpoint 60, and at head − 10.

## Pass criteria

1. Block data (headers, transactions, receipts, logs) at every queried block is identical on both nodes.
2. At head − 10 both nodes return the same `eth_getBalance`, `eth_getStorageAt` (validator contract) and
   `eth_call` results.
3. At block 35 the archive node returns state, and the full node refuses state queries with a
   `missing trie node` error (not wrong values): `eth_getBalance`, `eth_call`, `eth_getProof`.
4. `posv_getRewardByNumber(60)` on the archive node equals `expectedReward`; on the full node it returns
   the same value or a missing-state error, never a different value. (Records how vic-geth's reward API
   behaves once the checkpoint's state is pruned.)
5. The SPEC §6 invariants hold.

## Oracle

- The archive node and the reward oracle.

## Related

- [SPEC §4.2](../../README.md#42-network): the harness's fault injection.
