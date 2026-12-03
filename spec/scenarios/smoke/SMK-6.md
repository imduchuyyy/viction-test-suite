# SMK-6 posv RPC sanity

Tier: Smoke · Milestone: 1 · Test: [tests/smoke/smoke.test.ts](../../../tests/smoke/smoke.test.ts) (`SMK-6 posv RPC methods agree with each other and with independent oracles`)

## Purpose

Show that the main `posv_*` RPC methods return data that agrees across their query variants and with
independent oracles.

## Setup

- Network: the `default` profile (`posv.epoch` 30, `consensusLimitTimeFinality` 30 from `victest`).
- Blocks used:
  - `epoch + 15` (45) for validator pairs;
  - `epoch + 7` (37) as the queried block for signers and finality. With TIPSigning active,
    `getBlockSigners(37)` reports the signers of the next sign block, `epoch + 10` (40);
  - `2 × epoch` (60) for validators and owners.
- Variants: the `ByNumber`, `ByHash`, and `ByHashOrNumber` methods, the last called once with a number
  and once with a hash.
- All calls go to the full node.

## Steps

1. Wait until every node has passed `2 × epoch + 1` and `40 + consensusLimitTimeFinality + 1`,
   whichever is later.
2. Call each method below and compare it with the oracle.

## Pass criteria

- `posv_getValidators` at block `2 × epoch` and at `latest` returns exactly the genesis validators.
- `posv_getValidatorPairs*` at block 45, in all four variants, equals the oracle pairs.
- `posv_getBlockSigners*` at block 37, in all four variants, equals the oracle's signers of block 40,
  which are non-empty.
- `posv_getBlockFinality*` at block 37 returns an integer from 0 to 100, the same in all four variants.
  The exact value is checked by [CON-8](../consensus/CON-8.md).
- `posv_getCandidates(latest)` succeeds and lists exactly the genesis validators, each with status
  `MASTERNODE` and capacity `candidateCap`.
- `posv_getOwnerByCoinbase` returns the owner account for every validator at block `2 × epoch`, by
  number and by hash.

## Oracle

- Pairs: `expectedPairs` ([src/oracle/pairs.ts](../../../src/oracle/pairs.ts)) from checkpoint `epoch`.
- Signers: `expectedBlockSigners` ([src/oracle/signers.ts](../../../src/oracle/signers.ts)) from
  block-sign transactions, creators, and attestors; it mirrors `getSigners` in vic-geth's
  `eth/api_posv.go`.
- Validators, caps, and owner: the profile and the derived accounts; the set doesn't change during
  smoke.

## Related

- [RPC-1](../rpc/RPC-1.md): every `posv_*` / `posvdebug_*` method, including error cases.
- [CON-8](../consensus/CON-8.md): finality values.
