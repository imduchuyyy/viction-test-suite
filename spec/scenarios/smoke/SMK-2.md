# SMK-2 Blocks are produced

Tier: Smoke · Milestone: 1 · Test: [tests/smoke/smoke.test.ts](../../../tests/smoke/smoke.test.ts) (`SMK-2 blocks are produced by rotating validators at the configured period`)

## Purpose

Show that the validators take turns producing blocks at the configured period.

## Setup

- Network: the `default` profile (3 validators, `posv.period` 2s).
- No transactions are sent.
- The sample is the 10 blocks after the full node's head when the test starts, so it covers blocks
  produced once every node is peered, not the first blocks of the chain.

## Steps

1. Wait until every node has reached the last block of the sample.
2. Read the 10 headers from the full node and recover each block's creator from its seal.

## Pass criteria

- Head advances on all nodes: every node reaches the last block of the sample.
- The creators of the sample are exactly the genesis validators: each one produced at least one block.
- No two consecutive blocks have the same creator.
- Every timestamp gap is at least `posv.period`.
- The average timestamp gap is at most `2 × posv.period`.

## Oracle

The profile's validator set and period. Creators are recovered from the header seal with
`recoverCreator` ([src/chain/header.ts](../../../src/chain/header.ts)), not taken from an RPC method.

## Related

- [CON-1](../consensus/CON-1.md): out-of-turn replacement when a validator misses its turn.
