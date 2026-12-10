# CON-13 A randomize secret shorter than an AES block does not stop the chain

Tier: Consensus · Milestone: 2 · Test: [tests/consensus/CON-13.test.ts](../../../tests/consensus/CON-13.test.ts) (`CON-13 a validator's randomize secret shorter than an AES block does not stop the chain at the checkpoint`)

## Purpose

Every checkpoint derives its attestors from each listed validator's randomize secrets
(`PosvGetAttestors` → `GetAttestorsFromState` → `DecryptRandomize`). The randomize contract checks only
when `setSecret` is called, not what it stores, so a validator can store a secret that is not a valid
ciphertext: `0x00…01` leaves 1 byte once its leading zeros are trimmed, under the 16-byte AES block. Such a
secret must be skipped, as legacy `victionchain` does (`Decrypt` returns `""`, `isInt("")` is false). If
decryption errors instead, no validator can prepare the checkpoint and every node rejects one, so the chain
stops one block before it.

## Setup

- Network: the `randomize-short-secret` profile, the `default` profile plus `randomizeSecrets`, which seeds
  validator-2's `randomSecret` in the randomize contract's genesis storage with `[0x00…01]`.
- The secret is seeded in genesis rather than sent: the shipped contract only accepts `setSecret` when
  `block.number % 900` is 800..849, about 27 minutes into a run of 2-second blocks.

## Steps

1. Read `getSecret(validator-2)` from the archive node at block 0.
2. Wait until every node reaches block C − 1, where C is the first checkpoint (`posv.epoch`), and read
   `getSecret(validator-2)` again at C − 1.
3. Wait until every node reaches block C + 1.
4. Read the hash of block C from every node, and decode C's header from the archive node.

## Pass criteria

- Preconditions: `getSecret(validator-2)` returns exactly the seeded secrets at block 0 and at C − 1, and
  the oracle's validator set contains validator-2.
- Every node reaches block C + 1 (the chain does not stop at C − 1).
- Every node has the same hash at block C.
- The validators in C's `extraData` are exactly the oracle's set (order ignored): the malformed secret
  does not drop its validator.
- C's `NewAttestors` is a permutation of 0..n−1, n being the number of validators C lists.

## Oracle

The preconditions read the contract's own `getSecret`, so they also check the storage layout the
genesis generator wrote ([src/contracts/randomize.ts](../../../src/contracts/randomize.ts)).
`expectedNextValidators` ([src/oracle/validators.ts](../../../src/oracle/validators.ts)) at gap block
C − `posv.gap` gives the validator set. `GetAttestorsFromRandomize` shuffles 0..n−1 by swap-and-pop, so
`NewAttestors` must be a permutation of it; which permutation is checked only by node agreement: an
independent oracle would need Go's `math/rand` sequence.

## Related

- vic-geth `internal/victionapi/common.go` `DecryptRandomize` / `DecryptAesCfb`;
  `consensus/posv/posv.go` `Prepare` and `consensus/posv/verifier.go` (new attestors).
- [CON-7](CON-7.md) covers randomize commit/reveal and the pairs it derives.
