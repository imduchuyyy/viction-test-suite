# Status

Last updated: 2026-12-03. Suite commit `f497da4` (`main`); vic-geth `db7b322` (`posv-v1.10.7`), the
commit the binaries in `.run/bin/` were built from.

## Summary

Milestone 1 (smoke) is built but not done: SMK-1..6 pass in some runs, but the chain randomly stops
producing blocks partway through a run, so the "5 passes in a row" criterion is not met. That stall is
the current blocker. Milestones 2-5 have not started.

## Milestones (SPEC §10)

| Milestone | State |
|-----------|-------|
| 1. Smoke | Built; not done: flaky (chain stall) |
| 2. Consensus core | Not started |
| 3. Execution and RPC | Not started |
| 4. Data | Not started |
| 5. Extended | Not started; `profiles/forks.json` (needed by CON-11) does not exist yet |

## Milestone 1 Definition of Done (SPEC §9)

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

The liveness invariant fires (`head stuck at N for more than 26000ms`) at a random height (35, 53, 67),
and no node produces another block afterwards.

Evidence from `final.out` (`run-2026-12-01T10-23-18-537Z`):

- All three validators imported block 67 (`hash=7fcfca..0d0644`) by 17:25:44.6.
- `validator-2` logged `Commit new mining work number=68` at 17:25:44.609 and never sealed it.
- No validator produced block 68 out of turn in the roughly 90s until shutdown, although the PoSV
  out-of-turn wait is 10-20s.
- Peers stayed connected: at shutdown each validator was still connected to all 4 other nodes, so it is
  not a peering problem in the harness.

Not yet known: whether the cause is in vic-geth (sealing, out-of-turn wait, attestor or signer checks)
or in the harness (for example the unlocked account or block-sign transactions). It is not diagnosed.

## Next Steps

1. Find why the in-turn validator stops sealing and why no out-of-turn block follows: read the stalled
   run's logs at `GETH_VERBOSITY=4` or higher and trace the vic-geth miner and `consensus/posv` seal path.
2. Fix it in the right place: the harness here, or vic-geth only after the user agrees.
3. Run `bun test tests/smoke` 5 times in a row with no retries to close Milestone 1.
4. Start Milestone 2 (CON-1..CON-5, CON-8, CON-10). CON-1 covers the out-of-turn replacement this stall involves.

## Open Questions

See SPEC §11: legacy trading and lending coverage, the `--vicdevnet` flag, and what `prometheusBlock` changes.
