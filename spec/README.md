# viction-test-suite — Specification

End-to-end tests for **vic-geth**, the go-ethereum fork that runs the Viction network.
The suite builds vic-geth from a local checkout, starts a private PoSV network of vic-geth processes
on the local machine, runs scenarios against it, and checks consensus, execution, data, and RPC
behaviour from the outside, the way a validator operator or a dApp would see it.

## 1. Goal

- Catch regressions in vic-geth's Viction-specific behaviour before they reach testnet or mainnet:
  PoSV block production, epoch switching, validator voting, penalties, randomize, block signing,
  finality, rewards, special transactions, and the `posv_*` / `posvdebug_*` RPC namespaces.
- Show that the upstream Ethereum behaviour is still intact on a PoSV chain: standard transactions,
  contracts, and the `eth_*` / `debug_*` / GraphQL APIs.
- Run by hand on a developer machine with one command, against a local vic-geth checkout.

## 2. Out of scope

- Comparing against legacy `victionchain` or any other client, including replaying mainnet or testnet
  blocks and running mixed-client networks.
- Running in CI; the suite is run manually.
- Docker or any other container runtime.
- Performance, load, and benchmark testing.
- Unit tests of vic-geth internals; those stay in the vic-geth repo (`go test`).
- Legacy native trading and lending engines (`legacy/`), unless an open question below brings them in.
- Mainnet or testnet connectivity: the suite only ever talks to its own private network.
- Hand-built malicious headers or forged blocks. These need Go-level tooling and may be added later
  as a separate harness (see §10).

## 3. Decisions

| Topic | Decision |
|-------|----------|
| System under test | vic-geth only |
| Language / runtime | TypeScript on Bun; `bun test` as the test runner |
| Ethereum client library | `viem` (the only planned runtime dependency) |
| vic-geth build | `go1.18.10 build` of `./cmd/geth` and `./cmd/evm` from `VIC_GETH_PATH` (default `../vic-geth`) into `.run/bin/`; the Go command is configurable with `GO` |
| Orchestration | Local processes started and supervised from TypeScript (`Bun.spawn`) |

## 4. Architecture

### 4.1 Layout

```
viction-test-suite/
├── spec/
│   ├── README.md               # this file: scope, decisions, architecture, catalog, definition of done
│   └── scenarios/              # one spec file per scenario: <tier>/<ID>.md
├── README.md
├── package.json / bun.lock / tsconfig.json
├── profiles/                   # network profiles: validator count, PoSV/Viction params, forks
│   ├── default.json
│   ├── forks.json              # the Viction forks one by one, mid-epoch, 45 … 170 (CON-11)
│   ├── join.json               # default plus one standby validator and validatorMaxCount 3 (CON-2)
│   ├── late.json               # default plus one late node, started by the test (DAT-1, DAT-3)
│   ├── pre-tipsigning.json     # default without tipSigningBlock and the forks ordered after it (CON-6 case B)
│   ├── randomize-planted.json  # default plus valid secrets and openings planted in genesis (CON-7)
│   ├── randomize-windows.json  # default with the randomize contract's windows set to the epoch (CON-7)
│   ├── randomize-short-secret.json # default plus a 1-byte randomize secret for validator-2 in genesis (CON-13)
│   ├── vrc25.json              # default plus the VRC25 registry and a fixture token (EXE-8)
│   └── vrc25-fees.json         # default plus the registry and working tokens (EXE-4, EXE-5)
├── src/
│   ├── build/                  # go build of geth + evm into .run/bin
│   ├── genesis/                # PoSV genesis generator (system contracts, checkpoint extraData)
│   ├── network/                # node process manager: init, start, stop, pause, kill, partition, logs
│   ├── client/                 # viem clients + typed posv_/posvdebug_ RPC wrappers
│   ├── chain/                  # waitForBlock, epoch math, header decoding
│   ├── oracle/                 # independent expected-value calculators (rewards, validator sets)
│   ├── invariants/             # checks run continuously during every scenario
│   └── contracts/              # ABIs for validator (0x88), block signer (0x89), randomize (0x90), tokens
├── tests/
│   ├── unit/                   # pure helpers; no network needed
│   ├── smoke/
│   ├── consensus/
│   ├── execution/
│   ├── data/
│   └── rpc/
└── .run/                       # gitignored: bin/, per-run datadirs, genesis, PIDs, logs, reports
```

### 4.2 Network

