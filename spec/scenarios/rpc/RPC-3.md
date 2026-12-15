# RPC-3 WebSocket subscriptions

Tier: RPC · Milestone: 3 · Test: [tests/rpc/RPC-3.test.ts](../../../tests/rpc/RPC-3.test.ts) (`RPC-3 ...`)

## Purpose

`eth_subscribe` over WebSocket delivers new heads, logs, and pending transactions on a PoSV chain,
including checkpoint blocks and native sign logs.

## Setup

- Network: the `default` profile. Subscriptions on the full node's WebSocket, and `newHeads` also on
  validator-0's. Bun's built-in WebSocket (no new dependency).
- The test deploys the `LOG_RUNTIME` fixture and calls it 5 times with distinct words, two of which
  use a topic the logs filter excludes.

## Steps

1. Subscribe: `newHeads` (full node, validator-0), `logs` with the fixture address and one topic,
   `logs` with address 0x89, `newPendingTransactions` (full node).
2. Deploy the fixture, send the 5 calls, and send one transfer.
3. Wait until every node has passed `epoch + 5` (35), then `eth_unsubscribe` each subscription and
   record any notification received afterwards for 3 blocks.

## Pass criteria

1. `newHeads`: every number from the first head received to 35 arrives at least once on each socket;
   for each number, the last hash received equals the canonical hash at that number; each head's
   `parentHash`, `stateRoot`, `extraData` and `number` equal `eth_getBlockByNumber`'s, including the
   checkpoint at 30.
2. Fixture logs: exactly the 3 matching calls' logs arrive, once each with `removed: false` (or a
   removed/re-added pair around a reorg that ends in the canonical log), and they equal the receipts'
   logs (address, topics, data, block hash, transaction hash, log index).
3. 0x89 logs: one log per successful native `sign` transaction in the received heads' blocks.
4. Pending: the hashes of the transfer and the 5 calls arrive on `newPendingTransactions`.
5. `eth_unsubscribe` returns true for each subscription and no notification arrives for it afterwards.
6. The SPEC §6 invariants hold up to block 35.

## Oracle

- Canonical blocks, receipts, and transaction hashes from HTTP JSON-RPC at fixed numbers that every
  node has passed; sign transactions classified as in EXE-1.

## Related

- [RPC-2](RPC-2.md): the HTTP side of the same data.
