# viction-test-suite

End-to-end tests for [vic-geth](../vic-geth). The suite builds vic-geth from a local checkout, starts a
private PoSV network of local geth processes (3 validators, 1 full node, 1 archive node), and checks
consensus, execution, data, and RPC behaviour from the outside. See [spec/README.md](spec/README.md) for scope and
the scenario catalog, and [spec/scenarios/](spec/scenarios/) for each scenario's spec.

## Prerequisites

- [Bun](https://bun.sh) 1.3+
- `go1.18.10` on `PATH` (`go install golang.org/dl/go1.18.10@latest && go1.18.10 download`), or any
  Go 1.18.x set with `GO=...`
- A C compiler (vic-geth's secp256k1 package uses cgo)
- A vic-geth checkout, by default at `../vic-geth`

```sh
bun install
```

## Commands

| Command | What it does |
|---------|--------------|
| `bun run build` | Build `geth` and `evm` from `VIC_GETH_PATH` into `.run/bin/` and record the commit in `.run/bin/BUILD_INFO` |
| `bun test tests/unit` | Helper tests; the genesis test needs the binaries from `bun run build` |
| `bun test tests/smoke` | Smoke tier (SMK-1..6), about 2.5 minutes |
| `bun test tests/consensus/CON-4.test.ts` | One scenario; each consensus scenario starts its own network (3 to 15 minutes) |
| `bun run up` | Start a network and leave it running; prints each node's RPC URL and log file |
| `bun run down` | Stop the network started by `bun run up` |
| `bun run typecheck` | TypeScript type check |

Rebuild after changing vic-geth: the suite always runs the binaries in `.run/bin/`.

## Settings

| Variable | Default | Meaning |
|----------|---------|---------|
| `VIC_GETH_PATH` | `../vic-geth` | vic-geth checkout to build |
| `GO` | `go1.18.10` | Go command used by `bun run build` |
| `PORT_BASE` | `21000` | First port; node *i* uses `PORT_BASE + 10i` (p2p), `+1` (HTTP RPC), `+2` (WebSocket) |
| `GETH_VERBOSITY` | `3` | geth log level for every node (peer removals and block-fetcher drops are always logged at debug level) |
| `KEEP_NETWORK` | unset | `1` leaves the network running after the tests |

Only one network runs at a time: starting one stops geth processes left over from earlier runs.

## Debugging a failed run

Every run gets a directory `.run/run-<timestamp>/`, which is kept after the run:

```
.run/run-<timestamp>/
├── genesis.json         # the generated genesis
├── network.json         # nodes, PIDs, ports, RPC URLs, vic-geth commit
├── <node>.log           # geth output of each node
└── <node>/              # datadirs
```

- Re-run with `KEEP_NETWORK=1 bun test tests/smoke` and query the nodes while they still run
  (`curl` the RPC URLs from `network.json`), then `bun run down`.
- Raise `GETH_VERBOSITY` to 4 or 5 for more detail.
- `.run/current` holds the directory of the latest run.

## How the network is built

- **Genesis:** generated from a profile in `profiles/` (`default.json` unless a test names another)
  and the `viction` section of vic-geth's `params/chainspecs/victest.json`. The validator,
  block-signer, and randomize contracts are deployed by running vic-geth's shipped creation bytecode
  through `evm --create --dump`; the resulting runtime code and storage go into the genesis alloc.
- **Accounts:** derived from the well-known test mnemonic (`test test ... junk`); never use them on a
  public network.
- **Short epochs:** epoch 30, period 2s; the first reward is paid at block 60.
- **Standby validators:** a profile's `standbyValidators` adds mining nodes (`standby-0`, ...) whose
  funded etherbase is not a genesis candidate; scenarios make them validators by proposing them.

## How the tests check results

Expected values come from independent oracles in `src/oracle/`, computed from config, blocks,
receipts, and contract state, never from the `posv_*` method being tested. A background monitor
(`src/invariants/`) checks during every test that all nodes agree on every block, the chain keeps
moving, total supply only grows by the expected rewards, and checkpoint headers are well formed.
