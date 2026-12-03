# AGENTS.md - viction-test-suite

Entry point for AI coding agents working on this repository. `CLAUDE.md` imports this file.

## Read First

Read these at the start of every session, in this order:

1. This file: rules for every task.
2. [.agents/status.md](.agents/status.md): where the work stands, the current blocker, the next step.
3. [spec/README.md](spec/README.md) (cited as SPEC §N): scope, decisions, scenario catalog, definition of done;
   one spec file per scenario under [spec/scenarios/](spec/scenarios/). Read the sections and scenario files your task touches.
4. [README.md](README.md): commands, settings, and how to debug a failed run.

## Spec and Oracles

- Treat `spec/` as the source of truth for scope, scenario IDs, and pass criteria. If a task conflicts
  with it, or needs a scenario or decision it doesn't have, ask; change `spec/` only after the user agrees.
- Keep one spec file per scenario at `spec/scenarios/<tier>/<ID>.md`, with the sections the existing files use
  (Purpose, Setup, Steps, Pass criteria, Oracle, Related) and a row in the SPEC §5 catalog. When a scenario's
  test is written or its results change, update its Status in that catalog.
- Name every test after its scenario ID (`SMK-4 ...`, `CON-2 ...`) and put it in the tier folder that
  SPEC §4.1 names (`tests/smoke/`, `tests/consensus/`, `tests/execution/`, `tests/data/`, `tests/rpc/`).
- Compute expected values in `src/oracle/`, from config, contract state, blocks, and receipts. Never take
  an expected value from the `posv_*` / `posvdebug_*` method under test.
- Prove every new oracle or scenario can fail: break its expectation once on purpose (for example, change
  a reward percentage by one), run it, see it fail, revert, and report that you did.
- Keep the SPEC §6 invariants on in every test file that starts a network: start an `InvariantMonitor`
  in `beforeAll` and end with a test that calls `monitor.assertClean()`, as `tests/smoke/smoke.test.ts` does.

## Harness

- Never sleep for a fixed time in a test. Wait on chain state with `waitFor` (`src/chain/wait.ts`) or
  `waitForHeight` (`src/network/network.ts`), with an explicit `timeoutMs` and `what`. `Bun.sleep` belongs
  only inside polling loops.
- Assert at fixed block numbers that every node has passed, never at `latest`.
- Keep epoch math (checkpoint, gap block, sign blocks, randomize phases) in `src/chain/`, with unit tests
  in `tests/unit/`. Never recompute it inline in a test.
- Read network parameters from `network.profile` (for example `network.profile.posv.epoch`), never as
  hard-coded numbers; new parameter sets go in `profiles/`.
- Start networks only through `startNetwork` / `bun run up`, so each run gets a fresh `.run/<run-id>/`.
  Never reuse a datadir or start `geth` by hand.
- Stop every network you start: `network.stop()` in `afterAll` (unless `KEEP_NETWORK=1`), and `bun run down`
  after `bun run up`. Before finishing, check that `pgrep -fl .run/bin/geth` prints nothing.
- Run one network at a time: starting a network kills leftover geth processes, so never launch two network
  runs concurrently (separate shells, background jobs, or subagents).

## Scope and Boundaries

- Test vic-geth from the outside. Don't edit vic-geth as part of a task here unless the user asks; if a test
  exposes a vic-geth bug, report it with the run directory, node, block number, and the relevant log lines.
  When the user does ask for a vic-geth change, follow vic-geth's own `AGENTS.md`.
- Keep `viem` the only runtime dependency. Ask before adding any dependency, dev dependencies included.
- Stay inside SPEC §2: no CI, Docker, performance testing, comparison with legacy `victionchain`, or
  mainnet/testnet access. Ask before going there.
- Talk only to the suite's own private network on `127.0.0.1`. Never use the test-mnemonic accounts anywhere else.
- Don't delete `.run/run-*` directories without asking: failed runs are evidence.
- Commit and push only when the user asks.

## Workflow and Verification

- Plan first. When a change spans more than one file, share the plan and wait for approval before the first edit.
- Follow the existing style: strict TypeScript, `.ts` extensions in imports, one module per concern under `src/`.
- After changing vic-geth, run `bun run build`, then check that `commit` in `.run/bin/BUILD_INFO` matches
  `git -C ../vic-geth rev-parse HEAD` and that `dirty` is `false`, or say why not.
- After every change, run `bun run typecheck` and `bun test tests/unit`.
- After changing `src/network/`, `src/genesis/`, `src/client/`, `src/chain/`, `src/oracle/`, `src/invariants/`,
  or a network test, also run the affected tier (for example `bun test tests/smoke`, 3 to 5 minutes) and keep
  its output: `bun test tests/smoke 2>&1 | tee .run/<name>.out`.
- Count a tier as passing only when it passes the required number of times in a row with no retries
  (Milestone 1: 5 in a row). One pass after failures means flaky, not fixed.
- Never loosen a timeout, invariant, or expected value to make a test pass without finding the cause and
  stating it. Never edit or delete a test just to make it pass.
- On a failed run, report the run directory, the failing test, and the relevant node log lines (node, block
  number, timestamp).
- Finish with what changed, the commands you ran with their results, and what is still open.
- When a task changes progress, results, or the blocker, update [.agents/status.md](.agents/status.md)
  and its `Last updated` line, and tell the user what you changed there.
