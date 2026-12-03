# SMK-5 Basic transfer and contract call

Tier: Smoke · Milestone: 1 · Test: [tests/smoke/smoke.test.ts](../../../tests/smoke/smoke.test.ts) (`SMK-5 transfer, contract deploy, call, and logs agree across nodes`)

## Purpose

Show that ordinary Ethereum execution works on the PoSV chain (a native transfer, a contract deploy,
a call, and its logs) and that every node agrees on the result.

## Setup

- Network: the `default` profile.
- Sender: the first test account, sending through the full node's RPC.
- Recipient: a fresh address derived from a fixed string, so its balance starts at zero.
- Contract: a minimal hand-assembled contract whose runtime stores calldata word 0 in slot 0, emits it
  as a `LOG1` (topic and data), and returns it.

## Steps

1. Send 1 VIC to the recipient and wait for the receipt.
2. Deploy the contract and wait for the receipt.
3. `eth_call` the contract with a fixed 32-byte word.
4. Send a transaction calling the contract with the same word and wait for the receipt.
5. After each transaction, wait until every node has reached its block, then query every node.

## Pass criteria

- The transfer succeeds, and on every node the recipient's balance at the transfer block is 1 VIC.
- The deploy succeeds and returns a contract address.
- `eth_call` returns the word.
- The call succeeds and emits exactly one log, from the contract, with topics `[word]` and data `word`.
- On every node, at the call block:
  - the contract's code is the runtime code;
  - slot 0 holds the word;
  - the call's receipt has the same block hash the full node reported;
  - `eth_getLogs` from the deploy block to the call block returns exactly that one log.

## Oracle

The values the test chose itself: the transfer amount, the word, and the runtime bytecode.

## Related

- [EXE-3](../execution/EXE-3.md): broader Ethereum compatibility.
