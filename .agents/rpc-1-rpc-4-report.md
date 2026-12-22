# RPC-1 and RPC-4 Failure Report

> **Update, 2026-12-21 on `43bd785`:**
> - **Bugs B and C** are fixed by PR #203. RPC-1 (`run-2026-12-21T04-16-41-536Z`) now fails only on bug A,
>   with 16 mismatches.
> - **RPC-4** (`run-2026-12-21T04-20-07-871Z`) still fails with the same 36 errors, because PR #193 is not
>   merged.
>
> **Decision, 2026-12-21:** bug A will not be fixed in vic-geth, because fixing it would fork vic-geth from the
> existing chain. RPC-1 now checks the candidate set and the cap order, but not the order among equal caps.

Date: 2026-12-21. Results come from vic-geth `posv-v1.10.7` at `7ac322f` (full pass 2026-12-18, final round
2026-12-15). The source references were checked again on `e30b8a2` (upstream HEAD, 2026-12-21), and every bug
below is still there. Run directories are under `.run/` in viction-test-suite.

## Summary

Both tests fail because of vic-geth bugs; the tests themselves are working as designed. Every other check in
both tests passes.

| Test | Bug | Still in `e30b8a2`? | Action |
|---|---|---|---|
| RPC-1 | B: `posv_getSigner("latest")` returns `header is nil` | Yes | Fix in vic-geth (RPC only) |
| RPC-1 | C: `posv_getSigner()` / `posv_getSigner(null)` crashes the method handler | Yes | Fix in vic-geth (RPC only). The test logs this bug but does not assert it |
| RPC-1 | A: candidates with equal stake come back in reverse order | Yes | **Do not fix in vic-geth.** This is the consensus order, the same as legacy `victionchain`. Change the test's expected value instead (needs a spec change) |
| RPC-4 | Native sign transactions are traced through the EVM, and the pre-block work is skipped | Yes | Rebase PR #193 onto `e30b8a2` (it conflicts now), merge it, rerun RPC-4 |

---

## RPC-1: Every `posv_*` / `posvdebug_*` Method

RPC-1 calls all 33 methods registered in the `posv` and `posvdebug` namespaces with valid and invalid inputs.
It compares each answer with an expected value that the test computes on its own from contract state,
headers and receipts.

- Spec: [spec/scenarios/rpc/RPC-1.md](../spec/scenarios/rpc/RPC-1.md)
- Test: [tests/rpc/RPC-1.test.ts](../tests/rpc/RPC-1.test.ts)

### Latest Result

- Run: `run-2026-12-18T04-35-57-102Z` (`.run/full-1218-rpc.out`), vic-geth `7ac322f`.
- Coverage: all 33 registered methods.
- Mismatches: 17 (1 from bug B, 16 from bug A). Bun's diff shows "+ 19" because it also counts the two
  bracket lines.
- Every other success case and every error case passed.
- History: RPC-1 has failed every run on `7ac322f`, including 5 of 5 in the 2026-12-15 final round.

### Bug B: `posv_getSigner("latest")` Returns `header is nil`

- **Observed.** `posv_getSigner("latest")` gives `Error: posv_getSigner: header is nil`. The test expects the
  creator of the head block.
- **Where.** `consensus/posv/api.go:135`, in `GetSigner`:
  `header = api.chain.GetHeaderByNumber(uint64(number.Int64()))`.
- **Why.** `"latest"` decodes as `rpc.LatestBlockNumber`, which is −1. Converted to `uint64` it becomes
  2^64 − 1, so no header is found and `Author(nil)` returns `errNilHeader` (`posv_extend.go:59`).
  `"pending"` (−2) fails the same way.
- **Contrast.** `GetSigners` in the same file (`api.go:69`) checks `*number == rpc.LatestBlockNumber` and uses
  `CurrentHeader()`. That is why `posv_getSigners("latest")` works.
- **Fix.** Map negative block numbers (latest, pending) to `CurrentHeader()`, as `GetSigners` does. The fix
  touches the RPC only; consensus is unaffected.

### Bug C: `posv_getSigner()` / `posv_getSigner(null)` Crashes the Method Handler

