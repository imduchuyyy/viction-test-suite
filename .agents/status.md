# Status

Last updated: 2026-12-07. Suite commit `a161e79` (`main`) plus uncommitted CON-1. The binaries in
`.run/bin/` are built from vic-geth PR #149 (`5b88a38`, from a temporary worktree that has since been
removed, so `vicGethPath` in `BUILD_INFO` no longer exists); the Milestone 1 results below are from `db7b322`.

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
| 3. Execution and RPC | Not started |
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
- In blocks 66-68 each creator included only its own block-sign transaction, which suggests these
  transactions may not reach other validators' pools. Not investigated.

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

## Next Steps

1. Merge vic-geth PR #149, rebuild with `bun run build` from `../vic-geth`, and rerun CON-1 once on
   the merged commit.
2. Run `bun test tests/smoke` 5 times in a row with no retries to close Milestone 1.
3. Continue Milestone 2 (CON-2..CON-5, CON-8, CON-10).

## Open Questions

See [SPEC §11](../spec/README.md#11-open-questions): legacy trading and lending coverage, the `--vicdevnet` flag, and what `prometheusBlock` changes.
