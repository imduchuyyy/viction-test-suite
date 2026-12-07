# Status

Last updated: 2026-12-07. Suite commit `7ae7f64` (`main`) plus uncommitted EXE-8. The binaries in
`.run/bin/` are a clean build of `3d79a29`, the tip of `buildonviction/vic-geth` `posv-v1.10.7` (PRs #146,
#149, #150 merged on top of `ef9d5e7`), built from a temporary worktree (`vicGethPath` in `BUILD_INFO` will
not exist once it is removed); the Milestone 1 results below are from `db7b322`.

## Summary

Milestone 1 (smoke) is built but not done: SMK-1..6 pass in some runs, but the chain stops producing
blocks partway through a run, so the "5 passes in a row" criterion is not met. That stall is the current
blocker: a vic-geth miner bug (out-of-turn blocks are not built when the txpool is empty), reproduced by
CON-1 and fixed by vic-geth PR #149, not merged yet. Milestones 3-5 have not started.

## Milestones ([SPEC §10](../spec/README.md#10-milestones))

| Milestone | State |
|-----------|-------|
| 1. Smoke | Built; not done: flaky (chain stall) |
| 2. Consensus core | Started: CON-12 written; fails on `db7b322`, passes on vic-geth PR #148 (see [CON-12](#con-12-checkpoint-after-a-validator-set-change)). CON-1 written; fails on `ef9d5e7`, passes on vic-geth PR #149 (see [CON-1](#con-1-out-of-turn-replacement)) |
| 3. Execution and RPC | Started: EXE-7 written; fails on `ef9d5e7`, passes on vic-geth PR #150 + PR #149 (see [EXE-7](#exe-7-special-transactions-are-mined-by-any-validator)). EXE-8 written; fails on `3d79a29`, no fix yet (see [EXE-8](#exe-8-failed-sponsored-vrc25-transaction)) |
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

## Current Blocker: Chain Stall

The liveness invariant fires (`head stuck at N for more than 26000ms`) and no node produces another
block afterwards. Diagnosed on 2026-12-03 from the saved logs: a vic-geth miner bug, not a harness
problem. Not fixed. A stall needs two things at once:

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

## Next Steps

1. Merge vic-geth PR #149, rebuild with `bun run build` from `../vic-geth`, and rerun CON-1 once on
   the merged commit.
2. Run `bun test tests/smoke` 5 times in a row with no retries to close Milestone 1.
3. Continue Milestone 2 (CON-2..CON-5, CON-8, CON-10).
4. Merge vic-geth PR #150, then rerun EXE-7 once on the merged commit.
5. Once vic-geth fixes the miner's VRC25 fee handling, run EXE-8 on it (5 in a row) and do its
   can-fail check.

## Open Questions

See [SPEC §11](../spec/README.md#11-open-questions): legacy trading and lending coverage, the `--vicdevnet` flag, and what `prometheusBlock` changes.