- **Nodes:** N validators (default 3) plus 1 non-mining full node (RPC client, sync target) and
  1 archive node (`--gcmode archive`). Every node is a `geth` process from `.run/bin/`.
  A profile can add standby validator nodes (`standbyValidators`): they mine with a funded etherbase
  that is not a genesis candidate, so they create blocks only once a scenario makes them validators.
  They come after the other nodes, which keep their ports and node keys.
- **Peering:** fixed node keys (`--nodekeyhex`) and a generated `static-nodes.json`, with
  `--nodiscover`. No bootnode. Each node lists only the nodes started before it, so exactly one side
  dials each pair: when two vic-geth nodes dial each other at the same moment, both connections are
  dropped as "already connected" and later redials keep being rejected.
- **Keys:** validator, owner, and test accounts come from a fixed mnemonic. The same mnemonic gives the
  same addresses and the same genesis on every run.
- **Mining:** each validator imports its key with `geth account import` and starts with
  `--mine --miner.etherbase --unlock --password --allow-insecure-unlock`. Block-sign and randomize
  transactions are signed by the node's own wallet, so the account must stay unlocked.
- **Propagation is required:** vic-geth only signs, attests, and submits randomize transactions for
  blocks it receives from peers (`eth/fetcher/block_fetcher.go`), and the miner broadcasts its own
  blocks for attestation instead of importing them. A single node never signs, so at least two
  validators must be connected.
- **RPC:** HTTP and WebSocket on `127.0.0.1`, ports from `PORT_BASE` (default 21000), 10 per node.
  APIs enabled: `eth,net,web3,debug,txpool,admin,miner,posv,posvdebug`, plus `--graphql` on the full node.
- **One network at a time:** starting a network stops geth processes left over from earlier runs.
- **Logs:** peer removals (`p2p/server.go`) and block-fetcher drops are always logged at debug level,
  whatever `GETH_VERBOSITY` is.
- **Fault injection:**
  - pause and resume: `SIGSTOP` / `SIGCONT`;
  - stop: `SIGTERM`; crash: `SIGKILL`;
  - restart: start a stopped node again with the same datadir, keys, and flags; it dials the nodes
    after it in the static-peer order itself, since they redial it only after their dial backoff;
  - stop and start block creation on a running validator: `miner_stop` / `miner_start`. The node
    still attests blocks and sends block-sign transactions;
  - partition: `admin_removePeer` on **both** ends of every link that crosses the cut, because
    `RemovePeer` only removes the static entry on the node it's called on and the other end would
    redial; heal with `admin_addPeer`.
- **Isolation:** each run gets a fresh `.run/<run-id>/` with its own datadirs, genesis, PID files, and logs.

### 4.3 Genesis generator

Builds a `genesis.json` that vic-geth's `ChainConfig` reads directly, using vic-geth's own key names:
the top-level fork blocks, `posv`, and `viction`, as in `params/chainspecs/victest.json`.
The legacy tomochain key names (`tipTRC21FeeBlock`, `posv.reward`, ...) are not accepted.

It must produce:

1. **Chain config:** the profile's PoSV params, fork blocks, and a `viction` section with
   system-contract addresses and Viction params.
2. **Genesis `extraData`:** 32-byte vanity, then the initial validator addresses, then a 65-byte zero
   seal. This matches `ExtractValidatorsFromCheckpointHeader` in `consensus/posv/posv_extend.go`.
   No attestor list is needed: attestor signatures are only required for blocks after the first
   epoch, and the first checkpoint computes attestors from randomize secrets.
3. **System contract allocs**, generated with `.run/bin/evm --create --code <creation code>
   --input <ABI-encoded constructor args> --dump run`. The creation code comes from
   `vic-geth/contracts/*/contract/build/*.bin`. The dump lists the created account's runtime code
   and its storage keyed by raw slot; values are left-padded to 32 bytes and the account is placed
   at its system address. Because the bytecode is the one vic-geth ships, the storage layout is the
   one vic-geth's state code reads. One exception, agreed with the user on 2026-12-14: the
   `randomize-windows` profile (CON-7) patches the randomize contract's hardcoded window constants
   (900 / 800 / 850) to the profile's epoch and commit / reveal blocks, because the shipped windows
   open only from block 800. Contracts:
   - the validator contract at `validatorContract`. Constructor args: the initial validators as
     candidates, 50,000 VIC cap each, one owner for all of them, min candidate cap 50,000 VIC,
     min voter cap 25 VIC, max validators 150, candidate and voter withdraw delays of 10 blocks.
     Its balance equals the sum of the caps;
   - the block signer at `validatorBlockSignContract`, constructed with the epoch length;
   - randomize at `randomizerContract`, with no constructor args;
   - later milestones: the VRC25 registry and the zero-gas contract.