The test logs this bug and does not assert it, as agreed on 2026-12-14.

- **Observed.** The RPC answer is `method handler crashed`. The full node logs
  `ERROR RPC method posv_getSigner crashed: runtime error: invalid memory address or nil pointer dereference`.
  The RPC layer recovers (`rpc/service.go`), and the node stays up.
- **Where.** `consensus/posv/api.go:127`. When the call has no argument, `rlpOrBlockNr` is nil, and
  `len(rlpOrBlockNr.RLP)` dereferences it. Upstream go-ethereum clique has the same code.
- **Fix.** If `rlpOrBlockNr == nil`, use `CurrentHeader()`.

### Bug A: Candidates With Equal Stake Come Back Reversed

- **Observed.** The genesis candidates, in contract order, are `0x7099…`, `0x3C44…` and `0x90F7…`, and each
  has a cap of 50,000 VIC. At blocks 0 and 60, on both the full node and the archive node,
  `posv_getValidators` and `posvdebug_getValidators` return `0x90F7…`, `0x3C44…`, `0x7099…`. The test expects
  candidates with equal stake to keep contract order.
- **Where the 16 mismatches come from.** At each of the 2 blocks, on each of the 2 nodes, the test calls
  `posv_getValidators` with 3 block-number forms (hex string, decimal string, bare number) and
  `posvdebug_getValidators` once: 2 × 2 × 4 = 16 calls. All 16 mismatched, each with this same reversal.
- **Where in the code.** After Atlas, three places sort candidates with `sort.SliceStable` and the comparator
  `Capacity.Cmp(...) >= 0`:
  - `internal/victionapi/validator.go:92` (`GetValidators`)
  - `eth/api_posv.go:157` (`GetCandidates`)
  - `eth/api_posv.go:502` (debug `GetValidators`)
- **Why.** `>=` is not a strict ordering: for equal caps, both `less(i, j)` and `less(j, i)` are true. Go's
  stable sort runs insertion sort on runs of up to 20 elements, so each tied candidate moves in front of the
  ones before it, which reverses the ties. Above 20 candidates the merge step makes the order harder to
  predict, but it is still deterministic.

#### This Order Is Part of Consensus and Matches Legacy

- **Consensus uses the same function.** The validator election calls it:
  `consensus/posv/verifier.go:350` → `PosvGetValidators` → `victionapi.GetValidators`. When candidates with
  equal stake straddle the `validatorMaxCount` cut, this order decides who is elected.
- **Legacy does exactly the same.** `victionchain` v2.5.0 (`7a9df17d4`):
  - Election, `core/blockchain.go:2583-2589`: `sort.SliceStable` with `Stake.Cmp(...) >= 0` after Atlas, and
    `sortlgc.Slice` with the same comparator before Atlas.
  - RPC, `eth/backend.go:491`: the same comparator.
- **Conclusion.** vic-geth's order agrees with the chain's real history. The earlier advice in
  `.agents/status.md` to "use `> 0` (strict)" is wrong: a strict comparator would elect a different set
  whenever candidates with equal stake straddle the cut, and vic-geth would fork from the existing chain. The
  API reports the election order correctly. Only the `sortType: "stable"` label is misleading.
- **Recommendation.** Revise the RPC-1 spec decision of 2026-12-14 ("keep the oracle (ties keep contract
  order)"). The test's expected value should reproduce Go's `sort.SliceStable` with the `>=` comparator, the
  way the suite already ports Go's `math/rand` for CON-7. The test then passes on the correct behaviour and
  fails if someone "fixes" the sort. The result depends on Go's stable sort algorithm, so the port should
  follow go1.18.10, the version vic-geth is built with. This needs the user's agreement before `spec/`
  changes.

---

## RPC-4: Tracing Replays Blocks as Import Applied Them

RPC-4 traces blocks 1 to 35 on the archive node and checks every trace against the receipt that import
produced. It uses `debug_traceBlockByNumber`, `debug_traceTransaction` and `debug_traceCall`, with the
default struct logger, `callTracer` and `prestateTracer`.

