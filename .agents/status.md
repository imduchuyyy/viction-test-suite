# Status

Last updated: 2026-12-08 (midday). `.run/bin/` currently holds the PR #152 build (`3d79a29` dirty, diff in `.run/self-attest-v2.patch`), not plain `3d79a29`. Suite commit `46efbf6` (`main`) plus uncommitted Milestone 2 work
(CON-2, CON-3, CON-4, CON-5, CON-8, CON-10, their oracles, and harness changes). The binaries in `.run/bin/`
are a clean build of `3d79a29`, the tip of `buildonviction/vic-geth` `posv-v1.10.7` (PRs #146, #148, #149,
#150 merged), built from a temporary worktree (`vicGethPath` in `BUILD_INFO` will not exist once it is
removed). The Milestone 1 results below are from `db7b322`.

## Summary

Every Milestone 2 scenario is now written. CON-8 passes 5 in a row on `3d79a29`. CON-2 and CON-10 pass in
some runs; CON-3 fails on an oracle mistake that is fixed but not yet rerun on a network; CON-4 and CON-5
have not passed yet. Every failure on `3d79a29` traced so far is a vic-geth bug, not a test or harness
problem: the main one is a chain stall when a block's creator is its own attestor
(see [Current Blockers](#current-blockers)). Fixing vic-geth is the team's job; the suite records the
evidence. Milestone 1 is still not done (5 smoke passes in a row not met). Milestones 4-5 have not started.

## Milestones ([SPEC §10](../spec/README.md#10-milestones))

| Milestone | State |
|-----------|-------|
| 1. Smoke | Built; not done: flaky (chain stall) |
| 2. Consensus core | All scenarios written; not done: see [Milestone 2 Results](#milestone-2-results). CON-12 passes on PR #148 (merged); CON-1 passes on PR #149 (merged; not rerun on `3d79a29`) |
| 3. Execution and RPC | Started: EXE-7 written; fails on `ef9d5e7`, passes on vic-geth PR #150 + PR #149 (see [EXE-7](#exe-7-special-transactions-are-mined-by-any-validator)). EXE-8 written; fails on `3d79a29`; vic-geth PR #151 (open) addresses it (see [EXE-8](#exe-8-failed-sponsored-vrc25-transaction)) |
| 4. Data | Not started |
| 5. Extended | Not started; `profiles/forks.json` (needed by CON-11) does not exist yet |

## Milestone 1 Definition of Done ([SPEC §9](../spec/README.md#9-definition-of-done))

| Item | State | Evidence |
|------|-------|----------|
| `bun run build` produces `geth` and `evm` | Done | `.run/bin/geth`, `.run/bin/evm`, `.run/bin/BUILD_INFO` (clean build of `db7b322`) |
| Genesis accepted, 3 validators, system contracts, same hash every run | Done | Every saved run reports genesis `0xe4dcbc01...20aaa`; SMK-1 checks the contracts |
| `bun run up` / `bun run down`, no geth left behind | Implemented; not rechecked on 2026-12-03 | No geth processes were running on 2026-12-03 |
| SMK-1..6 pass 5 times in a row | Not met | See [Last Results](#last-results) |
| §6 invariants run during smoke | Done | `InvariantMonitor` in `tests/smoke/smoke.test.ts` |
| README covers prerequisites, commands, debugging | Done | `README.md` |

## Last Results

Checks run on 2026-12-03:

- `bun test tests/unit`: 19 pass, 0 fail (6 files).
- `bun run typecheck`: no errors.

Smoke runs from 2026-12-01; outputs are in `.run/*.out`:

| Output | Run dir | Result |
|--------|---------|--------|
| `smoke-1.out` | `run-2026-12-01T10-01-56-041Z` | 3 pass, 4 fail: chain stalled at block 35 |
| `smoke-2.out` | `run-2026-12-01T10-12-25-124Z` | 7 pass, 0 fail (167s) |
| `smoke-3.out` | `run-2026-12-01T10-15-11-934Z` | Output ends after a stall at block 53; the run looks interrupted |
| `canfail.out` | `run-2026-12-01T10-20-15-370Z` | SMK-4 and the supply invariant fail as intended; read as the SPEC §9 deliberately-broken-oracle check (inferred from the output, not recorded) |
| `final.out` | `run-2026-12-01T10-23-18-537Z` | 5 pass, 2 fail: chain stalled at block 67 (SMK-6, invariants) |

## Current Blockers

All are vic-geth bugs on `3d79a29`, for the team to fix. Open PRs: #152 for blocker 1 (2026-12-08), #151 for blocker 4.

### 1. Self-attested blocks stall the chain (main blocker)

The creator → attestor pairing makes every listed validator its own attestor in a fixed set of blocks:
the N blocks of each N² whose offset `((n % epoch) / N) % N` is N − 1 (N listed validators), so the
attestor indices satisfy `a_i ≡ i + 1 (mod N)`. Seen on chain in CON-2
(`.run/con2-1.out`, `run-2026-12-07T10-24-16-539Z`, 3 listed validators): blocks 66-68 and 75-77 are each
attested by their own creator, every other block by another validator. The miner never attests its own
block, so such a block is attested only if a peer happens to relay it back to its creator; when none
does, only an out-of-turn creator can continue. With two active creators, that one is blocked by the
recency rule (`Signed recently ... recentsLimit=2`; the limit counts the snapshot's signers, which still
include a penalized validator), and the chain stops for good.

Stalls traced to it (by elimination: every other listed validator logged `Relay propagated block`, which
the fetcher does when it is not the block's attestor):

| Run | Stuck after | Active creators | Note |
|-----|-------------|-----------------|------|
| `con10-5` `run-2026-12-07T09-58-52-486Z` | 45 | 3 | block 46: validator-0 and validator-1 each self-paired; validator-2 `Signed recently` |
| `con4-1` `run-2026-12-07T10-17-36-251Z` | 55 | 2 (validator-1 not mining) | block 56 by validator-0, never attested; validator-2 `Signed recently` |
| `con5-1` keeps signing `run-2026-12-07T10-27-03-298Z` | 122 | 2 (validator-1 penalized) | block 123 by validator-2, never attested; validator-0 `Signed recently` |
| `con5-1` stops signing `run-2026-12-07T10-37-01-793Z` | 82 | 2 (validator-1 penalized, stopped) | block 83 by validator-2, never attested; validator-0 `Signed recently` |
| `con3-4` `run-2026-12-08T02-52-17-159Z` | 32 | 2 (validator-2 resigned, left at checkpoint 30) | block 33 (offset 1 = N − 1) by validator-1, never attested; validator-0 and validator-2 relayed it; validator-0 `Signed recently` (`signers=2`) |

Any scenario that runs past block 30 with two active creators (CON-3, CON-4, CON-5) can only pass when every
self-paired block happens to be relayed back. Not checked: why the indices take this shape (randomize
secrets, possibly related to open PR #142), and how legacy Viction attests a self-paired block.

Fix: vic-geth PR #152 (draft, branch `imduchuyyy:v1.10.7-fix-posv-self-attest`, commit `ddbdd623b`; CI
passed). `Seal` adds the attestor signature when the creator is its own assigned attestor, and the handler
imports such a mined block through the node's own fetcher (origin `self`), so `UpdateValidators` and the
block-sign and randomize transactions run as for a propagated block. Correction to the description above:
the fetcher's M2 path does let a creator attest its own block, but only when gossip brings the block back.
Results on the PR build (`.run/self-attest-v2.patch` on `3d79a29`, outputs `.run/*-selfattest2-1.out`,
no sleep): CON-3, CON-4, CON-2 and smoke passed; CON-5 "stops signing" passed and "keeps signing" failed on
blocker 5. Every run imported 6-53 self-attested blocks (`Importing propagated block peer=self`), with no
`invalid attestor` or bad blocks. An earlier version that wrote the block in the miner (`.run/self-attest-v1.patch`)
passed CON-3 and CON-4 (`*-selfattest-1.out`) but skipped `UpdateValidators` at gap blocks; dropped.

### 2. The chain never starts when validator-0 seals block 1 before it has peers

`preCommitNewWorkForPosv` (`miner/worker_posv.go:54-56`) refuses out-of-turn work when the parent is the
genesis (`parentIdx == -1`), so only validator-0 may create block 1. The miner only broadcasts a sealed
block (`miner/worker.go:616-619`) and then skips its parent for good (`posvLastParentCommitHash`,
`worker.go:924-926`, `1094-1095`). In `con10-3` (`run-2026-12-07T09-50-58-716Z`) validator-0 committed block 1 at
16:51:03 with no peers (the others' first dials hit it before its listener was up; they redialed 35s
later), and no block was ever produced. This also explains EXE-7's run 5 on PR #150.

### 3. A node catching up across a checkpoint stalls for about 20 minutes

`insertChain` calls `it.peek()` (`core/blockchain.go:1883`) to prefetch the next block, which waits for
that header's verification; `Posv.VerifyHeaders` (`consensus/posv/verifier.go:56-85`) holds a checkpoint's
verification until `CurrentBlock() ≥ checkpoint − 1`, which cannot happen until the peek returns. It gives
up after 600 × `period` (20 minutes here). In `con8-1` (`run-2026-12-07T09-38-39-185Z`) restarted validator-2 imported
up to 28 and logged `Waiting for gap block to be available checkpoint=30 requiredBlock=29 currentBlock=28`
every 2s until the run ended. Any node syncing a batch that holds a checkpoint and its parent should hit it
(DAT-1, a fresh full-node sync, will). CON-5 and CON-8 are designed around it.

### 4. EXE-8: the miner skips the failed sponsored transaction fee

See [EXE-8](#exe-8-failed-sponsored-vrc25-transaction); PR #151 (open) addresses it.

### 5. A penalized validator's block-sign transactions are never mined

Found in `con5-selfattest2-1` "keeps signing" (`run-2026-12-08T04-23-34-849Z`, PR #152 build). The txpool exempts
zero-gas-price special transactions only from `IsPosvSigner` addresses (`core/tx_pool_posv.go:51-54`), and
`IsPosvSigner` (`eth/backend_viction.go`) counts only the validators listed in the current checkpoint. A penalized
validator is not listed, so the other nodes' pools treat its sign transactions as underpriced, and it creates no
blocks itself, so it can never come back by signing. Checkpoint 150 penalized it again, matching the oracle.
Evidence: the blocks after each sign block carry 3 sign transactions before the penalty (32-52) and 2 after it
(62-132), also after validator-1 resumed mining at 130, while validator-1 logged a submitted sign transaction
every 10 s throughout. The other nodes do not log the rejection at this verbosity.

Root cause: two definitions of "signer". The signing node uses `IsEligibleValidator` (`snapshot.Signers`, the
full candidate set from `UpdateValidators`, penalized validators included), so it submits; every other node's
pool uses `IsPosvSigner` (the current checkpoint's list, penalized validators excluded) in all three gates
(`validateTx` underpriced check, `posvTryPromoteSpecial`, `Pending(true)`). Legacy Viction (`BuildOnViction/victionchain`
`master` `31fe7cb935`) uses one definition: `txPool.IsSigner` reads `snap.Signers` (`eth/backend.go:576-593`), which
`UpdateM1` fills at each gap block with the top `MaxMasternodes` candidates by stake, with no penalty filter
(`core/blockchain.go:2542`, `consensus/posv/posv.go:926`). So legacy pools admit a penalized candidate's sign
transactions and the comeback works. `IsPosvSigner` came with `329554b30` ("txpool: handle posv special
transactions", 2026-11-13), with no stated reason for the checkpoint list. Consequence on vic-geth: after one
penalty, a candidate is penalized again at every comeback checkpoint and never returns, even while online.

### History: the 2026-12-03 stall diagnosis

Cause 2 below was fixed by PR #149 (merged); trigger 1 is blocker 1 above. A stall needed two things at once:

1. **Trigger: the in-turn block is never attested.** The creator → attestor pairing
   (`getCreatorAttestorPairs` in vic-geth `internal/victionapi/validator.go`) shifts by
   `((n % epoch) / validators) % validators`. In these runs (3 validators, epoch 30) every validator is
   paired with itself in the blocks where that offset is 2 (36-38, 54-56, 66-68, ...). The miner never
   attests its own block (`miner/worker.go:634-637` only broadcasts it), so such a block is attested only
   if a peer happens to relay it back to its creator. When none does, an out-of-turn block is needed.
2. **Cause: out-of-turn blocks are only built when the txpool has pending transactions.** The PoSV
   branch that commit `a49d0720e` added to `newWorkLoop` (`miner/worker.go:412-416`) retries on the 3s
   timer with `commit(noempty=true, ...)`. With `noempty`, `commitNewWork` skips the empty block
   (`worker.go:1038`) and, with an empty pool, returns at `worker.go:1059` without logging anything. The
   only call that builds an empty block is the new-head call (`noempty=false`), and it comes before the
   out-of-turn wait has passed, so the turn check rejects it. The log says `Waited until timeout.
   Committing new work`, but no block is built. In-turn validators are not affected: they build in the
   new-head call.

Evidence:

- `final.out` (`run-2026-12-01T10-23-18-537Z`): `validator-2` sealed and broadcast block 68
  (`27cfb8..b96e2a`) at 17:25:46. No node attested it (offset 2; no peer relayed it back to
  `validator-2`). `validator-1` logged `Waited until timeout` 25 times from 17:25:56 and `validator-0`
  22 times from 17:26:05, with no `Commit new mining work` after any of them.
- The last test transaction was sent at 17:25:30.999 and mined in block 66; block-sign transactions
  come every 5 blocks (after 60 and 65), so the pools stayed empty until block 70.
- Across all saved runs, every run with repeated timeouts stopped right before an offset-2 block (38,
  54, 68, 105), and every out-of-turn block that was built had 1-2 transactions, never 0.
- Peers stayed connected throughout, so it is not a peering problem.

Not verified:

- The txpool contents during the stall were not captured; the empty pool is inferred from the code path
  and the transaction timeline.
- Whether pairing a validator with itself is intended (and how legacy Viction handles it) was not
  checked. The user set the self-attestation trigger aside on 2026-12-03 to focus on cause 2.
- In blocks 66-68 each creator included only its own block-sign transaction. Explained on 2026-12-07:
  the transactions do reach the other validators' pools, but the miner's `Pending(true)` drops them
  (see [EXE-7](#exe-7-special-transactions-are-mined-by-any-validator)).

## CON-12: Checkpoint After a Validator-Set Change

Added on 2026-12-03 as a regression test for a vic-geth bug (not fixed): after the validator set
changes, `Prepare` writes `snap.signers()` of the parent (the current epoch's set) into the checkpoint
(`consensus/posv/posv.go:386`), while `verifyValidators` checks against `signersNext()` at the gap
block (`consensus/posv/verifier.go:340`). Every node rejects every checkpoint a vic-geth producer
builds, and the chain stops one block before the checkpoint.

One run on `db7b322` (`.run/con12-1.out`, `run-2026-12-03T07-13-13-041Z`): resign of `validator-2`
mined in block 20, gap block 25, checkpoint 30. All three validators prepared block 30 in turn
(14:14:12, 14:14:33, 14:14:54), each listing the 3 old validators; every other node logged
`verify header: validators mismatch number=30` with the 2-validator local list. Head stuck at 29;
the test and the liveness invariant fail.

vic-geth PR #148 (`e3d9b37`) makes `Prepare` use `snap.signersNext()`. On that build, CON-12 passed
5 runs in a row (`.run/con12-pr148-{1..5}.out`, runs `run-2026-12-03T07-51-41-270Z` to
`run-2026-12-03T07-56-02-633Z`; checkpoint 30 each time), and `bun test tests/smoke` passed once,
7 pass 0 fail (`.run/smoke-pr148-1.out`). Merged into `posv-v1.10.7` as `ef9d5e7` (same tree).

## CON-1: Out-of-Turn Replacement

Added on 2026-12-07 as the end-to-end reproduction of cause 2 above. The test stops the creator of the
first odd block B and checks every block up to checkpoint 30 against a turn oracle
(`src/oracle/turn.ts`). The harness gained `stopNode` and `runningNodes`; `waitForHeight` and the
`InvariantMonitor` skip stopped nodes.

- vic-geth `ef9d5e7` (`.run/con1-ef9d5e7-1.out`, `run-2026-12-07T03-16-18-551Z`): fails. B = 13,
  `validator-0` stopped. Block 16 (out of turn) was built only because it carried the block-sign
  transaction for block 15; block 18 (out of turn, parent 17, empty pool) was never built. `validator-1`
  and `validator-2` logged `Waited until timeout. Committing new work` every 3s for 3 minutes with no
  `Commit new mining work` for block 18; head stuck at 17, liveness invariant fired.
- vic-geth PR #149 (`5b88a38`): passes 5 runs in a row (`.run/con1-pr149-{1..5}.out`, runs
  `run-2026-12-07T03-20-50-262Z` to `run-2026-12-07T03-29-46-068Z`; B = 13 once, 19 four times).
  In run 1 the out-of-turn blocks 18, 22, 24, and 28 were built with 0 transactions, the case that stalls
  `ef9d5e7`. `bun test tests/smoke` passed once on this build, 7 pass 0 fail (`.run/smoke-pr149-1.out`).
- Can-fail check: with the oracle's difficulty shifted by one, CON-1 failed on every block
  (`.run/con1-canfail.out`); reverted.
- Not covered: the duplicate blocks PR #149 also fixes (an empty pre-seal and a full block sealed for
  the same parent). They need a new head to arrive after the out-of-turn wait has passed, which the
  harness cannot force; vic-geth's `miner/worker_posv_test.go` covers it. The `ef9d5e7` run does show
  the empty pre-seal in the logs (`validator-2` committed block 17 twice, with 0 and 1 transactions).

## EXE-7: Special Transactions Are Mined by Any Validator

Added on 2026-12-07 as a regression test for a vic-geth txpool bug (not fixed), reported from outside
the team: block-sign and randomize transactions have a zero gas price
(`internal/victionapi/blocksign.go:49`, `randomize.go:55`). `posvExemptUnderpriced` admits them from
known signers, but `TxPool.Pending(true)` (`core/tx_pool.go:533-539`), which the miner calls, cuts
every non-local account's list at the first transaction below the pool's gas price. A special
transaction is local only on the node that created it, so only its sender ever mines it.

- vic-geth `ef9d5e7`: fails 2 of 2 runs (`.run/exe7-ef9d5e7-{1,2}.out`, runs
  `run-2026-12-07T03-55-34-294Z` and `run-2026-12-07T03-57-01-854Z`): 21 special transactions in
  blocks 1-30 each run, all mined by their own sender. In run 1 the invariants test also failed because
  it asserted before the monitor had checked block 30 (27); the test now waits for the monitor, and run 2's
  invariants test passed.
- Before the test, a one-off script (`.run/repro-pending.ts`, output `.run/repro-pending-5b88a38.out`,
  run `run-2026-12-07T03-49-06-547Z`, on PR #149's `5b88a38`, same `Pending` code) also polled each
  validator's `txpool_content`: 28 of 28 special transactions in blocks 1-45 were mined by their sender,
  and 43 times a validator built a block while another validator's special transaction sat in its
  pending pool.
- vic-geth PR #150 (`46885ed`, exempts these transactions in `Pending(true)` and `SetGasPrice`): 4 of 5
  runs passed (`.run/exe7-pr150-{1..5}.out`; 11-14 of 20-21 special transactions mined by another
  validator). Run 5 (`run-2026-12-07T04-31-53-561Z`) produced no block at all: peers connected 34s after
  start, only `validator-0` logged `Commit new mining work` (block 1), the pools were empty, so the
  `Pending` change never ran; read as the empty-pool miner bug PR #149 fixes, not confirmed.
- PR #150 merged locally with PR #149 (`163f80e`): passes 5 runs in a row
  (`.run/exe7-pr150+149-{1..5}.out`, runs `run-2026-12-07T04-37-56-613Z` to `run-2026-12-07T04-42-37-296Z`;
  11-15 of 20-21 mined by another validator).
- Not verified: zero-gas VRC25 transactions go
  through the same cap (sent to a non-mining node, they would never be mined); not tested, the registry
  is not in genesis.

## EXE-8: Failed Sponsored VRC25 Transaction

Added on 2026-12-07 to reproduce a reported vic-geth bug (not fixed): after
Atlas, block import (`StateProcessor.Process`) calls `VictionProcessor.PostApplyTransaction` →
`processZeroGas` → `PayTxFeeUsingToken` after each transaction, which moves the token's `minFee` from
the sender to the issuer when a sponsored transaction fails. The miner (`commitTransaction`,
`miner/worker.go:758` at `3d79a29`) applies transactions with `core.ApplyTransaction`, which does not.
The creator's state root differs from every importer's, every node rejects the block, the transaction
stays pending, and each next creator builds the same bad block: the chain halts.

The suite gained the `vrc25` profile: the default profile plus the registry, deployed from vic-geth's
`ZeroGas.bin`, and a hand-assembled fixture token (answers `issuer()`, reverts everything else) whose
storage uses vic-geth's VRC25 layout. The test registers the token with the real `apply(token)` and
sends a reverting `transfer` from a holder with a normal gas price.

- vic-geth `3d79a29`: fails 2 of 2 runs.
  - Run 1 (`.run/exe8-3d79a29-1.out`, `run-2026-12-07T08-05-53-453Z`): token registered in block 4;
    all three validators built a block 6 carrying the call (`Commit new mining work number=6` once
    each); every node rejected each one with `invalid merkle root`; every node's last import is 5;
    liveness invariant fired at head 5.
  - Run 2 (`.run/exe8-3d79a29-2.out`, `run-2026-12-07T08-07-22-357Z`, kept up): token registered in
    block 15, head stuck at 17. `debug_getBadBlocks` lists two block-18 versions (`0x72775a1c…`,
    `0x7a9a46fb…`), each carrying only the call, both with state root `0x24024ec5…`; importers
    computed `0x62ac3f2e…`. Each validator's pending block 18 has the same root `0x24024ec5…`, and in
    it the sponsored path ran (holder VIC unchanged, registry capacity −5,727,250,000,000 = 22,909 gas ×
    `vrc25GasPrice`) but the holder's and issuer's token balances are unchanged, where import moves
    `minFee` (1 token) (`.run/exe8-3d79a29-2-pending-state.out`). Scripts: `.run/exe8-pending-state.ts`,
    `.run/exe8-badblock-state.ts`, `.run/exe8-creator-state.ts`.
- Not verified:
  - The passing path (criteria 1-3) and the can-fail check of the fee oracle on a network: both need
    a vic-geth build that fixes the miner. `expectedTokenFee` is covered by unit tests only.
  - The importers' post-state was not read (they rejected the block); the token fee as the only
    difference is inferred from the code path, the identical miner roots, and the pending state.
  - The creators never stored their sealed blocks (read by hash: `header for hash not found`), so
    the miner's state was read from the pending block.

## Milestone 2 Results

All on vic-geth `3d79a29`; outputs in `.run/<name>.out`. Harness changes: `restartNode`, `setMining`
(the `miner` RPC API), standby validator nodes (`standbyValidators`, `profiles/join.json`), and staking calls
in `validatorAbi`. New oracles: `src/oracle/penalties.ts`, `src/oracle/finality.ts`, `src/oracle/fees.ts`.

| Scenario | Runs | Result |
|----------|------|--------|
| CON-8 | `con8-2` … `con8-6` | 5 in a row passed (runs `run-2026-12-07T09-44-24-991Z` … `run-2026-12-07T10-13-09-976Z`). `con8-1` failed on the first design, which stopped a validator too late and hit blocker 3; redesigned |
| CON-10 | `con10-1` … `con10-5` | 3 of 5 passed; `con10-3` blocker 2, `con10-5` blocker 1 |
| CON-2 | `con2-1` | 1 of 1 passed (D in turn and attesting; validator-2 cut) |
| CON-3 | `con3-1`, `con3-4` | `con3-4` (on power, no sleep in the power log) failed on blocker 1: after the resign, checkpoint 30 lists two validators and the chain stopped at 32, before the withdraw and checkpoint checks. The vote, unvote, and resign steps passed. `con3-1` failed on an oracle mistake: the owner owns every validator, so the withdraw fee went back to it (`rewardValidatorOwner`). Fixed with `feesCreditedTo` (`src/oracle/fees.ts`), which finds the fee recipient from the creator recovered from the seal: PoSV's Prepare zeroes `header.Coinbase` (`consensus/posv/posv.go:338`) and the EVM's coinbase is `Engine().Author(header)` (`core/evm.go:46-47`). Not rerun on a network. The voter's withdraw and both delay checks passed |
| CON-4 | `con4-1` | Failed: blocker 1 at 55 |
| CON-5 | `con5-1` | Both cases failed: blocker 1 at 122 and at 82. Checkpoints 60, 90, 120 showed the expected penalties and lists before the stall |
| PR #152 build | `con3-selfattest2-1`, `con4-selfattest2-1`, `con5-selfattest2-1`, `con2-selfattest2-1`, `smoke-selfattest2-1` | CON-3, CON-4, CON-2, smoke passed; CON-5 "stops signing" passed, "keeps signing" failed on blocker 5. Not counted toward 5 in a row on `3d79a29` |

Invalid runs: `con3-2`, `con4-2`, `con8-canfail`, `con5-2` (from 17:48) ran while the laptop slept with its
lid closed (`pmset -g log`: sleep at 17:57:07 and 18:02:21-18:06:18, then repeatedly until 19:04); every node
stopped logging for the same minutes. Not counted. `con3-3` (2026-12-08 03:57, `run-2026-12-07T20-57-52-105Z`)
is invalid for the same reason: on battery, the Mac slept from 03:58:35 to 04:01:41 (`Maintenance Sleep`) even
with `caffeinate -dims` holding `PreventSystemSleep`, so the chain froze at block 20 and the vote receipt timed out.
Runs need mains power and the lid open; `caffeinate` alone is not enough.

Review fixes (fresh-subagent review of the Milestone 2 diff): the fee oracle first read `block.miner`, which is
always zero in PoSV, and now uses the recovered creator; the penalty oracle throws when two or more creators
are below the minimum, because vic-geth collects them from a Go map in random order; CON-10's second case
throws a setup error when the checkpoint already exists when W stops, instead of passing vacuously. Not fixed,
low risk: `restartNode` with no running node waits for an unreachable target; `admin_addPeer` makes the
restarted pair static on both sides; `setMining(true)` can report a false error while the node syncs;
`miner_stop` does not interrupt a seal in progress; a restarted stale validator may seal a side block.

Not done yet: a valid can-fail check for each new oracle; one run each of smoke, CON-1, and CON-12 after
the harness changes; 5 in a row for CON-2, CON-3, CON-10.

## Next Steps

1. With the machine kept awake (lid open, on power): rerun CON-3, the CON-8 can-fail check (finality
   rounded up), and smoke, CON-1, and CON-12 once each.
2. Can-fail checks for the penalty oracle (CON-4/CON-5) and the turn and pair checks (CON-2, CON-10).
3. 5 in a row for CON-2, CON-3, CON-10; for CON-4 and CON-5 once blocker 1 is fixed.
4. The team: fix blockers 1-3; PR #151 for blocker 4. Then rerun EXE-8 (5 in a row) and its can-fail check.
5. Run `bun test tests/smoke` 5 times in a row to close Milestone 1 (blockers 1 and 2 affect it too).

## Open Questions

See [SPEC §11](../spec/README.md#11-open-questions): legacy trading and lending coverage, the `--vicdevnet` flag, and what `prometheusBlock` changes.
