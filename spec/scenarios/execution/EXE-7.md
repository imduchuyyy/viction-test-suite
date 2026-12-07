# EXE-7 Special transactions are mined by any validator

Tier: Execution · Milestone: 3 · Test: [tests/execution/EXE-7.test.ts](../../../tests/execution/EXE-7.test.ts) (`EXE-7 zero-fee special transactions are mined by validators other than their sender`)

## Purpose

A validator's block-sign and randomize transactions carry a zero gas price. Every validator's txpool
accepts them from a known signer, so any validator in turn must be able to mine them, not only the
validator that sent them.

## Setup

- Network: the `default` profile (3 validators, `posv.period` 2s, `posv.epoch` 30,
  `validatorSignInterval` 5, randomize commit / reveal at 18 / 24).
- The test sends no transactions. The only special transactions are the validators' own block-sign
  transactions (to `validatorBlockSignContract`) and randomize transactions (to `randomizerContract`).

## Steps

1. Wait until every node has reached block `posv.epoch` (30).
2. Read blocks 1 … 30 from the full node. For each transaction to the block signer or randomize
   contract, record its sender and gas price, and the block's creator.

## Pass criteria

1. Coverage: every validator sent at least one special transaction mined in blocks 1 … 30, and every
   one of them has a zero gas price.
2. At least one special transaction in blocks 1 … 30 was mined in a block whose creator is not its
   sender.

Why only "at least one": a validator may assemble the next block before another validator's
transaction reaches it, so a fixed build does not guarantee that any given transaction is mined by
the next creator. A build with the bug below never mines one in another validator's block, so the
count is 0 every run.

## Oracle

[src/oracle/specialTxs.ts](../../../src/oracle/specialTxs.ts), computed from blocks only:

- Special transactions are the ones sent to the chain config's `validatorBlockSignContract` and
  `randomizerContract`, the 0x89 and 0x90 that vic-geth's `Transaction.IsPosvTransaction`
  (`core/types/transaction_viction.go`) hardcodes.
- The sender comes from the transaction, the creator from the block's seal (`recoverCreator`), not
  from an RPC method.

## Related

- [EXE-1](EXE-1.md): the broader special-transaction scenario (ordering, charging, starvation).
- [EXE-4](EXE-4.md) and [EXE-5](EXE-5.md): zero-gas transactions sponsored through the VRC25 registry
  go through the same `Pending(true)` cap; they need the registry in genesis.
- vic-geth txpool, `posv-v1.10.7` at `ef9d5e7`: `posvExemptUnderpriced` (`core/tx_pool_posv.go`) admits
  zero-price special transactions from known signers, but `TxPool.Pending(true)`
  (`core/tx_pool.go:533-539`), which the miner calls, cuts every non-local account's transactions at
  the first one below the pool's gas price. A special transaction is local only on the node that
  created it, so only its sender mines it.
