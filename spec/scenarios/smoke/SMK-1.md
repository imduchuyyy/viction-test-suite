# SMK-1 Network boots from generated genesis

Tier: Smoke · Milestone: 1 · Test: [tests/smoke/smoke.test.ts](../../../tests/smoke/smoke.test.ts) (`SMK-1 network boots from the generated genesis`)

## Purpose

Show that every node starts from the generated genesis, the nodes are peered, and the genesis holds the
system-contract state the generator put there.

## Setup

- Network: the `default` profile, started with `startNetwork`: 3 validators, 1 full node, 1 archive node.
- No transactions are sent.

## Steps

1. On every node, call `eth_chainId`, `eth_getBlockByNumber(0)`, and `admin_peers`.
2. On the full node, at block 0, read the validator contract: `getCandidates`, and `getCandidateCap` and
   `getCandidateOwner` for each genesis validator; read the contract's balance.
3. On the full node, at block 0, read `epochNumber` from the block signer contract.

## Pass criteria

- Every node reports `chainId` equal to the profile's `chainId`.
- Every node reports a block 0 hash equal to the genesis hash recorded when the datadirs were initialized.
- Every node has at least `nodes − 1` peers, so every node is connected to every other node.
- The validator contract's candidates are exactly the genesis validators.
- Each validator's cap is the profile's `candidateCap`, and its owner is the owner account.
- The validator contract's balance is `candidateCap × validator count`.
- The block signer's `epochNumber` is the profile's `posv.epoch`.

## Oracle

The profile ([profiles/default.json](../../../profiles/default.json)), the derived accounts, and the
genesis hash that `geth init` reported. No `posv_*` method is involved.

## Related

- [§4.2 Network](../../README.md#42-network) and [§4.3 Genesis generator](../../README.md#43-genesis-generator).
