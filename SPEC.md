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
├── SPEC.md
├── README.md
├── package.json / bun.lock / tsconfig.json
├── profiles/                   # network profiles: validator count, PoSV/Viction params, forks
│   ├── default.json
│   └── forks.json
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
  APIs enabled: `eth,net,web3,debug,txpool,admin,posv,posvdebug`, plus `--graphql` on the full node.
- **One network at a time:** starting a network stops geth processes left over from earlier runs.
- **Logs:** peer removals (`p2p/server.go`) and block-fetcher drops are always logged at debug level,
  whatever `GETH_VERBOSITY` is.
- **Fault injection:**
  - pause and resume: `SIGSTOP` / `SIGCONT`;
  - stop: `SIGTERM`; crash: `SIGKILL`;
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
   one vic-geth's state code reads. Contracts:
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
- `forks.json` instead activates the Viction forks one by one at epoch boundaries.

**Reward timing:** no reward is paid at the first checkpoint, so the first reward is at block
`2 × epoch` (60). The reward paid at checkpoint N covers blocks N−2E+1 … N−E (E = epoch length). It
counts only blocks where `number % validatorSignInterval == 0`, and only `sign(uint256,bytes32)`
transactions to the block signer, sent in blocks N−2E+1 … N−1 by the validators listed in checkpoint
N−2E. Each validator's share goes 40% to its owner, 50% to its voters by voted cap, and 10% to the
foundation.

## 5. Scenario catalog

Each scenario has an ID and its own test file, and runs with the invariants of §6 active.
**Oracle rule:** expected values come from config, contract state, and block data, computed in
`src/oracle/`. They never come from the `posv_*` method under test; otherwise a test would only check
that the method agrees with itself.

### Smoke (milestone 1)

| ID | Scenario | Pass criteria |
|----|----------|---------------|
| SMK-1 | Network boots from generated genesis | All nodes report the same genesis hash and chainId, and are peered |
| SMK-2 | Blocks are produced | Head advances on all nodes. Block authors rotate among the genesis validators. Block time ≈ period |
| SMK-3 | Epoch switch | Block 30 is a checkpoint: `extraData` holds the validator list, `NewAttestors` is set, and all nodes agree. Blocks after 30 carry attestor signatures |
| SMK-4 | Rewards at checkpoint | At block 60 (the first rewarded checkpoint), balance changes of the owner and the foundation match the oracle. `posv_getRewardByNumber(60)` matches the oracle |
| SMK-5 | Basic transfer and contract call | A native transfer and a contract deploy and call succeed. Receipts and logs are consistent across nodes |
| SMK-6 | posv RPC sanity | `getValidators`, `getValidatorPairs*`, `getBlockSigners*`, `getBlockFinality*`, `getCandidates`, `getOwnerByCoinbase` return well-formed data that agrees across the by-hash, by-number, and by-hash-or-number variants |

### Consensus

| ID | Scenario |
|----|----------|
| CON-1 | A validator that misses its turn is replaced out of turn after the PoSV wait (10s, or 20s at a checkpoint) |
| CON-2 | A new candidate is proposed and voted above the cap. It enters the validator set at the expected checkpoint, and its snapshot is taken at the gap block |
| CON-3 | Unvote, resign, and withdraw: the validator leaves the set at the expected checkpoint. Funds stay locked until the withdraw delay, then are released |
| CON-4 | Penalty: a validator that produces fewer than `validatorMinBlockPerEpochCount` blocks shows up in the checkpoint `Penalties` field and is excluded for `penaltyEpochCount` epochs |
| CON-5 | Comeback: a penalized validator that resumes signing returns after `penaltyComebackBlockCount` |
| CON-6 | TIPSigning penalty: a validator that stops sending block-sign transactions is penalized |
| CON-7 | Randomize: secrets are committed in the commit phase and opened in the reveal phase. The derived creator/attestor pairs match `posv_getValidatorPairs*` |
| CON-8 | Finality: block-sign transactions accumulate, and `posv_getBlockFinality*` reaches the expected value for signed blocks |
| CON-9 | Partition and heal: one validator is disconnected, both sides advance or stall as PoSV dictates, and after reconnecting all nodes converge on one canonical chain |
| CON-10 | Validator restart mid-epoch and right at a checkpoint: it resumes producing in turn without forking |
| CON-11 | Fork transitions (`forks.json`): the chain keeps producing and stays consistent across each Viction fork block |

### Execution

| ID | Scenario |
|----|----------|
| EXE-1 | Special transactions (block-sign to 0x89, randomize to 0x90) are included, ordered, and charged as vic-geth specifies. They don't starve normal transactions |
| EXE-2 | Normal txpool behaviour: nonce gaps, replacement by fee, rejections for underpriced or insufficient funds |
| EXE-3 | Ethereum compatibility: legacy and EIP-155 transactions, contract create and revert, EIP-2028 calldata cost, logs and bloom |
| EXE-4 | VRC25 / TRC21 token whose fees are paid by the token issuer: holder transacts with zero native balance and the fee is taken from the token side. Needs the registry in genesis |
| EXE-5 | Zero-gas contract behaviour |
| EXE-6 | Reward split over several epochs with voters: the voter share matches the oracle |

### Data

| ID | Scenario |
|----|----------|
| DAT-1 | A fresh full node syncs from the validators; every block hash and state root matches |
| DAT-2 | Restarting any node keeps the head, snapshot, and state, with no resync and no fork |
| DAT-3 | `geth export` then `geth import` into a fresh datadir reproduces the same head and state root |
| DAT-4 | `debug_setHead` rewinds across a checkpoint; the chain regrows and nodes reconverge |
| DAT-5 | Archive node answers historical `eth_getBalance` / `eth_call` at old blocks; the full node fails or answers per pruning rules |

### RPC

| ID | Scenario |
|----|----------|
| RPC-1 | Every `posv_*` and `posvdebug_*` method: success cases, plus errors for a non-checkpoint block where a checkpoint is required, a future epoch, an unknown hash, and malformed params |
| RPC-2 | `eth_*` conformance on PoSV blocks: block, transaction, and receipt shapes; `eth_getLogs` ranges; `eth_feeHistory` / gas price behaviour |
| RPC-3 | WebSocket `newHeads` / `logs` subscriptions deliver every block, including through a checkpoint |
| RPC-4 | `debug_traceTransaction` / `debug_traceBlock*` on normal and special transactions |
| RPC-5 | GraphQL block and transaction queries agree with JSON-RPC |

## 6. Invariants (checked during every scenario)

- **Agreement:** at every height that all nodes have reached, the block hash and state root are equal.
- **Liveness:** the head advances at least once every `period × N + out-of-turn wait`.
- **Supply:** total supply changes only by checkpoint rewards (and any configured fund events).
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
3. **Execution and RPC:** EXE-1..EXE-3, EXE-6, RPC-1..RPC-4.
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
  vic-geth maintainers.
