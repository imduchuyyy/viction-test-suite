import { existsSync, readdirSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import type { Hex } from "viem";
import { type BuildInfo, readBuildInfo } from "../build/index.ts";
import { WaitAbort, waitFor } from "../chain/wait.ts";
import { GETH_BIN, GETH_VERBOSITY, PORT_BASE, RUN_ROOT } from "../config.ts";
import { type Accounts, type KeyedAccount, deriveAccounts, deriveNodeKey } from "../genesis/accounts.ts";
import { type Genesis, generateGenesis } from "../genesis/index.ts";
import { importAccount, initDatadir } from "../geth.ts";
import { type Profile, loadProfile } from "../profile.ts";
import { rpc } from "../rpc.ts";
import { assertPortsFree } from "./ports.ts";
import { isAlive, isOurGeth, isOurGethSync, spawnDetached, stopProcess, tail } from "./process.ts";

const RPC_APIS = "eth,net,web3,debug,txpool,admin,posv,posvdebug";
const PASSWORD = "viction-test-suite";
const CURRENT_FILE = resolve(RUN_ROOT, "current");

export type NodeRole = "validator" | "full" | "archive";

export interface NetworkNode {
  name: string;
  role: NodeRole;
  datadir: string;
  logPath: string;
  p2pPort: number;
  rpcUrl: string;
  wsUrl: string;
  enode: string;
  pid: number;
  /** Etherbase of a validator node. */
  account?: KeyedAccount;
  /** Set by stopNode: the node was stopped on purpose and is left out of waits and invariant checks. */
  stopped?: boolean;
}

/** Everything about a running network, persisted as <runDir>/network.json. */
export interface NetworkState {
  runDir: string;
  profileName: string;
  build: BuildInfo;
  genesisHash: Hex;
  nodes: NetworkNode[];
}

export interface Network extends NetworkState {
  profile: Profile;
  genesis: Genesis;
  accounts: Accounts;
  validators: NetworkNode[];
  fullNode: NetworkNode;
  archiveNode: NetworkNode;
  /** Stop every node of this network. */
  stop(): Promise<void>;
}

interface NodePlan {
  name: string;
  role: NodeRole;
  index: number;
  account?: KeyedAccount;
}

function planNodes(accounts: Accounts): NodePlan[] {
  const validators = accounts.validators.map((account, i): NodePlan => ({ name: `validator-${i}`, role: "validator", index: i, account }));
  const n = validators.length;
  return [...validators, { name: "full", role: "full", index: n }, { name: "archive", role: "archive", index: n + 1 }];
}

function gethArgs(node: NetworkNode, chainId: number, passwordFile: string, nodeKeyHex: string): string[] {
  const httpPort = new URL(node.rpcUrl).port;
  const wsPort = new URL(node.wsUrl).port;
  const args = [
    GETH_BIN,
    "--datadir", node.datadir,
    "--networkid", String(chainId),
    "--port", String(node.p2pPort),
    "--nodiscover",
    "--nat", "none",
    "--nodekeyhex", nodeKeyHex,
    "--ipcdisable",
    "--syncmode", "full",
    "--http", "--http.addr", "127.0.0.1", "--http.port", httpPort, "--http.api", RPC_APIS, "--http.vhosts", "*",
    "--ws", "--ws.addr", "127.0.0.1", "--ws.port", wsPort, "--ws.api", RPC_APIS, "--ws.origins", "*",
    "--verbosity", GETH_VERBOSITY,
    // Always log why peers are removed or dropped by the block fetcher; these are Debug-level in geth.
    "--vmodule", "p2p/server.go=4,eth/fetcher/block_fetcher.go=4",
  ];
  if (node.role === "validator" && node.account) {
    const addr = node.account.address;
    args.push("--mine", "--miner.etherbase", addr, "--unlock", addr, "--password", passwordFile, "--allow-insecure-unlock");
  }
  if (node.role === "archive") args.push("--gcmode", "archive");
  if (node.role === "full") args.push("--graphql");
  return args;
}

export interface StartOptions {
  /**
   * Kill the nodes when this process exits (normally, on error, or on Ctrl-C), including during
   * startup. `bun run up` passes false so the network outlives it.
   */
  stopOnExit: boolean;
}

/**
 * Generate a genesis, initialise every node, start them, and wait until they are all peered and
 * agree on the genesis block. Kills geth processes left over from earlier runs first.
 */
export async function startNetwork(profileName: string, opts: StartOptions): Promise<Network> {
  const build = await readBuildInfo();
  await killLeftovers();

  const profile = await loadProfile(profileName);
  const accounts = deriveAccounts(profile.validators);
  const runDir = resolve(RUN_ROOT, `run-${new Date().toISOString().replace(/[:.]/g, "-")}`);
  await mkdir(runDir, { recursive: true });
  console.log(`[network] run dir ${runDir}`);
  console.log(`[network] vic-geth ${build.commit}${build.dirty ? " (dirty)" : ""} from ${build.vicGethPath}`);

  const plans = planNodes(accounts);
  const ports = plans.map((p) => ({ p2p: PORT_BASE + p.index * 10, http: PORT_BASE + p.index * 10 + 1, ws: PORT_BASE + p.index * 10 + 2 }));
  await assertPortsFree(ports.flatMap((p) => [p.p2p, p.http, p.ws]));

  const genesis = await generateGenesis(profile, accounts, runDir);
  const genesisPath = resolve(runDir, "genesis.json");
  await Bun.write(genesisPath, JSON.stringify(genesis, null, 2));
  const passwordFile = resolve(runDir, "password");
  await Bun.write(passwordFile, PASSWORD);

  const nodeKeys = plans.map((p) => deriveNodeKey(p.index));
  const nodes: NetworkNode[] = plans.map((p, i) => ({
    name: p.name,
    role: p.role,
    datadir: resolve(runDir, p.name),
    logPath: resolve(runDir, `${p.name}.log`),
    p2pPort: ports[i]!.p2p,
    rpcUrl: `http://127.0.0.1:${ports[i]!.http}`,
    wsUrl: `ws://127.0.0.1:${ports[i]!.ws}`,
    enode: `enode://${nodeKeys[i]!.id}@127.0.0.1:${ports[i]!.p2p}`,
    pid: 0,
    account: p.account,
  }));

  const hashes = new Set<Hex>();
  for (const node of nodes) {
    hashes.add(await initDatadir(node.datadir, genesisPath));
    if (node.account) await importAccount(node.datadir, node.account.privateKey, passwordFile);
    // Each node dials only the nodes before it, so exactly one side dials each pair. When two nodes
    // dial each other at the same moment, vic-geth drops both connections ("already connected") and
    // keeps rejecting their redials, leaving the pair unconnected for good.
    const peers = nodes.slice(0, nodes.indexOf(node)).map((other) => other.enode);
    // vic-geth's instance dir is named after its client identifier (cmd/geth/main.go), not "geth".
    await Bun.write(resolve(node.datadir, "vic-geth", "static-nodes.json"), JSON.stringify(peers, null, 2));
  }
  if (hashes.size !== 1) throw new Error(`nodes initialised with different genesis hashes: ${[...hashes].join(", ")}`);
  const genesisHash = [...hashes][0]!;

  const state: NetworkState = { runDir, profileName, build, genesisHash, nodes };
  await Bun.write(CURRENT_FILE, runDir);
  if (opts.stopOnExit) killOnExit(nodes);
  for (const [i, node] of nodes.entries()) {
    node.pid = spawnDetached(gethArgs(node, profile.chainId, passwordFile, nodeKeys[i]!.keyHex), node.logPath);
    // Record every PID as soon as it exists, so a failed start can still be cleaned up later.
    await Bun.write(resolve(runDir, "network.json"), JSON.stringify(state, null, 2));
  }

  const network: Network = {
    ...state,
    profile,
    genesis,
    accounts,
    validators: nodes.filter((n) => n.role === "validator"),
    fullNode: nodes.find((n) => n.role === "full")!,
    archiveNode: nodes.find((n) => n.role === "archive")!,
    stop: () => stopNodes(nodes),
  };
  try {
    await waitReady(network);
  } catch (err) {
    await network.stop();
    throw err;
  }
  console.log(`[network] ${nodes.length} nodes up and peered, genesis ${genesisHash}`);
  return network;
}

/** Throw WaitAbort with the log tail if the node's process has exited. */
export async function assertNodeAlive(node: NetworkNode): Promise<void> {
  if (!isAlive(node.pid)) {
    throw new WaitAbort(`${node.name} (pid ${node.pid}) exited; last log lines:\n${await tail(node.logPath)}`);
  }
}

/** Nodes not stopped with stopNode. */
export function runningNodes(network: Network): NetworkNode[] {
  return network.nodes.filter((n) => !n.stopped);
}

/**
 * Stop one node (SIGTERM, SIGKILL after a grace period) and wait for its process to exit. The node is
 * marked stopped first, so waits and the invariant monitor stop querying it before it goes away.
 */
export async function stopNode(node: NetworkNode): Promise<void> {
  node.stopped = true;
  await stopProcess(node.pid);
  if (isAlive(node.pid)) throw new Error(`${node.name} (pid ${node.pid}) is still alive after stopping it`);
}

/**
 * Wait until every running node's head is at least `height`; fails fast if a running node exits.
 * The default timeout allows three periods per block plus the longest out-of-turn wait.
 */
export async function waitForHeight(network: Network, height: number, timeoutMs?: number): Promise<void> {
  if (timeoutMs === undefined) {
    const head = Number(await rpc<Hex>(network.fullNode.rpcUrl, "eth_blockNumber"));
    timeoutMs = Math.max(0, height - head) * network.profile.posv.period * 3000 + 60_000;
  }
  await waitFor(
    async () => {
      const heads = await Promise.all(
        runningNodes(network).map(async (node) => {
          await assertNodeAlive(node);
          return Number(await rpc<Hex>(node.rpcUrl, "eth_blockNumber"));
        }),
      );
      return Math.min(...heads) >= height ? true : undefined;
    },
    { timeoutMs, intervalMs: 500, what: `all running nodes to reach block ${height}` },
  );
}

async function waitReady(network: Network): Promise<void> {
  const expectedPeers = network.nodes.length - 1;
  await Promise.all(
    network.nodes.map((node) =>
      waitFor(
        async () => {
          await assertNodeAlive(node);
          const genesis = await rpc<{ hash: Hex }>(node.rpcUrl, "eth_getBlockByNumber", ["0x0", false]);
          if (genesis.hash !== network.genesisHash) {
            throw new WaitAbort(`${node.name} serves genesis ${genesis.hash}, expected ${network.genesisHash}`);
          }
          const peers = await rpc<unknown[]>(node.rpcUrl, "admin_peers");
          return peers.length >= expectedPeers ? true : undefined;
        },
        // Static peers that drop are redialled only after a backoff of 30s or more, so allow two rounds.
        { timeoutMs: 120_000, intervalMs: 500, what: `${node.name} to serve RPC and reach ${expectedPeers} peers` },
      ),
    ),
  );
}

async function stopNodes(nodes: NetworkNode[]): Promise<void> {
  await Promise.all(nodes.map((n) => stopProcess(n.pid)));
}

/** Kill nodes of the network that `bun run up` left running, if any. */
export async function stopCurrentNetwork(): Promise<void> {
  if (!existsSync(CURRENT_FILE)) {
    console.log("[network] no network recorded in .run/current");
    return;
  }
  const runDir = (await Bun.file(CURRENT_FILE).text()).trim();
  await stopRun(runDir);
}

async function stopRun(runDir: string): Promise<void> {
  const statePath = resolve(runDir, "network.json");
  if (!existsSync(statePath)) return;
  const state = (await Bun.file(statePath).json()) as NetworkState;
  const running = [];
  for (const node of state.nodes) if (await isOurGeth(node.pid)) running.push(node);
  if (running.length > 0) console.log(`[network] stopping ${running.map((n) => n.name).join(", ")} from ${runDir}`);
  await stopNodes(running);
}

/** Stop geth processes of every earlier run still alive, so ports and CPU are free. */
async function killLeftovers(): Promise<void> {
  if (!existsSync(RUN_ROOT)) return;
  for (const entry of readdirSync(RUN_ROOT)) {
    if (entry.startsWith("run-")) await stopRun(resolve(RUN_ROOT, entry));
  }
}

/**
 * SIGKILL the nodes when this process exits (normally, on error, or on Ctrl-C). Exit handlers must be
 * synchronous, hence SIGKILL. Nodes not spawned yet have pid 0 and are skipped.
 */
function killOnExit(nodes: NetworkNode[]): void {
  const kill = () => {
    for (const node of nodes) if (isOurGethSync(node.pid)) process.kill(node.pid, "SIGKILL");
  };
  process.once("exit", kill);
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, () => {
      kill();
      process.exit(130);
    });
  }
}
