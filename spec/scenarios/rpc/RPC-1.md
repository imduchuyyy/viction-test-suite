# RPC-1 Every `posv_*` / `posvdebug_*` method

Tier: RPC · Milestone: 3 · Test: [tests/rpc/RPC-1.test.ts](../../../tests/rpc/RPC-1.test.ts) (`RPC-1 ...`)

## Purpose

Every `posv_*` and `posvdebug_*` method: success cases, plus errors for a non-checkpoint block where a
checkpoint is required, a future epoch, an unknown hash, and malformed params.

## Setup

- Network: the `default` profile, run to block `3 × epoch + 5` (95) so checkpoints 30, 60, 90 exist and
  60 and 90 pay rewards.
- Methods (vic-geth `7ac322f`). Engine API, `consensus/posv/api.go`: `getSnapshot`,
  `getSnapshotAtHash`, `getSigners`, `getSignersAtHash`, `getSigner`. Backend API, `eth/api_posv.go`:
  `getBlockFinality*`, `getBlockSigners*`, `getReward*`, `getValidatorPairs*` (each `ByHash`,
  `ByNumber`, `ByHashOrNumber`), `getValidators`, `getCandidates`, `getOwnerByCoinbase`. Debug API:
  `posvdebug_getBlockFinality*`, `getBlockSigners*`, `getReward*`, `getValidatorPairs*`,
  `getValidators`.
- A method is "covered" when it has at least one success check against an oracle and the error checks
  listed for it. The test fails if any method registered in the `posv` / `posvdebug` namespaces is not
  covered. The method list comes from `rpc_modules` and the test's own table; a method in neither fails
  the check.
- All calls go to the full node; reward and historical-state calls also go to the archive node.

## Steps

1. Wait until every node has passed block 95.
2. Call every method with the success inputs and the error inputs below.

## Pass criteria: success cases

1. `getSigners` / `getSignersAtHash` at 29, 30, 59, latest: the sorted validators of the governing
   checkpoint (`extraData`); `getSnapshot` / `getSnapshotAtHash` at the same blocks: `number` and `hash`
   match the block, `signers` equals that set, `signersNext` at a block past gap block 25 equals the set
   checkpoint 30 lists, and every `recents` entry is a creator recovered from that block's seal.
2. `getSigner` by number, by hash, by block RLP, and by header RLP (`debug_getBlockRlp`) of blocks 1, 30,
   and 31 returns the creator recovered from the seal.
3. `getBlockSigners*` and `posvdebug_getBlockSigners*` at blocks 31, 35 (a sign block, mapping to 40),
   and 60: equal `expectedBlockSigners`; the debug variant's `signedBlockNumber` follows the rule "next
   multiple of `validatorSignInterval` strictly above the block" and its `validators` equals the
   checkpoint list.
4. `getBlockFinality*` and the debug variant at blocks 31 and 60: equal the finality oracle
   (`src/oracle/finality.ts`); genesis gives 100; debug `epoch` = number / epoch.
5. `getReward*` and `posvdebug_getReward*` at 60 and 90: equal `expectedReward`; debug
   `stakeholderRewards` equals the oracle's stakeholders. At 30 (first checkpoint) the result has null
   `rewards` and `signers`.
6. `getValidatorPairs*` and debug at 45, 60 (a checkpoint, using its own new list), and 75: equal
   `expectedPairs`; debug `checkpointNumber` and `offset` equal the oracle's.
7. `getValidators` and `posvdebug_getValidators` at 0, 60, latest: the genesis candidates ordered by cap
   (highest first; order among equal caps not asserted, see Decided behaviour); debug `sortType` is `stable`
   (Atlas at 0) and `validatorLimit` is `validatorMaxCount`.
8. `getCandidates` for epochs 2, 3, and latest: every genesis candidate with status `MASTERNODE` and
   capacity `candidateCap`; `epoch` echoes the input (for latest, the epoch of the head).
9. `getOwnerByCoinbase` for every validator at 60: the owner; for a test account: the zero address.
10. Every variant (`ByHash`, `ByNumber`, `ByHashOrNumber` with a number and with a hash, and decimal,
    hex, and bare-number block forms where the type allows them) returns the same result.

## Pass criteria: error cases

Error text must contain the quoted vic-geth string; JSON-RPC code -32602 for argument errors, -32000
for method errors.

