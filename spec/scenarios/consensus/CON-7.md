# CON-7 Randomize

Tier: Consensus · Milestone: 5 · Test: [tests/consensus/CON-7.test.ts](../../../tests/consensus/CON-7.test.ts)

## Purpose

Each checkpoint C has a `NewAttestors` field: the attestor indices of the validators listed in C. To build
it, vic-geth:
- reads each listed validator's `randomSecret` array and `randomOpening` from the randomize contract,
  in the state at C − 1;
- decrypts each secret with the opening (AES-256-CFB with the IV in front, base64url-encoded). The last
  secret that decrypts to a base-10 integer gives that validator's number; otherwise its number is 0;
- adds the numbers up to get a seed;
- shuffles 0 … n − 1 with Go's `math/rand` seeded with it (swap-and-pop over `Intn(len − 1)`, minimum 1).

The block-n pair of validator i, for blocks governed by C, is validator (`NewAttestors[i]` + offset) mod n,
with offset ((n mod epoch) / n) mod n. Every block after the first epoch must carry its pair's signature.
Validators write their secrets during the commit phase and their openings during the reveal phase
(`randomizerCommitNthBlock` … `randomizerRevealNthBlock` − 1, then up to `randomizerFinaleNthBlock`). They do
this with zero-price `setSecret`/`setOpening` transactions, each sent when the validator imports a block of
that phase.

This scenario checks four things:
- `NewAttestors` follows from the committed and revealed values;
- each block's attestor is its creator's pair;
- `posv_getValidatorPairs*` agrees with both;
- a validator with no valid secret or opening counts as 0.

## Setup

- **Planted case:** the `randomize-planted` profile: `default` plus secrets and openings written into the
  randomize contract's genesis storage. In the `default` profile the validators' own randomize transactions
  revert (the shipped contract accepts `setSecret` only when `block.number % 900` is 800 … 849; see
  [EXE-1](../execution/EXE-1.md)), so the planted values stay for the whole run. The values, encrypted by the
  genesis generator with fixed IVs so the genesis is the same on every run:
  - validator-0: secrets [Enc(K0, "7")], opening K0, number 7;
  - validator-1: secrets [Enc(K1, "5"), Enc(K1, "abc")], opening K1, number 5 (the last secret is not an
    integer, so the earlier one stays);
  - validator-2: secrets [Enc(K2, "9")], opening K2′ ≠ K2, number 0 (wrong opening).

  The seed is 12. With 3 validators, seed 12 gives indices [2, 0, 1]. Seed 0 gives [1, 2, 0], the value
  every other scenario sees, so a derivation that ignores the secrets cannot pass. Go 1.18.10 gives:
  - seed 0: [1, 2, 0];
  - seeds 1, 4, 9, 12, 14, 15, 17, 18: [2, 0, 1].
- **Commit/reveal case:** the `randomize-windows` profile: `default` with the genesis copy of the randomize
  contract's three window constants (900, 800, 850) replaced by `posv.epoch`, `randomizerCommitNthBlock`
  and `randomizerRevealNthBlock` (30, 18, 24). The contract then accepts `setSecret` when
  `block.number % epoch` is in [18, 24) and `setOpening` when it is 24 or more. These are the phases the
  validators use, so they line up as mainnet's 900/800/850 do with its 900-block epoch. Nothing else in the
  contract changes: same storage layout, same `getSecret`/`getOpening`. vic-geth reads only the storage.
- No transactions from the test apart from reads. No node is stopped.
- With 3 validators the shuffle has only two results, [1, 2, 0] and [2, 0, 1]. Both are cyclic shifts, so
  at one offset in every epoch each creator is its own attestor, whatever the seed:
  - [1, 2, 0]: offset 2, blocks with n mod 30 in 6 … 8, 15 … 17, 24 … 26;
  - [2, 0, 1]: offset 1, blocks with n mod 30 in 3 … 5, 12 … 14, 21 … 23.
  With 2 validators the result is always [1, 0].

## Steps

Planted case:

1. Read `getSecret(v)` and `getOpening(v)` for every genesis validator from the archive node at block 0.
2. Wait until every node has reached 3 × epoch (90).
3. For C in epoch, 2 × epoch (30, 60): read C's hash from every node, decode C's header, and read
   `getSecret`/`getOpening` of each validator C lists at C − 1.
4. For every block n in epoch + 1 … 3 × epoch − 1 (31 … 89), read the header from the full node.
5. For sample blocks, read the six `posv_getValidatorPairsBy{Number,Hash,HashOrNumber}` and
   `posvdebug_getValidatorPairsBy{Number,Hash,HashOrNumber}` from the full node. In each epoch, sample the
   checkpoint itself and one block at each offset (C + 1, C + n + 1, C + 2n + 1).

Commit/reveal case:

1. Wait until every node has reached 5 × epoch (150).
2. For each checkpoint C in 30, 60, 90, 120:
   - read C's hash from every node and decode C's header;
   - read the receipts of every randomize transaction (to `randomizerContract`) in blocks C − epoch + 1 … C − 1;
   - read `getSecret`/`getOpening` of each listed validator at C − 1.
3. Read headers 31 … 149, and the pairs methods for sample blocks as in the planted case.

## Pass criteria

Planted case:

1. Preconditions: at block 0 and at 29 and 59, `getSecret`/`getOpening` return exactly the planted values.
   The oracle's numbers are 7, 5 and 0 and its seed is 12 (checks the genesis encryption and the oracle's
   decryption, both written by the suite).
2. At 30 and 60, every node has the same hash, and `NewAttestors` equals the oracle's indices, [2, 0, 1].
3. For every block n in 31 … 89, the header's attestor signature recovers to the oracle's pair of n's
   creator, computed with the validators and oracle indices of the checkpoint that governs n (n itself
   at a checkpoint, else ⌊n / epoch⌋ × epoch). At least one such block is attested by its own creator.
4. Every sampled `posv_getValidatorPairs*` result equals the oracle's pairs for that block. Every
   `posvdebug_getValidatorPairs*` result also has the oracle's `offset` and `checkpointNumber`, and the
   checkpoint's hash.
5. The §6 invariants hold.

Commit/reveal case. These are two tests on the same network, so that a failure caused by the NextNonce gap
(see below) is not mistaken for a derivation failure.

*Test 2a, derivation (consensus):*

1. At each C in 30 … 120, every node has the same hash and `NewAttestors` equals the oracle's indices,
   computed from whatever secrets and openings the contract holds at C − 1.
2. Criteria 3 and 4 of the planted case hold for blocks 31 … 149 and their samples.
3. Coverage: in at least one of the 4 epochs, every listed validator's number at C came from a `setSecret` and
   a `setOpening` with status 1 mined in that epoch, and the oracle decrypts it to an integer in [0, epoch).
   vic-geth draws its numbers with `Intn(epoch)`. Otherwise the run did not exercise commit/reveal and fails
   as a setup error that names the validator and epoch.
4. Recorded, not required: the index permutation of each checkpoint. Each is [2, 0, 1] with a probability of
   about 1/2.
5. The §6 invariants hold.

*Test 2b, phase timing (fails on the NextNonce gap):*

6. In each epoch ending at C in 30 … 120, every validator listed in C − epoch has:
   - exactly one randomize transaction with status 1 calling `setSecret`, in a block whose number mod epoch
     is in [`randomizerCommitNthBlock`, `randomizerRevealNthBlock`);
   - exactly one with status 1 calling `setOpening`, in a block whose number mod epoch is in
     [`randomizerRevealNthBlock`, epoch).

   No validator's randomize transaction reverts. On failure the test reports the validator, its
   transactions' nonces and their inclusion blocks. Two causes are expected:
   - a randomize transaction mined late because it sat in the queue behind a nonce gap (the NextNonce bug);
   - a missed phase, because the validator sends its randomize transaction only for blocks it imports through
     the fetcher.
   Either is a vic-geth finding.

## Oracle

New `expectedAttestors` ([src/oracle/randomize.ts](../../../src/oracle/randomize.ts)), from contract state only:

- For checkpoint C:
  - the validators come from C's `extraData`;
  - each validator's number comes from `getSecret`/`getOpening` at C − 1 on the archive node, decrypted
    as `DecryptRandomize` does. For each secret: trim leading zero bytes, decode base64url with Go's
    partial-decode semantics, split off the 16-byte IV, apply AES-256-CFB with the opening as key, and
    parse as a base-10 int64 with Go `strconv.ParseInt` rules. The last secret that parses wins; if none
    does, the number is 0;
  - the seed is the sum of the numbers.
- The shuffle is `GetAttestorsFromRandomize` driven by a TypeScript port of Go 1.18's `math/rand`
  (`rngSource.Seed`, `Uint64`, `Int63`, `Int31`, `Int31n`, `Intn`, with Go's `rngCooked` table).
  It is unit-tested against Go: seed 1's first `Int63` is 5577006791947779410, and shuffle vectors for
  n = 2, 3, 4 come from the Go program.
- Pairs: the existing `expectedPairs` ([src/oracle/pairs.ts](../../../src/oracle/pairs.ts)), fed with the oracle's
  indices rather than the header's.
- Attestor: `recoverAttestor` ([src/chain/header.ts](../../../src/chain/header.ts)).
- Expected values never come from `posv_getValidatorPairs*`. The header's `NewAttestors` is compared, never used.

It mirrors `GetAttestorsFromState`, `GetSubmittedRandomOfValidator`, `DecryptRandomize`, `DecryptAesCfb` and
`GetAttestorsFromRandomize` in vic-geth's `internal/victionapi/`, `getCreatorAttestorPairs`
(`internal/victionapi/validator.go`), and legacy `GenM2FromRandomize` /
`DecryptRandomizeFromSecretsAndOpening` (`contracts/utils.go`).

## Related

- [CON-13](CON-13.md): a malformed secret. With this oracle, its "`NewAttestors` is a permutation" check could
  become an exact comparison.
- [SMK-3](../smoke/SMK-3.md), [SMK-6](../smoke/SMK-6.md), [RPC-1](../rpc/RPC-1.md): pairs from the header's own
  `NewAttestors`; CON-7 checks `NewAttestors` itself.
- [EXE-1](../execution/EXE-1.md): randomize transactions revert with the shipped contract's windows.
- `.agents/status.md` blocker 1: the self-attested blocks it lists (CON-2: 66 … 68, 75 … 77) are the offset-2
  blocks of seed 0's [1, 2, 0].