- Spec: [spec/scenarios/rpc/RPC-4.md](../spec/scenarios/rpc/RPC-4.md)
- Test: [tests/rpc/RPC-4.test.ts](../tests/rpc/RPC-4.test.ts)

### Latest Result

- Run: `run-2026-12-18T04-33-18-967Z` (`.run/full-1218-rpc.out`), vic-geth `7ac322f`.
- Traced: 31 transactions, 18 of them native sign transactions.
- Failures: 36, exactly 2 for each sign transaction.
- Everything else passed: the transfer, the contract creation and call, the reverting call, the out-of-gas
  call, `prestateTracer` and `debug_traceCall`.
- History: RPC-4 failed 5 of 5 on `7ac322f` in the 2026-12-15 final round.

### What Fails

Each of the 18 sign transactions fails twice:

```
block 7 tx 1 (sign 0x960beb10…): traced gas 81158, receipt gasUsed 0
block 7 tx 1 (sign 0x960beb10…): 310 EVM steps for a native sign transaction
```

The first sign transaction in a block traces at 111,158 gas and the later ones at 81,158; the difference is
the first write to a fresh storage slot. Import applies these transactions natively: 0 gas used and no EVM
steps.

### Cause

Tracing replays a block on a bare `VictionProcessor` copy, which causes two problems:

- **Sign transactions run through the EVM.** Sign transactions (to `0x89`) run in the EVM against the
  BlockSigner contract. Import applies them natively: it only increments the nonce, with no fee, value or gas.
- **Pre-block work is skipped.** The replay skips work that import does before the transactions: the PoSV
  hard forks, the legacy-revert flag, and the native trading and lending state.

### Impact

- `debug_trace*` results do not match receipts, so explorers and indexers that use traces get wrong gas and
  wrong execution.
- The EVM replay writes BlockSigner storage that import never wrote. As a result, the state that tracing
  rebuilds for later transactions in the same block (`stateAtTransaction`) can differ from the real state.
- Traces of blocks at fork boundaries can be wrong because the pre-block work is missing.

### Fix: vic-geth PR #193

- Commit: `da7ef42`.
- Branch: `imduchuyyy:v1.10.7-fix-trace-matches-import`, opened 2026-12-14, not merged.

Changes:

- Adds `VictionProcessor.ForkForBlock` (full node) and `ForkForLightBlock` (les, without trading/lending
  state). They prepare the parent state the way import does.
- Adds `Backend.PrepareBlockReplay` and uses it in `traceChain`, `traceBlock` and `standardTraceBlockToFile`.
- Adds `core.ApplyReplayMessage`. It applies sign transactions natively and runs everything else through the
  EVM.
- Makes `StateDB.Copy` keep the legacy-revert flag.

Evidence:

- RPC-4 passes on PR #193: `.run/rpc4-pr193-1.out`, 2 pass, 0 fail.
- The deliberate-break check (traced gas + 1) was done on that build, and the test failed as expected.

### PR #193 Now Conflicts With Upstream

PR #193 no longer merges cleanly. Checked with `git merge-tree` against `e30b8a2`, it conflicts in
`core/state_processor_viction.go`:

- **The overlap.** PR #202 added a checkpoint check at the top of `PreBlockProcess` that runs only when
  `p == p.chain.VictionProcessor()`. PR #193 reworks the same function.
- **The changes fit together.** The conflict is small. Because of the guard, PR #193's forked processors skip
  the checkpoint check, which is likely what tracing wants.
- **Next steps.** Rebase PR #193, then rerun RPC-4 on the rebased build.

---

## Next Steps

1. **Bug A (needs the user's agreement).** Change the RPC-1 spec and the test's expected value to reproduce
   Go's `SliceStable` order with the `>=` comparator, and correct the bug A fix advice in `.agents/status.md`.
2. **Bugs B and C (vic-geth team).** Fix both in `consensus/posv/api.go`.
3. **PR #193 (vic-geth team).** Rebase it onto `e30b8a2` and merge it.
4. **Rerun.** Run RPC-1 and RPC-4 on the resulting build, then run them 5 times in a row.