| Case | Methods | Expected |
|------|---------|----------|
| Non-checkpoint block | `getReward*`, `posvdebug_getReward*` at 61 | `header is not a checkpoint block` |
| Genesis | `getReward*` at 0 | `epoch reward is not available at the genesis block` |
| Genesis pairs | `getValidatorPairs*` at 0 | `invalid attestor list` |
| Future block | `getBlockSigners*`, `getBlockFinality*`, `getReward*`, `getValidatorPairs*` at head + 1000 | `header at block number or hash is not found` |
| Future block | `getValidators`, `posvdebug_getValidators` at head + 1000 | `block #<n> not found` |
| Future block | `getSnapshot`, `getSigners` at head + 1000 | `unknown block` |
| Future epoch | `getCandidates` at head epoch + 10 | `checkpoint header #<n> not found` |
| Unknown hash | every `ByHash` method, `getSnapshotAtHash`, `getSignersAtHash`, `getSigner` with a random 32-byte hash | the method's not-found error (`header at block number or hash is not found`, `unknown block`, `header is nil`) |
| Malformed hash | `ByHash` methods with `"0x1234"`, `"zz"`, a number | `invalid argument 0` (hex length / prefix messages) |
| Malformed number | `ByNumber`, `getValidators`, `getCandidates` with `"0xzz"`, `"abc"`, a value above int64 | `invalid argument 0: invalid number` / `... larger than int64` |
| Both hash and number | `ByHashOrNumber` with `{blockHash, blockNumber}` | `cannot specify both BlockHash and BlockNumber` |
| Bad RLP | `getSigner` with `"zz"`, `"0xzz"`, `"0xabc"`, valid hex that is not RLP | `invalid argument 0` (hex) / `rlp:` (decode); the node stays up afterwards (regression for vic-geth #188) |
| Missing / extra args | `getOwnerByCoinbase` with one arg; `getRewardByNumber` with two | `missing value for required argument 1` / `too many arguments` |

After the error cases, every node still answers `eth_blockNumber` and the chain keeps advancing (none of
the inputs crashes a node).

## Decided behaviour (agreed with the user on 2026-12-14; updated 2026-12-21)

- `posv_getSigner` with no argument or `null` returned `method handler crashed` on `7ac322f` (nil-pointer
  dereference in `GetSigner`, `consensus/posv/api.go:126`; the RPC layer recovers, the node survives). Upstream
  clique has the same code. Decided: assert the node survives and record it as a vic-geth bug; do not assert
  the message. Fixed by vic-geth PR #203 (`43bd785`): both return the head's creator.
- `posv_getSigner("latest")` returned `header is nil` on `7ac322f` instead of the head's creator (`latest` is
  decoded as number −1 and looked up as `uint64(-1)`), while `posv_getSigners("latest")` returns the head.
  Decided: assert the head's creator (expected behaviour). Fixed by vic-geth PR #203 (`43bd785`).
- `posv_getValidators` / `posvdebug_getValidators` (sort type `stable`) reverse candidates with equal caps:
  `internal/victionapi/validator.go:92` and `eth/api_posv.go:157, 502` call `sort.SliceStable` with a `>=`
  comparator, which is not a strict ordering, so ties swap. The election uses the same function
  (`consensus/posv/verifier.go:350` → `PosvGetValidators`), and legacy `victionchain` v2.5.0 sorts the
  same way (`core/blockchain.go:2583-2589`), so changing it would fork vic-geth from the existing chain.
  Decided 2026-12-21 (replaces the 2026-12-14 decision to expect contract order for ties): not a vic-geth
  bug; criterion 7 checks the candidate set and the cap order and does not assert the order among equal
  caps (`rankingMismatch`, `src/oracle/validators.ts`).
- `getCandidates("latest")` at a head exactly on a checkpoint uses that checkpoint, while the explicit
  epoch uses the checkpoint before it. Decided: not asserted (the head is rarely exactly on a checkpoint,
  so it would be timing-dependent).

## Oracle

- `extraData` validators and attestors (`src/chain/header.ts`), `expectedBlockSigners`,
  `expectedPairs`, `expectedReward`, the finality oracle, and validator-contract storage read with
  `eth_call` / `eth_getStorageAt` at fixed blocks (owner, caps), never from the method under test.
- Can-fail check: change the reward oracle's validator percent by one and the pairs offset by one.

## Related

- [SMK-6](../smoke/SMK-6.md): the main methods' success cases; RPC-1 extends it with the rest and the errors.
- [CON-8](../consensus/CON-8.md): finality values.