4. **Funded accounts:** the validators (they send block-sign and randomize transactions), the owner,
   and the test accounts.

### 4.4 Default profile (short epochs)

Times are scaled so that one epoch takes about one minute.

| Param | Default | Mainnet/testnet | Notes |
|-------|---------|-----------------|-------|
| `chainId` | 8989 | 88 / 89 | Avoids the public chain IDs |
| `posv.period` | 2 | 2 | |
| `posv.epoch` | 30 | 900 | |
| `posv.gap` | 5 | 5 | The gap block is `epoch - gap` = 25 |
| `randomizerCommitNthBlock` / `RevealNthBlock` / `FinaleNthBlock` | 18 / 24 / 30 | 800 / 850 / 900 | Must satisfy commit < reveal ≤ finale ≤ epoch |
| `validatorSignInterval` | 5 | 15 | |
| `penaltyEpochCount` | 2 | 4 | |
| `penaltyComebackBlockCount` | 10 | 150 | |
| `validatorMinBlockPerEpochCount` | 1 | 1 | |
| `rewardPerEpoch` and validator / voter / foundation percents | as testnet | — | |
| Other `viction` fields | as testnet | — | |

**Fork defaults:**
- Ethereum forks from Homestead through Istanbul activate at 0.
- All Viction TIPs, Saigon, Atlas, and AtlasRefresh activate at 0. With no code at the VRC25 registry
  address, Atlas fee handling falls back to normal transactions.
- `prometheusBlock`, `berlinBlock`, and `londonBlock` stay unset (see §11 for Prometheus).
- `forks.json` instead activates the Viction forks one by one, each mid-epoch and off every checkpoint
  and gap block, so each boundary is a block of its own (agreed with the user on 2026-12-14; see CON-11).

**Reward timing:** no reward is paid at the first checkpoint, so the first reward is at block
`2 × epoch` (60). The reward paid at checkpoint N covers blocks N−2E+1 … N−E (E = epoch length). It
counts only blocks where `number % validatorSignInterval == 0`, and only `sign(uint256,bytes32)`
transactions to the block signer, sent in blocks N−2E+1 … N−1 by the validators listed in checkpoint
N−2E. Each validator's share goes 40% to its owner, 50% to its voters by voted cap, and 10% to the
foundation.

## 5. Scenario catalog

Each scenario has an ID, a spec file under [scenarios/](scenarios/), and its own test file, and runs
with the invariants of §6 active. The spec file holds its purpose, setup, steps, pass criteria, and
oracle; this table is the index and records each scenario's status.
**Oracle rule:** expected values come from config, contract state, and block data, computed in
`src/oracle/`. They never come from the `posv_*` method under test; otherwise a test would only check
that the method agrees with itself.

