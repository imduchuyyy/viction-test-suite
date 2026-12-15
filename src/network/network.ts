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

const RPC_APIS = "eth,net,web3,debug,txpool,admin,miner,posv,posvdebug";
const PASSWORD = "viction-test-suite";
const CURRENT_FILE = resolve(RUN_ROOT, "current");

/**
 * `standby`: a mining node whose etherbase is not a genesis candidate (profile.standbyValidators).
 * `late`: a non-mining full node that startNetwork initialises but does not start (profile.lateNodes);
 * a scenario starts it with startLateNode, for example to sync a fresh node.
 */
export type NodeRole = "validator" | "full" | "archive" | "standby" | "late";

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
  /** Etherbase of a validator or standby node. */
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
  /** Genesis validator nodes. */
  validators: NetworkNode[];
  /** Standby validator nodes, empty unless the profile sets standbyValidators. */
  standby: NetworkNode[];
  /** Late nodes, empty unless the profile sets lateNodes; not started until startLateNode. */
  late: NetworkNode[];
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

function planNodes(accounts: Accounts, lateNodes: number): NodePlan[] {
  const validators = accounts.validators.map((account, i): NodePlan => ({ name: `validator-${i}`, role: "validator", index: i, account }));
  const n = validators.length;
  // Standby and late nodes come last, so the other nodes keep their ports and node keys.
  const standby = accounts.standby.map((account, i): NodePlan => ({ name: `standby-${i}`, role: "standby", index: n + 2 + i, account }));
  const late = Array.from({ length: lateNodes }, (_, i): NodePlan => ({ name: `late-${i}`, role: "late", index: n + 2 + standby.length + i }));
  return [...validators, { name: "full", role: "full", index: n }, { name: "archive", role: "archive", index: n + 1 }, ...standby, ...late];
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
  if ((node.role === "validator" || node.role === "standby") && node.account) {
    const addr = node.account.address;
    args.push("--mine", "--miner.etherbase", addr, "--unlock", addr, "--password", passwordFile, "--allow-insecure-unlock");
  }
  // The archive node also accepts pre-EIP-155 transactions over RPC (EXE-3); the full node keeps
  // geth's default and rejects them.
  if (node.role === "archive") args.push("--gcmode", "archive", "--rpc.allow-unprotected-txs");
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
  const accounts = deriveAccounts(profile.validators, profile.standbyValidators ?? 0);
  const runDir = resolve(RUN_ROOT, `run-${new Date().toISOString().replace(/[:.]/g, "-")}`);
  await mkdir(runDir, { recursive: true });
  console.log(`[network] run dir ${runDir}`);
  console.log(`[network] vic-geth ${build.commit}${build.dirty ? " (dirty)" : ""} from ${build.vicGethPath}`);

  const plans = planNodes(accounts, profile.lateNodes ?? 0);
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
    // A late node is initialised but not started, so waits and the monitor leave it out.
    stopped: p.role === "late" ? true : undefined,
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
    if (node.role === "late") continue;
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
    standby: nodes.filter((n) => n.role === "standby"),
    late: nodes.filter((n) => n.role === "late"),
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
 * Start a node stopped with stopNode again, with the same datadir, keys, and flags, and wait until it
 * serves the genesis, has a peer, and has caught up with the head the running nodes had when it was
 * started. Only then is it marked running again, so waits and the invariant monitor don't query it
 * while it starts.
 */
export async function restartNode(network: Network, node: NetworkNode, timeoutMs = 120_000): Promise<void> {
  if (!node.stopped) throw new Error(`${node.name} is not stopped`);
  if (await isOurGeth(node.pid)) throw new Error(`${node.name} (pid ${node.pid}) is still running`);
  const index = network.nodes.indexOf(node);
  const heads = await Promise.all(runningNodes(network).map(async (n) => Number(await rpc<Hex>(n.rpcUrl, "eth_blockNumber"))));
  const target = Math.min(...heads);
  const passwordFile = resolve(network.runDir, "password");
  node.pid = spawnDetached(gethArgs(node, network.profile.chainId, passwordFile, deriveNodeKey(index).keyHex), node.logPath);
  await writeState(network);
  // The node's static list holds only the nodes before it. The nodes after it redial it only after
  // their dial backoff (about 35s since their failed dial at the stop), so the restarted node dials them.
  // A node before it may also hold it as static (startup link repair) and redial on its own backoff.
  const later = runningNodes(network).filter((n) => network.nodes.indexOf(n) > index);
  let dialed = later.length === 0;
  await waitFor(
    async () => {
      await assertNodeAlive(node);
      const genesis = await rpc<{ hash: Hex }>(node.rpcUrl, "eth_getBlockByNumber", ["0x0", false]);
      if (genesis.hash !== network.genesisHash) throw new WaitAbort(`${node.name} serves genesis ${genesis.hash}, expected ${network.genesisHash}`);
      if (!dialed) {
        for (const other of later) await rpc<boolean>(node.rpcUrl, "admin_addPeer", [other.enode]);
        dialed = true;
      }
      const peers = await rpc<unknown[]>(node.rpcUrl, "admin_peers");
      const head = Number(await rpc<Hex>(node.rpcUrl, "eth_blockNumber"));
      return peers.length > 0 && head >= target ? true : undefined;
    },
    { timeoutMs, intervalMs: 500, what: `${node.name} to restart, get a peer, and catch up to block ${target}` },
  );
  node.stopped = false;
  console.log(`[network] ${node.name} restarted (pid ${node.pid}) and caught up to block ${target}`);
}

/** Stop or start block creation on a validator node; the node keeps running, attesting, and signing blocks. */
export async function setMining(node: NetworkNode, on: boolean): Promise<void> {
  if (on) await rpc<null>(node.rpcUrl, "miner_start", []);
  else await rpc<null>(node.rpcUrl, "miner_stop", []);
  const mining = await rpc<boolean>(node.rpcUrl, "eth_mining");
  if (mining !== on) throw new Error(`${node.name}: eth_mining is ${mining} after ${on ? "miner_start" : "miner_stop"}`);
}

/**
 * Start a late node (profile.lateNodes) from its genesis-only datadir and wait until it serves the genesis
 * and has a peer. It dials every node before it itself. The node stays marked stopped, so waits and the
 * invariant monitor leave it out, until the scenario calls markRunning (for example once it has synced).
 */
export async function startLateNode(network: Network, node: NetworkNode, timeoutMs = 60_000): Promise<void> {
  if (node.role !== "late") throw new Error(`${node.name} is not a late node`);
  if (await isOurGeth(node.pid)) throw new Error(`${node.name} (pid ${node.pid}) is already running`);
  const index = network.nodes.indexOf(node);
  node.pid = spawnDetached(gethArgs(node, network.profile.chainId, resolve(network.runDir, "password"), deriveNodeKey(index).keyHex), node.logPath);
  await writeState(network);
  await waitFor(
    async () => {
      await assertNodeAlive(node);
      const genesis = await rpc<{ hash: Hex }>(node.rpcUrl, "eth_getBlockByNumber", ["0x0", false]);
      if (genesis.hash !== network.genesisHash) throw new WaitAbort(`${node.name} serves genesis ${genesis.hash}, expected ${network.genesisHash}`);
      return (await rpc<unknown[]>(node.rpcUrl, "admin_peers")).length > 0 ? true : undefined;
    },
    { timeoutMs, intervalMs: 500, what: `${node.name} to start and get a peer` },
  );
  console.log(`[network] ${node.name} started (pid ${node.pid})`);
}

/** Put a started node back into waits and the invariant monitor. */
export function markRunning(node: NetworkNode): void {
  node.stopped = false;
}

/**
 * Crash a node: SIGKILL, no clean shutdown. Like stopNode, the node is marked stopped first; restartNode
 * starts it again.
 */
export async function killNode(node: NetworkNode, timeoutMs = 10_000): Promise<void> {
  if (!(await isOurGeth(node.pid))) throw new Error(`${node.name} (pid ${node.pid}) is not running`);
  node.stopped = true;
  process.kill(node.pid, "SIGKILL");
  await waitFor(async () => (isAlive(node.pid) ? undefined : true), { timeoutMs, intervalMs: 100, what: `${node.name} to exit after SIGKILL` });
}

/** devp2p node ID of a node, as admin_peers reports it (the enode's public key). */
const nodeId = (node: NetworkNode) => node.enode.slice("enode://".length, node.enode.indexOf("@"));

/** Whether `a` has `b` as a peer, by admin_peers on `a`. */
async function connected(a: NetworkNode, b: NetworkNode, opts: { timeoutMs?: number } = {}): Promise<boolean> {
  const peers = await rpc<{ id: string; enode: string }[]>(a.rpcUrl, "admin_peers", [], opts);
  return peers.some((p) => p.enode.includes(nodeId(b)) || p.id === nodeId(b));
}

/**
 * Cut every link between `groupA` and `groupB`: admin_removePeer on both ends, because RemovePeer only
 * drops the static entry on the node it runs on and the other end would redial. Waits until no node of
 * one group has a peer in the other.
 */
export async function partition(network: Network, groupA: NetworkNode[], groupB: NetworkNode[], timeoutMs = 30_000): Promise<void> {
  // The later node of each pair holds the earlier one in static-nodes.json and would redial it, so it
  // drops its static entry first. A redial already in flight can still connect; the wait removes again.
  const pairs = groupA.flatMap((a) => groupB.map((b) => (network.nodes.indexOf(a) > network.nodes.indexOf(b) ? [a, b] : [b, a]) as [NetworkNode, NetworkNode]));
  const removeAll = async () => {
    for (const [later, earlier] of pairs) {
      await rpc<boolean>(later.rpcUrl, "admin_removePeer", [earlier.enode]);
      await rpc<boolean>(earlier.rpcUrl, "admin_removePeer", [later.enode]);
    }
  };
  await removeAll();
  await waitFor(
    async () => {
      for (const [x, y] of pairs) {
        if ((await connected(x, y)) || (await connected(y, x))) {
          await removeAll();
          return undefined;
        }
      }
      return true;
    },
    { timeoutMs, intervalMs: 500, what: `the partition between ${groupA.map((n) => n.name)} and ${groupB.map((n) => n.name)} to take effect` },
  );
  console.log(`[network] partitioned ${groupA.map((n) => n.name).join(",")} | ${groupB.map((n) => n.name).join(",")}`);
}

/**
 * Reconnect every pair across `groupA` and `groupB`. Only the later node of each pair (in the network's
 * node order) dials, as in the static-node setup: two nodes dialing each other at once drop both links.
 */
export async function heal(network: Network, groupA: NetworkNode[], groupB: NetworkNode[], timeoutMs = 90_000): Promise<void> {
  const pairs = groupA.flatMap((a) => groupB.map((b) => (network.nodes.indexOf(a) > network.nodes.indexOf(b) ? [a, b] : [b, a]) as [NetworkNode, NetworkNode]));
  for (const [dialer, target] of pairs) await rpc<boolean>(dialer.rpcUrl, "admin_addPeer", [target.enode]);
  await waitFor(
    async () => {
      for (const [dialer, target] of pairs) if (!(await connected(dialer, target))) return undefined;
      return true;
    },
    { timeoutMs, intervalMs: 500, what: `${groupA.map((n) => n.name)} and ${groupB.map((n) => n.name)} to reconnect` },
  );
  console.log(`[network] healed ${groupA.map((n) => n.name).join(",")} | ${groupB.map((n) => n.name).join(",")}`);
}

/** Persist the network's nodes (PIDs included) to <runDir>/network.json, for cleanup by later runs. */
async function writeState(network: Network): Promise<void> {
  const state: NetworkState = {
    runDir: network.runDir,
    profileName: network.profileName,
    build: network.build,
    genesisHash: network.genesisHash,
    nodes: network.nodes,
  };
  await Bun.write(resolve(network.runDir, "network.json"), JSON.stringify(state, null, 2));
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

/** Startup waits this long for the static dials before repairing the links still missing. */
const REPAIR_LINKS_AFTER_MS = 2_000;
/** Per-call limit for the RPCs of the readiness wait, so one stuck call cannot hang startup. */
const READY_RPC_TIMEOUT_MS = 5_000;

/**
 * The node that should dial to repair a missing startup link between nodes i and j (indexes in the
 * network's node order). Each node's static-nodes.json lists the nodes before it, so the later node made
 * the failed dial; geth keeps it in its dial history for 35 s and refuses to redial before then, even on
 * admin_addPeer. The earlier node has never dialed the later one, so it can connect at once.
 */
export function linkRepairDialer(i: number, j: number): { dialer: number; target: number } {
  if (i === j) throw new Error(`no link from node ${i} to itself`);
  return i < j ? { dialer: i, target: j } : { dialer: j, target: i };
}

async function waitReady(network: Network): Promise<void> {
  const started = network.nodes.filter((n) => n.role !== "late");
  const expectedPeers = started.length - 1;
  // A later node's first static dial can reach an earlier node a few ms before its P2P listener is up
  // ("connection refused"), and geth then waits 35 s (about 17 blocks) to redial. After
  // REPAIR_LINKS_AFTER_MS the earlier node dials each link still missing. That link then becomes static
  // on both ends; partition and heal handle both ends. Blocker 2 is unaffected: validator-0 seals block 1
  // within a second of starting, before any repair.
  let ready = false;
  let repaired = 0;
  const repairer = (async () => {
    await Bun.sleep(REPAIR_LINKS_AFTER_MS);
    const opts = { timeoutMs: READY_RPC_TIMEOUT_MS };
    while (!ready) {
      for (let j = 1; j < started.length && !ready; j++) {
        for (let i = 0; i < j && !ready; i++) {
          const [a, b] = [started[i]!, started[j]!];
          const linked = await connected(a, b, opts).catch(() => true);
          if (linked) continue;
          const { dialer, target } = linkRepairDialer(i, j);
          await rpc<boolean>(started[dialer]!.rpcUrl, "admin_addPeer", [started[target]!.enode], opts).catch(() => false);
          repaired++;
        }
      }
      await Bun.sleep(2_000);
    }
  })();
  try {
    await waitReadyPeers(network, started, expectedPeers);
  } finally {
    ready = true;
    await repairer;
  }
  if (repaired > 0) console.log(`[network] repaired missing startup peer links with ${repaired} admin_addPeer call(s) from the earlier node`);
}

async function waitReadyPeers(network: Network, started: NetworkNode[], expectedPeers: number): Promise<void> {
  const opts = { timeoutMs: READY_RPC_TIMEOUT_MS };
  await Promise.all(
    started.map((node) =>
      waitFor(
        async () => {
          await assertNodeAlive(node);
          const genesis = await rpc<{ hash: Hex }>(node.rpcUrl, "eth_getBlockByNumber", ["0x0", false], opts);
          if (genesis.hash !== network.genesisHash) {
            throw new WaitAbort(`${node.name} serves genesis ${genesis.hash}, expected ${network.genesisHash}`);
          }
          const peers = await rpc<unknown[]>(node.rpcUrl, "admin_peers", [], opts);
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
