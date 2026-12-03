# SMK-3 Epoch switch

Tier: Smoke · Milestone: 1 · Test: [tests/smoke/smoke.test.ts](../../../tests/smoke/smoke.test.ts) (`SMK-3 epoch switch: checkpoint lists validators and attestors, later blocks are attested`)

## Purpose

Show that the first checkpoint (block `epoch`, 30) switches the epoch correctly, and that the blocks
after it are attested by the attestor paired with their creator.

## Setup

- Network: the `default` profile (3 validators, `posv.epoch` 30).
- No transactions are sent.

## Steps

1. Wait until every node has reached block `epoch + 4`.
2. Read the hash of block `epoch` from every node.
3. Decode the checkpoint header from the full node: validators from `extraData`, attestor indices from
   `NewAttestors`, and `Penalties`.
4. For blocks `epoch + 1` to `epoch + 3`, recover the creator and the attestor from the header.

## Pass criteria

- Every node has the same hash at block `epoch`.
- The validators in the checkpoint's `extraData` are exactly the genesis validators.
- `NewAttestors` holds one attestor index per validator.
- `Penalties` is empty.
- Each of blocks `epoch + 1` to `epoch + 3` carries an attestor signature, and the attestor recovered
  from it is the oracle's attestor for that block's creator.

## Oracle

`expectedPairs` ([src/oracle/pairs.ts](../../../src/oracle/pairs.ts)) derives the creator → attestor
pairs from the checkpoint's validators and attestor indices; it mirrors `getCreatorAttestorPairs` in
vic-geth's `internal/victionapi/validator.go`. Header fields are decoded with
[src/chain/header.ts](../../../src/chain/header.ts).

## Related

- [SMK-6](SMK-6.md) checks `posv_getValidatorPairs*` against the same oracle.
- [CON-7](../consensus/CON-7.md): randomize and the pairs it derives.