**Status values:** *not started*; *written* (a test exists, not yet passing reliably); *passing*
(passes the milestone's required runs in a row); *deferred* (with the reason).

| ID | Scenario | Milestone | Status |
|----|----------|-----------|--------|
| [SMK-1](scenarios/smoke/SMK-1.md) | Network boots from generated genesis | 1 | Written; on vic-geth `7ac322f`: passed 3 of 4 runs; the failure was a harness startup hang (since reverted) |
| [SMK-2](scenarios/smoke/SMK-2.md) | Blocks are produced | 1 | Written; on vic-geth `7ac322f`: passed 3 of 4 runs; the failure was a harness startup hang (since reverted) |
| [SMK-3](scenarios/smoke/SMK-3.md) | Epoch switch | 1 | Written; on vic-geth `7ac322f`: passed 3 of 4 runs; the failure was a harness startup hang (since reverted) |
| [SMK-4](scenarios/smoke/SMK-4.md) | Rewards at checkpoint | 1 | Written; on vic-geth `7ac322f`: passed 3 of 4 runs; the failure was a harness startup hang (since reverted) |
| [SMK-5](scenarios/smoke/SMK-5.md) | Basic transfer and contract call | 1 | Written; on vic-geth `7ac322f`: passed 3 of 4 runs; the failure was a harness startup hang (since reverted) |
| [SMK-6](scenarios/smoke/SMK-6.md) | posv RPC sanity | 1 | Written; on vic-geth `7ac322f`: passed 3 of 4 runs; the failure was a harness startup hang (since reverted) |
| [CON-1](scenarios/consensus/CON-1.md) | Out-of-turn replacement | 2 | Written; passed 1 run on vic-geth `7ac322f` (PR #149 merged); 5 in a row not run yet |
| [CON-2](scenarios/consensus/CON-2.md) | New candidate joins the validator set | 2 | Written; passed 1 run on vic-geth `7ac322f`; final round 2026-12-15: 0 of 5 on a test-oracle bug (`turnOf` threw when the removed validator created the checkpoint); fixed 2026-12-18, then passed 3 of 3 runs; 5 in a row not run yet |
| [CON-3](scenarios/consensus/CON-3.md) | Unvote, resign, and withdraw | 2 | Written; passed 1 run on vic-geth `7ac322f`; 5 in a row not run yet |
| [CON-4](scenarios/consensus/CON-4.md) | Penalty | 2 | Written; passed 1 run on vic-geth `7ac322f` (blocker 1 fixed by PR #152); 5 in a row not run yet |
| [CON-5](scenarios/consensus/CON-5.md) | Comeback | 2 | Written; fails "keeps signing" on vic-geth `7ac322f`: a penalized validator's sign transactions are never mined (blocker 5, `.agents/status.md`); both cases passed 1 run on vic-geth `e30b8a2` (PR #153); 5 in a row not run yet |
| [CON-6](scenarios/consensus/CON-6.md) | TIPSigning penalty | 5 | Written; passed 1 run (both cases) on vic-geth `7ac322f`; can-fail check done (Default rule counting the wrong blocks); final round 2026-12-15: 4 of 5 (run 1: blocker 2, case A never left block 0) |
| [CON-7](scenarios/consensus/CON-7.md) | Randomize | 5 | Written; passed 1 run of each case on vic-geth `7ac322f` (the planted case after a fix to the test's validator order; both again after the review fixes); can-fail check done (shuffle seed + 1); final round 2026-12-15: windows 5 of 5, planted 3 of 5 (runs 2, 3: blocker 2) |
| [CON-8](scenarios/consensus/CON-8.md) | Finality | 2 | Passing: 5 in a row on vic-geth `3d79a29`, 1 run on vic-geth `7ac322f`; can-fail check not confirmed |
| [CON-9](scenarios/consensus/CON-9.md) | Partition and heal | 4 | Written; on vic-geth `7ac322f`: passed 2 of 3 runs; the failure was a slow startup that left too few blocks before gap block 25 (fixed by the startup link repair; the test now stops with a setup error in that case); can-fail check done |
| [CON-10](scenarios/consensus/CON-10.md) | Validator restart | 2 | Written; on vic-geth `7ac322f`: failed 1 run on blocker 2 (the chain never started), passed 1 run after the startup link repair |
| [CON-11](scenarios/consensus/CON-11.md) | Fork transitions | 5 | Written; passed on vic-geth `7ac322f` (after fixing the test's address comparison, and with timer traffic as agreed 2026-12-14; per-head traffic left block 160 empty once); can-fail check done (pre-TIP2019 reward counting sign blocks only: criteria 1, 2 and the supply invariant fail); final round 2026-12-15: 5 of 5 (tier not 5 in a row: CON-2, CON-5 and others) |
| [CON-12](scenarios/consensus/CON-12.md) | Checkpoint after a validator-set change | 2 | Written; passed 1 run on vic-geth `7ac322f`; 5 in a row not run yet |
| [CON-13](scenarios/consensus/CON-13.md) | A randomize secret shorter than an AES block does not stop the chain | 2 | Written; passed 1 run on vic-geth `7ac322f`; 5 in a row not run yet |
| [EXE-1](scenarios/execution/EXE-1.md) | Special transactions | 3 | Written; on vic-geth `7ac322f`: passed 3 of 4 runs since the spec fix (randomize transactions revert outside their 900-block windows); one failure on bug G (a sign transaction delayed by a nonce gap); can-fail check done |
| [EXE-2](scenarios/execution/EXE-2.md) | Normal txpool behaviour | 3 | Written; passed 1 run on vic-geth `7ac322f`; 5 in a row not run yet |
| [EXE-3](scenarios/execution/EXE-3.md) | Ethereum compatibility | 3 | Written; passed 1 run on vic-geth `7ac322f`; 5 in a row not run yet |
| [EXE-4](scenarios/execution/EXE-4.md) | VRC25 / TRC21 issuer-paid fees | 5 | Written; passed 1 run on vic-geth `7ac322f`; can-fail check done (sponsorship `>` → `>=`); final round 2026-12-15: 5 of 5, execution tier 5 in a row |
| [EXE-5](scenarios/execution/EXE-5.md) | Zero-gas contract behaviour | 5 | Written; on vic-geth `7ac322f`: first run never started (blocker 2), then passed 1 run; can-fail checks done (short holder given minFee + v: caught by the setup pre-check, and by criterion 3 with the pre-check skipped for that case); final round 2026-12-15: 5 of 5, execution tier 5 in a row |
| [EXE-6](scenarios/execution/EXE-6.md) | Reward split with voters | 3 | Written; passed 1 run on vic-geth `7ac322f`; can-fail check done |
| [EXE-7](scenarios/execution/EXE-7.md) | Special transactions are mined by any validator | 3 | Written; passed 1 run on vic-geth `7ac322f` (PRs #149 and #150 merged); 5 in a row not run yet |
| [EXE-8](scenarios/execution/EXE-8.md) | A failed sponsored VRC25 transaction is charged the same by the creator and every importer | 3 | Written; passed 1 run on vic-geth `7ac322f` (PR #151 merged); 5 in a row not run yet |
| [DAT-1](scenarios/data/DAT-1.md) | Fresh full node sync | 4 | Written; fails on vic-geth `7ac322f`: the new node waits for the gap block (blocker 3); passed 1 run on vic-geth `e30b8a2` (PR #202); 5 in a row not run yet |
| [DAT-2](scenarios/data/DAT-2.md) | Node restart keeps state | 4 | Written; passed 3 runs on vic-geth `7ac322f`; can-fail check done |
| [DAT-3](scenarios/data/DAT-3.md) | Export and import | 4 | Written; fails on vic-geth `7ac322f`: `geth import` builds an ethash engine (bug D), before blocker 3 is reached |
| [DAT-4](scenarios/data/DAT-4.md) | `debug_setHead` across a checkpoint | 4 | Written; fails on vic-geth `7ac322f`: the rewound node waits for the gap block (blocker 3); 1 of 3 runs also stalled the chain (bug F); passed 1 run on vic-geth `e30b8a2` (PR #202); 5 in a row not run yet |
| [DAT-5](scenarios/data/DAT-5.md) | Archive vs full node history | 4 | Written; passed 1 run on vic-geth `7ac322f`; can-fail check done |
| [RPC-1](scenarios/rpc/RPC-1.md) | Every `posv_*` / `posvdebug_*` method | 3 | Written; fails on vic-geth `7ac322f` on bugs A (equal caps reversed) and B (`posv_getSigner("latest")`); can-fail check done; on vic-geth `43bd785` (PR #203) fails on bug A only; bug A dropped 2026-12-21 (tie order is the consensus order; not asserted), then passed 1 run on `43bd785` with a can-fail check; 5 in a row not run yet |
| [RPC-2](scenarios/rpc/RPC-2.md) | `eth_*` conformance on PoSV blocks | 3 | Written; passed 1 run on vic-geth `7ac322f`; can-fail check done |
| [RPC-3](scenarios/rpc/RPC-3.md) | WebSocket subscriptions | 3 | Written; passed 1 run on vic-geth `7ac322f`; can-fail check done |
| [RPC-4](scenarios/rpc/RPC-4.md) | Tracing | 3 | Written; fails on vic-geth `7ac322f`: native sign transactions are traced through the EVM; passes on vic-geth PR #193 (`da7ef42`, open); can-fail check done on PR #193; still fails on vic-geth `43bd785` (PR #193 not merged) |
| [RPC-5](scenarios/rpc/RPC-5.md) | GraphQL agrees with JSON-RPC | 5 | Written; passed 1 run on vic-geth `7ac322f` (after fixing the test's GraphQL argument types for geth 1.10.7; again after the review fixes); can-fail check done (JSON-RPC block n − 1); final round 2026-12-15: 5 of 5 (tier fails on RPC-1, RPC-4) |

## 6. Invariants (checked during every scenario)

- **Agreement:** at every height that all nodes have reached, the block hash and state root are equal.
- **Liveness:** the head advances at least once every `period × N + out-of-turn wait`.
- **Supply:** total supply changes only by checkpoint rewards, any configured fund events, and, from
  `atlasBlock` until `atlasRefreshBlock` with a VRC25 registry configured, the unused gas of unsponsored
  transactions, which is burned (Σ `(gasLimit − gasUsed) × gasPrice`, `core/state_transition_viction.go`
  `refundGasZG`).
- **Checkpoint shape:** every block with `number % epoch == 0` has a well-formed validator list
  in `extraData`.

## 7. Edge cases the harness must handle

- **Timing:** block time is wall-clock bound (`header.Time = max(parent+period, now)`), and the
  out-of-turn wait is 10–20s. Waits are driven by chain state with explicit timeouts, never by fixed
  sleeps.
- **Reorgs during assertions:** read at fixed block numbers that every node has passed, not at `latest`.
- **Epoch math:** helpers for the checkpoint, gap block, sign blocks, and randomize phases are defined
  once in `src/chain/` and unit-tested.
- **Startup races:** wait until the nodes are peered and the genesis hash matches before any scenario starts.
- **Genesis mismatch / stale datadir:** always start from a fresh `.run/<run-id>/`.
- **Orphaned processes:** each node's PID is written under `.run/<run-id>/`. The harness stops all
  nodes on success, failure, Ctrl-C, and process exit, and kills processes left over from earlier
  runs before starting.
- **Port collisions:** check the ports are free before starting; `PORT_BASE` moves the range.
- **Stale binaries:** `bun run build` rebuilds from `VIC_GETH_PATH`, and every run logs the
  vic-geth commit it was built from.
- **Failures:** on any failure, keep `.run/<run-id>/` and print the paths of the per-node log files.
  `KEEP_NETWORK=1` leaves the network running for debugging.

## 8. Running

- Prerequisites: Bun, `go1.18.10` (or any Go 1.18.x set through `GO`), a C compiler, and a vic-geth
  checkout.
- `bun run build`: build `geth` and `evm` from `VIC_GETH_PATH` (default `../vic-geth`) into `.run/bin/`.
- `bun run up [--profile default]` / `bun run down`: manage a network by hand.
- `bun test tests/unit`: helper tests, no network.
- `bun test tests/smoke`: smoke tier, under 5 minutes.
- `bun test`: all tiers.
- Settings: `VIC_GETH_PATH`, `GO`, `PORT_BASE`, `GETH_VERBOSITY`, `KEEP_NETWORK=1` (see README).

## 9. Definition of done

### Milestone 1 (smoke)

- `bun run build` produces `geth` and `evm` from a vic-geth checkout.
- The genesis generator produces a genesis that vic-geth accepts, with 3 validators and the system
  contracts in place, and its hash is the same on every run.
- `bun run up` starts 3 validators + 1 full node + 1 archive node from a clean state; `bun run down`
  leaves no geth processes behind.
- SMK-1 to SMK-6 pass locally 5 times in a row with no retries.
- The invariants in §6 run during the smoke tests.
- `README.md` documents prerequisites, commands, and how to debug a failed run.

### Whole suite

- Every scenario in §5 is either implemented and passing, or listed as deferred with a reason.
- No scenario sleeps for a fixed time instead of waiting on chain state.
- A deliberately broken expectation (for example, the oracle's validator percentage changed by one)
  makes the relevant tests fail. This shows the tests can actually fail.

## 10. Milestones

1. **Smoke:** build step, genesis generator, process manager, clients, invariants, SMK-1..6.
2. **Consensus core:** CON-1..CON-5, CON-8, CON-10.
3. **Execution and RPC:** EXE-1..EXE-3, EXE-6, EXE-7, RPC-1..RPC-4.
4. **Data:** DAT-1..DAT-5, CON-9.
5. **Extended:** CON-6, CON-7, CON-11, EXE-4, EXE-5, RPC-5. Then decide whether to build a Go helper
   for forged headers (bad signer, wrong validator list, early out-of-turn block).

## 11. Open questions

- Should legacy native trading and lending (`legacy/`, `TIPNativeTrading` / `TIPNativeLending`) be
  covered, or excluded for good? Who answers: the user.
- `start-vic-geth.sh` in the parent folder uses `--vicdevnet`, which isn't in vic-geth's
  `cmd/utils/flags.go`. Is a built-in devnet flag planned that the suite should use instead of its own
  genesis? Who answers: vic-geth maintainers.
- What does `prometheusBlock` change, and does any scenario need to exercise it? Who answers:
  vic-geth maintainers. Partly answered by reading the code: it turns on EIP-2028 calldata pricing (16 instead
  of 68 gas per non-zero byte), which CON-11 checks, and switches the state journal to geth's revert
  behaviour, which is not observable from outside. Still open: whether anything else depends on it.
