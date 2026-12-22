# Status

Last updated: 2026-12-21 (full suite run once on upstream `2100cdd`: every scenario passes except DAT-3
(bug D) and RPC-4 (sign tracing); see [Full Suite on `2100cdd`](#full-suite-on-2100cdd-2026-12-21)).
`.run/bin/` now holds a clean build of upstream `posv-v1.10.7` at `2100cdd` (`BUILD_INFO`: commit
`2100cdd673386d5d32b5ed0ce1a7a9625c51a2af`, `dirty: false`, built with `VIC_GETH_PATH=../vic-geth-upstream`).
`2100cdd` has the same code as `43bd785`: upstream merged PR #193 and then reverted it (#205). `43bd785` adds
PRs #153, #195, #197, #198, #199, #202 and #203 to `7ac322f`; `e30b8a2` is the same without #203. Sections not named after a build record `7ac322f` (`7ac322ff787cf7afb3e84712d53edefbde558fee`, PRs #142,
#143, #146-#152; PR #152 fixed blocker 1) unless a row says otherwise.
Older sections below record earlier builds and are kept as history.

## Summary

Milestones 3 and 4 are written: every scenario in them has a test, one or more runs on `7ac322f`, and a
can-fail check. Milestone 5 is written: CON-6, CON-7, CON-11, EXE-4, EXE-5 and RPC-5 each pass at least one
run on `7ac322f` and have a can-fail check (see [Milestone 5 Results](#milestone-5-results-on-7ac322f)). On `7ac322f` every written scenario passes at least once except those blocked by vic-geth
bugs: CON-5 (blocker 5), DAT-1 and DAT-4 (blocker 3), DAT-3 (bug D), RPC-1 (bugs A, B), RPC-4 (sign
tracing; passes on PR #193). EXE-1 fails now and then on bug G. The final 5-in-a-row round on `7ac322f`
(2026-12-15): smoke and execution pass 5 of 5; consensus, data and rpc fail, on known blockers and bugs, a
test-oracle bug in `turnOf` (CON-2, fixed 2026-12-18) and two failures not yet diagnosed (CON-1 once, CON-8 once). See
[Final Round](#final-round-on-7ac322f-2026-12-15). See
[2026-12-14 Results](#2026-12-14-results-on-7ac322f) and [Current Blockers](#current-blockers).

## Milestones ([SPEC §10](../spec/README.md#10-milestones))

| Milestone | State |
|-----------|-------|
| 1. Smoke | Built; passes on `7ac322f` (3 of 4 runs; the failure was a harness hang, since reverted); 5 in a row not run |
| 2. Consensus core | Written; on `7ac322f` all pass one run except CON-5 "keeps signing" (blocker 5); CON-10 failed once on blocker 2 and passed after the startup link repair |
| 3. Execution and RPC | Written (EXE-1..3, EXE-6..8, RPC-1..4); fails: RPC-1 (bugs A, B), RPC-4 (passes on PR #193), EXE-1 intermittently (bug G) |
| 4. Data | Written (DAT-1..5, CON-9); DAT-2, DAT-5, CON-9 pass; DAT-1, DAT-4 fail on blocker 3; DAT-3 on bug D |
| 5. Extended | Written (CON-6, CON-7, CON-11, EXE-4, EXE-5, RPC-5); each passes 1+ run on `7ac322f`, can-fail checks done; 5 in a row not run |

## Milestone 1 Definition of Done ([SPEC §9](../spec/README.md#9-definition-of-done))

| Item | State | Evidence |
|------|-------|----------|
| `bun run build` produces `geth` and `evm` | Done | `.run/bin/geth`, `.run/bin/evm`, `.run/bin/BUILD_INFO` (clean build of `db7b322`) |
| Genesis accepted, 3 validators, system contracts, same hash every run | Done | Every saved run reports genesis `0xe4dcbc01...20aaa`; SMK-1 checks the contracts |
| `bun run up` / `bun run down`, no geth left behind | Implemented; not rechecked on 2026-12-03 | No geth processes were running on 2026-12-03 |
| SMK-1..6 pass 5 times in a row | Not met | Not run on `7ac322f`; see [2026-12-14 Results](#2026-12-14-results-on-7ac322f) |
| §6 invariants run during smoke | Done | `InvariantMonitor` in `tests/smoke/smoke.test.ts` |
| README covers prerequisites, commands, debugging | Done | `README.md` |

## Results from 2026-12-01 (history)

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

## 2026-12-14 Results on `7ac322f`

One network at a time, with `VIC_GETH_PATH=../vic-geth-upstream`; outputs in `.run/<id>-up7ac322f-<n>.out`.

| Scenario | Result | Evidence |
|----------|--------|----------|
| smoke | 3 of 4 pass; the failure was a 300 s `startNetwork` hang with an `admin_addPeer` nudge (reverted) | `smoke-up7ac322f-{1,m4,4,5}.out` |
| CON-1..4, CON-8, CON-12, CON-13, EXE-2, EXE-3, EXE-7, EXE-8 | 1 pass each | `*-up7ac322f-1.out` |
| CON-5 | fails "keeps signing": blocker 5 | `run-2026-12-14T03-34-35-389Z` |
| CON-10 | failed on blocker 2; passed after the link repair | `run-2026-12-14T03-53-24-178Z`, `run-2026-12-14T07-03-34-880Z` |
| CON-9 | 2 of 3 pass; the failure was a slow startup (the majority reached gap block 25 and stalled); a setup check now names that case | `run-2026-12-14T06-47-16-407Z` |
| EXE-1 | 3 of 4 pass since the spec fix; one failure on bug G | `run-2026-12-14T04-57-47-725Z` |
| EXE-6, RPC-2, RPC-3, DAT-5 | 1 pass each | `exe6-up7ac322f-1.out`, `rpc2-`, `rpc3-`, `dat5-up7ac322f-m4.out` |
| DAT-2 | 3 pass | `dat2-up7ac322f-{4,5,6}.out` |
| RPC-1 | fails on bugs A and B (C is logged, not asserted) | `run-2026-12-14T04-12-32-845Z` |
| RPC-4 | fails on `7ac322f` (36 sign-transaction trace errors); passes on PR #193 (`da7ef42`) | `rpc4-up7ac322f-5.out`, `rpc4-pr193-1.out` |
| DAT-1 | fails: blocker 3 (late-0 logged "Waiting for gap block" 95 times) | `run-2026-12-14T04-35-00-538Z` |
| DAT-3 | fails: bug D | `run-2026-12-14T07-45-45-552Z` |
| DAT-4 | fails: blocker 3 (3 runs); one run also stalled at 72 (bug F) | `run-2026-12-14T04-46-24-188Z`, `run-2026-12-14T07-41-02-491Z` |

Can-fail checks (one deliberate break each, in a throwaway copy of the tree; each run failed, the break was
then discarded): EXE-1 (sign `gasUsed` 0 → 1), EXE-6 (validator reward percent + 1), RPC-1 (pair offset + 1),
RPC-2 (trie key off by one), RPC-3 (sign logs per transaction 1 → 2), RPC-4 on PR #193 (traced gas + 1),
CON-9 (block hash compared at b + 1), DAT-2 (recorded balance + 1), DAT-5 (archive error check inverted).
Outputs: `.run/<id>-canfail.out`, `.run/rpc4-pr193-canfail.out`. DAT-1, DAT-3 and DAT-4 cannot be checked
this way until their blockers are fixed.

Harness changes on 2026-12-14:

- Startup link repair: all nodes are spawned at once, and a later node's first static dial sometimes reaches
  an earlier node a few ms before its P2P listener is up ("connect: connection refused"; trace log in
  `run-2026-12-14T06-52-07-303Z`). geth waits 35 s to redial, and `admin_addPeer` from the dialer cannot
  override it. After 2 s, `waitReady` now has the earlier node dial each missing link; `startNetwork` takes
  6-7 s instead of up to 40 s. This is the startup race behind blocker 6 and blocker 2's exposure; blocker 2
  itself is unaffected (validator-0 seals block 1 before any repair).
- Late nodes (`profiles/late.json`), `killNode`, `partition`/`heal`, `geth export`/`import` and
  `canonicalHash` helpers, invariant monitor `exclude`/`include`, per-call RPC timeouts in the readiness wait.

Not done: genesis generation reads the chainspec from `VIC_GETH_PATH` (`src/genesis/index.ts:58`), not from
the `vicGethPath` recorded in `.run/bin/BUILD_INFO`; a run without `VIC_GETH_PATH` set uses `../vic-geth`'s
chainspec with binaries built from another checkout, and nothing warns about it. Some go-ethereum trie
vectors are not in `tests/unit/trie.test.ts`.

## Milestone 5 Results on `7ac322f`

One network at a time, `VIC_GETH_PATH=../vic-geth-upstream`; outputs in `.run/<id>-up7ac322f-<n>.out`.
Can-fail checks ran in a throwaway copy of the tree (`.run/<id>-canfail.out`), one break each unless noted.

| Scenario | Result | Can-fail check |
|----------|--------|----------------|
| CON-6 | Pass, both cases (`con6-up7ac322f-3`). Case B first stalled at checkpoint 60 (`run-2026-12-14T08-39-12-820Z`): the penalized X sealed block 60 but cannot be attested, and with Y not mining the next creator was two hops out of turn (40 s); Y now restarts at block 59 (agreed) | Default rule counting the wrong blocks: everyone penalized at 60 and 90 |
| CON-7 | Pass, planted (`con7-up7ac322f-2p`) and windows (`-1`); the first planted run failed on the test's own validator-order assumption (fixed) | Windows case, shuffle seed + 1: NewAttestors differ at 60, 90, 120 |
| EXE-4 | Pass (`exe4-up7ac322f-1`) | Sponsorship `>` → `>=`: step 7a reported as sponsored |
| EXE-5 | Pass (`exe5-up7ac322f-2`); the first run never started (blocker 2, `run-2026-12-14T09-28-48-261Z`: validator-0 committed block 1 0.65 s after P2P start, before any peer) | Short holder given minFee + v: caught by the setup pre-check; with the pre-check skipped for that case (two edits), criterion 3 reports the transaction mined on every node |
| CON-11 | Pass (`con11-up7ac322f-2`, and `-3` with timer traffic); the first run failed on a test bug (`map(getAddress)` passed the index as chainId) | Pre-TIP2019 reward counting sign blocks only: criteria 1, 2 and the supply invariant fail. An earlier attempt stopped at a traffic precondition (block 160 empty): per-head traffic cannot fill every block, because a validator builds n + 1 the moment it imports n; CON-11 now sends on a 1 s timer (agreed) |
| RPC-5 | Pass (`rpc5-up7ac322f-4`) after two test fixes for upstream geth 1.10.7 GraphQL input quirks: `Long` variables must be decimal strings (a JSON number decodes as float64, refused), and `FilterCriteria.fromBlock/toBlock` must be 0x-hex (`*hexutil.Uint64` behind a `Long` schema type) | JSON-RPC block n − 1: criteria 2-5 fail |
| EXE-8, EXE-3, CON-3 | Rerun after the shared fee-code change: pass (`*-up7ac322f-m5`) | — |

Shared-code changes (every network test): the supply invariant subtracts the unused gas burned between Atlas
and AtlasRefresh (no RPC cost on existing profiles, where AtlasRefresh is at 0); the reward oracle models
pre-TIP2019 counting; the pair oracle takes a TIPRandomize flag (default on); the fee recipient uses exclusive
TIPGasPrice and the VRC25 fee model when registry code is deployed. A fresh-subagent review of the diff found
no oracle that disagrees with vic-geth; its test findings were fixed (CON-7 revert check now includes
checkpoint blocks and uses the `src/chain/` phase helpers; RPC-5 no longer swallows GraphQL errors; CON-11's
traffic end comes from `prometheusBlock`).

Observed, not asserted: a validator penalized at checkpoint C still seals block C when in turn, but no one can
attest it (C's attestor comes from C's new list), which costs an out-of-turn wait at every such checkpoint.

## Final Round on `7ac322f` (2026-12-15)

One round, every tier 5 times in a row, no retries, one network at a time, on AC power with the lid open
until about 17:17. Summary: `.run/final-m5b-summary.txt`; outputs `.run/final-m5b-<tier>-<n>.out`. The
script marks a run `SLEPT` when the power log shows a system sleep during it. An earlier attempt
(`.run/final-m5-*`, 2026-12-14) is void: the Mac slept on battery with the lid closed from 17:38.

| Tier | Result | Failures |
|---|---|---|
| smoke | 5 of 5 | none |
| consensus | 0 of 5 | CON-5 5/5 (blocker 5); CON-2 5/5 (test-oracle bug below); blocker 2 4 times (CON-6 A run 1, CON-7 planted runs 2 and 3, CON-12 run 2, CON-1 run 5); CON-1 run 4 and CON-8 run 4 not yet diagnosed (below) |
| execution | 5 of 5 | none |
| data | 0 of 5 | runs 1 and 4: only DAT-1, DAT-4 (blocker 3) and DAT-3 (bug D: `invalid block 95: extra-data too long: 97 > 32`). Runs 2, 3, 5 are `SLEPT` (lid closed on battery from 17:17) and say nothing about vic-geth; run 2 left its geth running, which run 3's start killed |
| rpc | 0 of 5 | RPC-1 5/5 (bugs A, B), RPC-4 5/5 (sign tracing, PR #193); RPC-2, RPC-3, RPC-5 pass 5/5 |

Milestone 5 scenarios in this round: CON-11, EXE-4, EXE-5, RPC-5 pass 5 of 5; CON-6 4 of 5 and CON-7 planted
3 of 5, every failure blocker 2 (the chain never left block 0; validator-0 began block 1 0.4-0.45 s after
P2P start and never sealed it: `run-2026-12-15T03-40-41-227Z`, `run-2026-12-15T04-40-35-184Z`,
`run-2026-12-15T05-52-05-315Z`); CON-6 B and CON-7 windows pass 5 of 5.

**CON-2 test-oracle bug (5/5).** `turnOf` (`src/oracle/turn.ts`) throws "0x90F7… is not among the
validators" when the validator removed at checkpoint 30 created block 30. vic-geth's `IsMyTurn`
(`consensus/posv/posv_extend.go:173`) uses `common.IndexOf`, which gives -1 for a parent creator not in the
list. Not a vic-geth bug. Fixed 2026-12-18: `turnOf` and `expectedTurn` take -1 for a parent creator not in
the list, so the first validator is in turn (an unknown block creator still throws); unit test in
`tests/unit/turn.test.ts` failed before the fix. CON-2 then passed 3 of 3 runs (`.run/con2-turnfix-{1,2,3}.out`,
`run-2026-12-18T02-43-48-496Z`, `run-2026-12-18T02-46-04-803Z`, `run-2026-12-18T02-47-52-111Z`); in each, the
removed validator-2 built block 30 and validator-1, first in the new list, built block 31 in turn. The
consensus tier has not been rerun.

**CON-1 run 4, not yet diagnosed** (`run-2026-12-15T07-37-09-439Z`): "block 2: 10s after its parent,
expected 2..7s". validator-1 peered with validator-0 at 14:37:12.406; validator-0 sealed block 1 at about
14:37:12.80 (validator-2 imported it at 12.804); validator-1 got block 1 only at 14:37:22.409, by
"Block synchronisation started" (the 10 s sync cycle), not by propagation, and built block 2 at once.

**CON-8 run 4, not yet diagnosed** (`run-2026-12-15T07-41-59-123Z`): the chain stopped at block 4 with
validator-2 stopped by the test at 14:42:06. validator-1 imported block 4 (by validator-0) and logged
"Commit new mining work number=5" at 14:42:08.004, then nothing until shutdown at 14:43:49. validator-0
waited out of turn and at 14:42:30.018 logged "Signed recently, must wait for others ... number=5
recentBlock=4 recentsLimit=2 signers=3". Possibly block 5 needed the stopped validator-2 as attestor; not
checked.

## Full Pass on `7ac322f` (2026-12-18)

One pass of every tier, no retries, one network at a time, under `caffeinate -i`, 09:51-11:42; the power
log shows no sleep. Summary: `.run/full-1218-summary.txt`; outputs `.run/full-1218-<tier>.out`. Typecheck clean.

| Tier | Result | Failures |
|---|---|---|
| unit | 106 pass | none |
| smoke | 7 pass | none |
| consensus | 32 pass, 1 fail | CON-5 "keeps signing" (blocker 5: `comebackSigners` lacks the penalized validator). CON-2 passes after the oracle fix; blocker 2 did not occur in this pass |
| execution | 25 pass | none |
| data | 7 pass, 3 fail | DAT-3 (bug D: `invalid block 95: extra-data too long: 97 > 32`); DAT-1 and DAT-4 (blocker 3: "Waiting for gap block") |
| rpc | 8 pass, 2 fail | RPC-1 (bug A: equal-cap candidates reversed at 0 and 60; bug B: `posv_getSigner("latest")` "header is nil"; bug C logged); RPC-4 (native sign transactions traced through the EVM, PR #193) |

## Rerun on `e30b8a2` (2026-12-21)

One run each, no retries, one network at a time, under `caffeinate -i`; outputs `.run/<id>-e30b8a2-1.out`;
no geth left running afterwards. Typecheck and unit tests were not affected (no suite change).

| Scenario | Result | Time | Run dir |
|---|---|---|---|
| CON-5 | 4 pass, 0 fail (both cases and their invariants); first pass of "keeps signing" on any build | 979 s | `run-2026-12-21T03-26-35-241Z`, `run-2026-12-21T03-34-54-884Z` |
| DAT-1 | 2 pass, 0 fail | 220 s | `run-2026-12-21T03-42-54-832Z` |
| DAT-4 | 2 pass, 0 fail | 185 s | `run-2026-12-21T03-46-34-867Z` |

Read as: PR #153 (txpool accepts penalized elected validators as signers) fixes blocker 5, and PR #202
(checkpoints validated at import, not in header verification) fixes blocker 3. One pass each, so not yet
confirmed: 5 in a row not run, and the rest of the suite not rerun on this build.

Then on `43bd785` (`e30b8a2` + PR #203, which fixes bugs B and C in `posv_getSigner`), one run each, outputs
`.run/<id>-43bd785-1.out`, no geth left running:

| Scenario | Result | Run dir |
|---|---|---|
| RPC-1 | fails, 16 mismatches, all bug A (equal-cap candidates reversed at 0 and 60, full and archive). Bug B gone: `posv_getSigner("latest")` matches the head's creator. Bug C gone: `posv_getSigner()` and `(null)` return `0x7099…` instead of crashing | `run-2026-12-21T04-16-41-536Z` |
| RPC-4 | fails, 36 errors: 18 native sign transactions traced through the EVM (PR #193 not merged; it conflicts with PR #202 in `core/state_processor_viction.go`) | `run-2026-12-21T04-20-07-871Z` |

Bug A is not a vic-geth bug to fix: the election uses the same order (`consensus/posv/verifier.go:350`) and
legacy `victionchain` sorts the same way (`core/blockchain.go:2583-2589`); see
[rpc-1-rpc-4-report.md](rpc-1-rpc-4-report.md). Decided with the user 2026-12-21: RPC-1 no longer asserts
the order among equal caps (see bug A below). With that change RPC-1 passes on `43bd785`: 2 pass, 0 fail, 204 s,
`run-2026-12-21T04-26-31-847Z` (`.run/rpc-1-43bd785-ties-1.out`). Can-fail check: the first ranked cap + 1
fails all 16 `getValidators` checks (`run-2026-12-21T04-29-55-675Z`, `.run/rpc-1-43bd785-canfail-ties.out`);
the break was then reverted.

## Full Suite on `2100cdd` (2026-12-21)

Upstream `posv-v1.10.7` at `2100cdd` (same code as `43bd785`; PR #193 merged then reverted by #205). One run
of every tier, no retries, one network at a time; outputs `.run/full-2100cdd-<tier>.out`; no geth left
running afterwards. `bun run typecheck` clean; `bun test tests/unit` 109 pass, 0 fail.

| Tier | Result | Time | Notes |
|---|---|---|---|
| smoke | 7 pass, 0 fail | 146 s | `run-2026-12-21T09-11-08-924Z` |
| consensus | 33 pass, 0 fail (13 files) | 3879 s | includes CON-1, CON-5, CON-8, which failed in the [Final Round](#final-round-on-7ac322f-2026-12-15) |
| execution | 25 pass, 0 fail (8 files) | 680 s | |
| data | 9 pass, 1 fail | 1146 s | DAT-3 fails on bug D (`invalid block 95: extra-data too long: 97 > 32`, `run-2026-12-21T12-34-49-168Z`); DAT-1, DAT-4 pass (blocker 3 fixed) |
| rpc | 9 pass, 1 fail | 534 s | RPC-4 fails, 36 errors: 18 native sign txs traced through the EVM (gas 111158 / 81158 vs receipt 0, 310 steps), `run-2026-12-21T12-53-55-993Z`; RPC-1 passes |

The first data and rpc runs (`.run/full-2100cdd-{data,rpc}.out`) are `SLEPT`: the Mac went into clamshell
sleep on battery at 17:31:41 and stayed asleep until 19:31:11 (`pmset -g log`), so nodes stalled ("head
stuck"), failed to peer, or stopped answering. They say nothing about vic-geth. data and rpc were rerun
awake on AC power under `caffeinate -is` (`.run/full-2100cdd-{data,rpc}-rerun.out`); the table shows the reruns.

One run each, so nothing here is 5 in a row yet.

## Current Blockers

All are vic-geth bugs. On `7ac322f`: blocker 1 is fixed (PR #152), blocker 4 is fixed (PR #151),
blockers 2, 3, 5 and 6 are still open, and bugs A-G below are new. On `e30b8a2` (2026-12-21), blockers 3
and 5 look fixed (one passing run each; see [Rerun on `e30b8a2`](#rerun-on-e30b8a2-2026-12-21)). Native sign-transaction tracing is
fixed by PR #193 (open). Blocker 6's trigger (the startup dial race) no longer happens in suite runs since
the link repair; the vic-geth behaviour behind it is unchanged.

### New on 2026-12-14 (on `7ac322f`)

### A. `posv_getValidators` / `posvdebug_getValidators` reverse candidates with equal caps

- Where: `internal/victionapi/validator.go:91-94` and `eth/api_posv.go:500-504` call `sort.SliceStable(...,
  func(i, j) bool { return a[i].Capacity.Cmp(a[j].Capacity) >= 0 })`. `>=` is not a strict ordering, so
  with equal caps `less(i, j)` and `less(j, i)` are both true; the insertion sort inside SliceStable then
  moves each tied element in front of the others, which reverses them. The method reports
  `sortType: "stable"` (Atlas), but it does not keep the order of tied entries.
- Impact: with more tied candidates than `validatorMaxCount`, this order decides who is cut. Every vic-geth
  node computes the same order, so it does not fork the network, but it is not what "stable" implies,
  and an alternative implementation that sorts correctly would elect a different set.
- Evidence: RPC-1, `.run/rpc1-up7ac322f-1.out`, `run-2026-12-14T04-12-32-845Z`. Genesis candidates in
  contract order `0x7099…, 0x3C44…, 0x90F7…`, all with cap 50000 VIC. `posv_getValidators(0)` and `(60)`
  return `0x90F7…, 0x3C44…, 0x7099…` on the full and archive nodes.
- ~~Fix: use `> 0` (strict) in both comparators~~ Withdrawn 2026-12-21: consensus does depend on this order.
  The election calls the same function (`consensus/posv/verifier.go:350` → `PosvGetValidators` →
  `victionapi.GetValidators`), and legacy `victionchain` v2.5.0 sorts the same way
  (`core/blockchain.go:2583-2589`), so a strict comparator would fork vic-geth from the existing chain.
- Decided with the user 2026-12-21: not a vic-geth bug, not to be fixed. RPC-1 no longer asserts the order
  among equal caps (`rankingMismatch` in `src/oracle/validators.ts`; RPC-1 spec, Decided behaviour).

### B. `posv_getSigner("latest")` returns `header is nil`

Fixed by PR #203 (`43bd785`); RPC-1 confirms it (2026-12-21).

- Where: `consensus/posv/api.go:134-135`. `latest` decodes as `rpc.LatestBlockNumber` (−1) and is looked
  up as `GetHeaderByNumber(uint64(-1))`, so the header is nil. `posv_getSigners("latest")` handles it
  (`api.go:69-70`).
- Evidence: RPC-1, `run-2026-12-14T04-12-32-845Z`: `posv_getSigner("latest"): Error: posv_getSigner: header is nil`.

### C. `posv_getSigner()` / `posv_getSigner(null)` panics in the handler

Fixed by PR #203 (`43bd785`); RPC-1 logs the head's creator for both (2026-12-21).

- Where: `consensus/posv/api.go:126-128`. With no argument, `rlpOrBlockNr` is a nil pointer and `.RLP` is
  dereferenced. The RPC layer recovers (`rpc/service.go:200`); the node stays up.
- Evidence: `run-2026-12-14T04-12-32-845Z/full.log` at `11:15:45.052`:
  `ERROR RPC method posv_getSigner crashed: runtime error: invalid memory address or nil pointer dereference`.
- Upstream clique has the same pattern.

### D. `geth import` cannot import a PoSV chain

- Where: `cmd/utils/flags.go:1903-1915` (`MakeChain`). The function builds a clique engine if the config
  has `Clique` and an ethash engine otherwise, never PoSV. `geth import` therefore validates PoSV blocks
  with ethash rules.
- Evidence: DAT-3, `.run/dat3-up7ac322f-m4.out`, `run-2026-12-14T04-43-08-697Z`. The node exported 0..95
  from the archive node's datadir, then ran
  `geth --datadir <run>/late-0 import <run>/export.rlp`. The log shows
  `Disk storage enabled for ethash caches`, then BAD BLOCK at block 1
  `extra-data too long: 97 > 32`, then `Import error: invalid block 95`, and the process exits with code 1.
- Other `MakeChain` users (`geth dump`, `snapshot`, …) probably have the same problem. This was not checked.

### E. Any zero-price call to a token whose registry capacity is low gets mined for free

- Found by reading the source (the EXE-5 draft); not yet run on a network.
- The txpool admits a zero-price call to a registered token when its capacity is merely above 0
  (`core/tx_pool_posv.go:56-63`). Execution sponsors the call only when capacity is above
  gasLimit × `VRC25GasPrice` (`core/state_transition_viction.go:51-53`). Otherwise it falls back to
  normal gas buying at the transaction's own price, which is 0. So with capacity ≤ gasLimit × P, nobody
  pays.

### F. Possible: the chain stops after a non-validator peer is rewound and reconnected

- DAT-4, `run-2026-12-14T04-46-24-188Z`. Times are local:
  - 11:48:46.006: validator-0 (in turn) committed work for block 71.
  - 11:48:46.6: the full node was disconnected from all peers, rewound with `debug_setHead(57)`, and
    reconnected at 11:48:46.624.
  - No peer ever received validator-0's block 71. validator-1 made 71 out of turn at 11:48:58, and
    validator-2 made 72.
  - At block 73, validator-0 (11:49:00.507, in turn) and validator-2 (11:49:12, out of turn) both logged
    `Commit new mining work` and nothing else. validator-1 logged `Signed recently, must wait for others`.
  - The head stayed at 72 until the run stopped at 11:50:47. The invariant monitor reported
    `liveness: head stuck at 72`.
- No error was logged. vic-geth does not log seals at this verbosity. It did not reproduce in the second
  DAT-4 run (`run-2026-12-14T05-00-34-350Z`, invariants clean), so it is intermittent (1 of 2).

### G. A validator's special transactions can skip a nonce, so a sign transaction misses its window

- Where: `internal/victionapi/common.go:143-152` (`NextNonce`). It returns the head state's nonce plus
  `len(txPool.Pending()[addr])`. Right after a block includes one of the validator's transactions, the
  pool can still list that transaction as pending, so the result is one too high. The next special
  transaction then sits in the queue behind a nonce gap until later transactions fill it.
- Legacy took the nonce from the pool's own pending state: `victionchain/contracts/utils.go:87`,
  `pool.State().GetNonce`.
- Evidence: EXE-1, `.run/exe1-up7ac322f-3.out`, `run-2026-12-14T04-57-47-725Z`, `validator-0.log`.
  - `[SignBlock]` / `[RandomNumber] Submitted transaction` nonces, in order:
    0 (11:58:00), 1, 2, 3 (randomize), **5** (11:58:30), 4 (randomize), **8** (11:58:40, sign for
    block 25), 6 (11:58:50), 7 (11:59:00).
  - The sign transaction for block 25 had to wait for nonces 6 and 7, so it was not mined by block 35.
    EXE-1 reports: `validator 0x7099… has no mined sign(25, …) in 1..35`.
- Impact: late or missing block signatures cost the validator rewards. If it happens often enough,
  the validator could fall below the signing threshold and be penalized.

### Blockers from earlier builds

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
secrets, possibly related to PR #142, now merged). Legacy Viction (`victionchain` v2.5.0) attests a self-paired
block in the creator: its `Seal` sets `header.Validator = sighash` when `m2 == signer`
(`consensus/posv/posv.go:1058-1064`), and its miner then writes the block itself (`miner/worker.go:351-380`).

Fix: vic-geth PR #152 (draft, branch `imduchuyyy:v1.10.7-fix-posv-self-attest`, head `93ed2a0` since
2026-12-10; first commit `ddbdd623b`, CI passed on it). `Seal` adds the attestor signature when the creator is its own assigned attestor, and the handler
imports such a mined block through the node's own fetcher (origin `self`), so `UpdateValidators` and the
block-sign and randomize transactions run as for a propagated block. Correction to the description above:
the fetcher's M2 path does let a creator attest its own block, but only when gossip brings the block back.
Results on the PR build (`.run/self-attest-v2.patch` on `3d79a29`, outputs `.run/*-selfattest2-1.out`,
no sleep): CON-3, CON-4, CON-2 and smoke passed; CON-5 "stops signing" passed and "keeps signing" failed on
blocker 5. Every run imported 6-53 self-attested blocks (`Importing propagated block peer=self`), with no
`invalid attestor` or bad blocks. An earlier version that wrote the block in the miner (`.run/self-attest-v1.patch`)
passed CON-3 and CON-4 (`*-selfattest-1.out`) but skipped `UpdateValidators` at gap blocks; dropped.
The second commit, `93ed2a0`, logs a warning when the node's own self-attested block fails verification (the
fetcher's drop-peer call for origin `self` did nothing before) and sets the block's `ReceivedAt` for the fetcher's
propagation metrics; no consensus change. On 2026-12-10 the PR passed every scenario but CON-5 "keeps signing"
(blocker 5) on the current `posv-v1.10.7`; see [PR #152 Results](#pr-152-results). Blocker 1 is fixed once PR #152
is merged.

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

### 6. Sparse peering at startup forks the chain; the reconnect causes a reorg burst

Found in `exe2-final-5` (`run-2026-12-09T08-11-59-063Z`, `70dd31c` + PR #152 patch); diagnosed on 2026-12-09.
Node IDs by static-dial port: `ac7f` validator-0, `13ed` validator-1, `7884` validator-2, `90b1` full, `859b` archive.

What happened (all before the test began; `startNetwork` returned when every node had 4 peers, at 15:12:37.1,
and the test sent its first transaction at 15:12:37.274):

1. From 15:12:02 to 15:12:37 the network was only partly connected: validator-0's only peer was validator-2, and
   validator-2 had no link to the full or archive node. The missing links were exactly the static dials of nodes
   that started before validator-0 (P2P up at 15:12:02.110) and validator-2 (02.119): validator-1 (02.088), full and
   archive (02.103). All of them formed at 15:12:37, after the redial backoff. Same startup race as blocker 2. The
   failed dials are not logged at this verbosity; this is inferred from the timing and the missing links.
2. The validators mine from the start, so blocks 1-5 were made on that sparse network. Two vic-geth properties
   then decide where a block goes:
   - A PoSV miner never writes its own sealed block (`miner/worker.go:617-619` posts `NewMinedBlockEvent` and
     `continue`s); it relies on a peer sending the block back, and geth never sends a block back to the peer it came
     from (`peer.markBlock`, `eth/protocols/eth/handlers.go:283`).
   - So `BroadcastBlock(block, false)` announces nothing: it only announces blocks the node has
     (`h.chain.HasBlock`, `eth/handler.go:464`). A mined block reaches floor(√peers) peers (`eth/handler.go:455`);
     with 1-2 peers that is one node.
   First-epoch blocks need no attestor signature, so attestation plays no part here.
3. Block 3: validator-2 (in turn, peers validator-0 and validator-1) sealed `41f371` around 15:12:06; it went to
   validator-0 only, which could not import it because it lacked block 2. Block 2's parent was validator-0's own
   block 1, which it never stored; it got blocks 1-2 only by a downloader sync at 15:12:12. No other node ever got
   `41f371`. At 15:12:15 validator-0 sealed an out-of-turn block 3 `394c1e`; validator-2 imported it and relayed
   it to everyone else, but validator-0 itself never stored it. At 15:12:17 validator-0 imported the only block 3 it
   could, `41f371`, and from then on every block built on `394c1e` was an unknown parent to it (`cd4775` at 17.205).
4. Stall: validator-1 sealed block 4 `cd4775`, then had to sync to get its own block back (19.002). Validator-2
   sealed block 5 `63e9c4` (√2 = 1 recipient: validator-1, where it sat in the fetcher queue until 15:12:37); the
   full and archive nodes never got it. Validator-1 could not seal block 5 (`Signed recently ... recentBlock=4
   recentsLimit=2`), and validator-0 was on its `41f371` fork. No node could extend the chain until the links formed.
5. Burst: at 15:12:37 the links formed. Validator-0 synced onto `394c1e`/`cd4775`, and several validators, whose
   out-of-turn waits had long expired, sealed at once: two block-5s (`63e9c4`, `c67981`), two block-6s (`38a8fb`,
   `702f26`), two block-7s (`30f376`, `32a03c`), and more up to block 9. Nodes reorged to the heaviest branch as
   blocks arrived, up to 5 deep (27 reorgs across nodes), until 15:12:45. The monitor caught validator-0 on another
   branch at blocks 6 and 7.

Why it is rare: the first dials must lose the race to the listeners, and the resulting topology must leave a
validator with very few peers. Of the other 25 runs of 2026-12-09, two had 1-block reorgs and none went deeper.

Not verified: how legacy Viction's miner hands off its own block (whether it stores it before broadcasting), and
whether plain `70dd31c` behaves the same (the PR #152 patch only changes self-attested blocks, which need attestation
and so cannot occur in the first epoch; no `peer=self` import appears in this run).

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
    a vic-geth build that fixes the miner. `expectedTokenFee` is covered by unit tests only. Update
    2026-12-10: the passing path ran once on `726359e` (PR #151 merged) + PR #152 and passed
    (`.run/exe8-pr152-726359e-1.out`, see [PR #152 Results](#pr-152-results)); 5 in a row and the can-fail
    check are still open.
  - The importers' post-state was not read (they rejected the block); the token fee as the only
    difference is inferred from the code path, the identical miner roots, and the pending state.
  - The creators never stored their sealed blocks (read by hash: `header for hash not found`), so
    the miner's state was read from the pending block.

## EXE-2 and EXE-3: Txpool and Ethereum Compatibility

Added on 2026-12-09. Specs filled in with the user's agreement; both run on the `default` profile. New:
`src/oracle/gas.ts` (intrinsic gas, code deposit, `eip2028Active`), `src/oracle/bloom.ts` (log bloom),
`src/client/txs.ts` (sign, send raw, nonce at a block, `txpool_content`), unit tests `tests/unit/gas.test.ts` and
`tests/unit/bloom.test.ts` (the bloom matches go-ethereum's `TestBloomExtensively` vector). Harness change: the archive
node runs with `--rpc.allow-unprotected-txs` (EXE-3 sends a pre-EIP-155 transaction through it); smoke passed once
after it (`.run/smoke-exe23-1.out`, 7 pass 0 fail).

Findings while writing them (not bugs; the first expectations were wrong):

- EIP-2028 is off on Viction chains until Prometheus: `ChainConfig.IsEIP2028` (vic-geth `params/config.go`, commit
  `612ecb26a`) returns `IsPrometheus` when the chain config has a `viction` section, so with `prometheusBlock` unset a
  non-zero calldata byte costs 68, not 16, although Istanbul is at 0. This partly answers the SPEC §11 question on
  `prometheusBlock`. A profile with Prometheus active would cover the 16-gas side; not written.
- An EIP-2930 transaction before Berlin is refused with `invalid sender`, not `transaction type not supported`:
  upstream geth 1.10's `TxPool.addTxs` recovers the sender with the pre-Berlin EIP-155 signer before `validateTx`.
- Only mining nodes raise their pool minimum to `miner.gasprice` (1 gwei); the full and archive nodes keep 1 wei, and
  RPC submissions are local, which skip the price check anyway. EXE-2 checks the underpriced case on the relay path.

Results (outputs `.run/<name>.out`, vic-geth `70dd31c` + PR #152 patch):

| Runs | Result |
|------|--------|
| `exe3-pr152-1` | 5 pass, 3 fail: the three wrong expectations above; fixed |
| `exe3-pr152-2` … `exe3-pr152-7` | 6 in a row passed (8 pass each) |
| `exe2-pr152-1` … `exe2-pr152-6` | 6 in a row passed (5 pass each) |
| `exe3-canfail` | Non-zero calldata byte 68 → 67 and each bloom bit shifted by one: the calldata, creation, and bloom tests failed (node 59020 gas vs oracle 58994; blooms differ); reverted byte for byte |
| `exe2-canfail` | Price bump 10 → 9 %: the replacement at the computed threshold was refused by the node and the gap test failed; reverted |
| Final round after review fixes: `exe3-final-1` … `-5` | 3 of 5. `-2` (`run-2026-12-09T07-47-49-258Z`) and `-3` (`run-2026-12-09T07-55-42-476Z`): blocker 2, validator-0 committed block 1 0.4-0.5 s after P2P start, first peer 35 s later, no block ever; every test then timed out |
| Final round: `exe2-final-1` … `-5` | 4 of 5. `-5` (`run-2026-12-09T08-11-59-063Z`): every scenario check passed, the invariants test failed on agreement at blocks 6 and 7 (see blocker 6) |

Review fixes (fresh-subagent review): the over-gas-limit transaction uses the genesis gas limit + 1 (the head's limit
raced the pool's asynchronous reset while the limit falls every block); the nonce-too-low check waits until the pool
drops the mined transaction; the underpriced check first sees the transaction arrive in the archive node's pool, so a
transaction that was never relayed cannot pass; nonces are read at fixed blocks; EXE-3 fails instead of skipping when
the block has no fee recipient and uses `rewardWindow` for its no-reward guard; EXE-2 checks the count of refused hashes.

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
| CON-13 | `con13-unfixed` | On `70dd31c` + PR #152 patch: failed as expected (blocker 7): both preconditions passed (`getSecret` read the seeded secret at blocks 0 and 29), then the chain stopped at 29. This is the can-fail check. On PR #142 (`1a85fa5`) + PR #152 patch: `con13-pr142-v2-2` … `-6` passed 5 in a row (`run-2026-12-09T09-08-05-087Z` … `run-2026-12-09T09-13-03-072Z`); every validator logged `Skipping randomize secret that cannot be decrypted`. `con13-pr142-v2-1` never started (blocker 2: validator-0 committed block 1 at 16:02:33 with no peers until 16:03:08). `con13-pr142-1` … `-5` passed the scenario but failed the invariants test, which did not wait for the monitor to reach the checkpoint; fixed, and a check that NewAttestors is a permutation of 0..n−1 was added, with its can-fail check (`con13-pr142-canfail`) |
| PR #152 build | `con3-selfattest2-1`, `con4-selfattest2-1`, `con5-selfattest2-1`, `con2-selfattest2-1`, `smoke-selfattest2-1` | CON-3, CON-4, CON-2, smoke passed; CON-5 "stops signing" passed, "keeps signing" failed on blocker 5. Not counted toward 5 in a row on `3d79a29` |
| PR #152 on `726359e` | `<id>-pr152-726359e-1`, `<id>-pr152c2-726359e-1` | Every scenario once; all passed except CON-5 "keeps signing" (blocker 5). See [PR #152 Results](#pr-152-results) |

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

## PR #152 Results

Run on 2026-12-10, one run of every scenario, on mains power with no system sleep (`pmset -g log`), with the
suite's uncommitted working tree as of that day. Outputs `.run/<id>-pr152-726359e-1.out` (first commit `ddbdd623b`
merged onto `726359e`, merge commit `ddfc306`) and `.run/<id>-pr152c2-726359e-1.out` (head `93ed2a0` merged onto
`726359e`, merge commit `3a89cac`). "Self" counts the `Importing propagated block peer=self` lines in all node
logs. No node log has `invalid attestor`, `Failed to attest`, `BAD BLOCK`, or the new
`Own self-attested block failed verification` warning.

| Scenario | Build | Run dir | Result | Self |
|----------|-------|---------|--------|------|
| CON-3 | `ddfc306` | `run-2026-12-10T03-10-47-568Z` | Passed (2 pass); the chain went past 32, where `con3-4` stalled; withdraws in blocks 35 and 37 | 6 |
| CON-4 | `ddfc306` | `run-2026-12-10T03-12-18-771Z` | Passed (2 pass) | 39 |
| CON-5 keeps signing | `ddfc306` | `run-2026-12-10T03-19-17-311Z` | Failed on blocker 5: checkpoint 150 penalized validator-1 again (`comebackSigners` lacks it); no stall | 106 (both cases) |
| CON-5 stops signing | `ddfc306` | `run-2026-12-10T03-27-16-135Z` | Passed | (above) |
| CON-10 | `ddfc306` | `run-2026-12-10T03-35-34-858Z` | Passed (2 pass) | 12 |
| CON-2 | `ddfc306` | `run-2026-12-10T03-38-01-963Z` | Passed (2 pass) | 15 |
| Smoke | `ddfc306` | `run-2026-12-10T03-40-49-804Z` | Passed (7 pass) | 12 |
| CON-1 | `ddfc306` | `run-2026-12-10T03-43-16-900Z` | Passed (2 pass) | 0 |
| CON-8 | `ddfc306` | `run-2026-12-10T03-46-02-851Z` | Passed (2 pass) | 12 |
| CON-12 | `ddfc306` | `run-2026-12-10T03-48-52-815Z` | Passed (2 pass) | 0 |
| CON-13 | `ddfc306` | `run-2026-12-10T03-49-56-754Z` | Passed (2 pass) | 0 |
| EXE-2 | `ddfc306` | `run-2026-12-10T03-51-05-835Z` | Passed (5 pass) | 3 |
| EXE-3 | `ddfc306` | `run-2026-12-10T03-52-34-684Z` | Passed (8 pass) | 3 |
| EXE-7 | `ddfc306` | `run-2026-12-10T03-54-04-130Z` | Passed (2 pass) | 0 |
| EXE-8 | `ddfc306` | `run-2026-12-10T03-55-13-940Z` | Passed (2 pass); first passing run of EXE-8 (PR #151 is in `726359e`) | 0 |
| Smoke | `3a89cac` | `run-2026-12-10T04-00-07-765Z` | Passed (7 pass) | 12 |
| CON-4 | `3a89cac` | `run-2026-12-10T04-02-34-781Z` | Passed (2 pass) | 39 |

One run each, so none counts toward 5 in a row. The scenarios with no self-attested import presumably end before
the first self-paired block after the first epoch; their heights were not checked.

## Next Steps

1. Run a full pass of every tier on `43bd785` (PRs #195, #197, #198 also change consensus), then CON-5,
   DAT-1 and DAT-4 5 in a row, and their can-fail checks on this build.
2. Rerun the consensus tier 5 in a row (about 6 h, on power, lid open); the CON-2 `turnOf` oracle bug is fixed.
3. Diagnose CON-1 run 4 and CON-8 run 4 from their logs.
4. The team: fix blocker 2 and bugs D-G (A is not a bug, B and C are fixed by PR #203); rebase and merge PR #193. Then rerun DAT-3, RPC-1, RPC-4 and their
   can-fail checks.

## Open Questions

See [SPEC §11](../spec/README.md#11-open-questions): legacy trading and lending coverage, the `--vicdevnet` flag, and what `prometheusBlock` changes.
