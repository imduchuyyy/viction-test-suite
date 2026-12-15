import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { type Hex, type PublicClient, encodeFunctionData, getAddress, numberToHex } from "viem";
import { waitFor } from "../../src/chain/wait.ts";
import { publicClientFor } from "../../src/client/clients.ts";
import * as posv from "../../src/client/posv.ts";
import { KEEP_NETWORK } from "../../src/config.ts";
import { validatorAbi } from "../../src/contracts/index.ts";
import { InvariantMonitor } from "../../src/invariants/index.ts";
import { type Network, type NetworkNode, startNetwork, waitForHeight } from "../../src/network/network.ts";
import { expectedReward } from "../../src/oracle/rewards.ts";
import { RpcError, rpc } from "../../src/rpc.ts";

setDefaultTimeout(20 * 60_000);

/** geth full nodes keep the state of this many recent blocks in memory (core.TriesInMemory). */
const TRIES_IN_MEMORY = 128;

let network: Network;
let monitor: InvariantMonitor;
let archiveClient: PublicClient;
let lastBlock = 0;

beforeAll(async () => {
  network = await startNetwork("default", { stopOnExit: !KEEP_NETWORK });
  monitor = new InvariantMonitor(network).start();
  archiveClient = publicClientFor(network.archiveNode, network.profile.chainId);
});

afterAll(async () => {
  await monitor?.stop();
  if (!network) return;
  console.log(`[DAT-5] node logs:\n${network.nodes.map((n) => `  ${n.name.padEnd(12)} ${n.logPath}`).join("\n")}`);
  if (KEEP_NETWORK) {
    console.log(`[DAT-5] KEEP_NETWORK=1: network left running; stop it with \`bun run down\``);
    return;
  }
  await network.stop();
});

const canon = (x: unknown) => JSON.stringify(x, (_, v) => (typeof v === "bigint" ? v.toString() : v));

/** The call's result, or the error message prefixed with "error: ". */
async function outcome(node: NetworkNode, method: string, params: unknown[]): Promise<string> {
  try {
    return canon(await rpc<unknown>(node.rpcUrl, method, params));
  } catch (err) {
    if (err instanceof RpcError) return `error: ${err.message}`;
    throw err;
  }
}

describe("data", () => {
  test("DAT-5 the archive node serves old state, the full node refuses it, and both agree on blocks and recent state", async () => {
    const { epoch, period } = network.profile.posv;
    const full = network.fullNode;
    const archive = network.archiveNode;
    const validatorContract = getAddress(network.genesis.config.viction.validatorContract);
    const testAccount = network.accounts.testAccounts[0]!.address;
    const validator = network.accounts.validators[0]!.address;
    const failures: string[] = [];
    const fail = (msg: string) => failures.push(msg);

    // Step 1.
    const start = TRIES_IN_MEMORY + 2 * epoch + 2;
    await waitForHeight(network, start, (start * period * 3 + 60) * 1000);
    const recent = Number(await rpc<Hex>(full.rpcUrl, "eth_blockNumber")) - 10;
    const old = epoch + 5;
    const checkpoint = 2 * epoch;
    lastBlock = recent;

    // Criterion 1: block data at every queried block is the same on both nodes.
    for (const n of [old, checkpoint, recent]) {
      const tag = numberToHex(n);
      const [a, b] = await Promise.all([full, archive].map((node) => rpc<{ hash: Hex; transactions: { hash: Hex }[] }>(node.rpcUrl, "eth_getBlockByNumber", [tag, true])));
      if (canon(a) !== canon(b)) fail(`block ${n} differs between the full and archive nodes`);
      for (const tx of a!.transactions) {
        const [ra, rb] = await Promise.all([full, archive].map((node) => outcome(node, "eth_getTransactionReceipt", [tx.hash])));
        if (ra !== rb) fail(`receipt ${tx.hash} in block ${n} differs`);
      }
      const [la, lb] = await Promise.all([full, archive].map((node) => outcome(node, "eth_getLogs", [{ fromBlock: tag, toBlock: tag }])));
      if (la !== lb) fail(`logs of block ${n} differ`);
    }

    // Criterion 2: recent state is the same on both nodes.
    const callData = encodeFunctionData({ abi: validatorAbi, functionName: "getCandidates" });
    const stateQueries = (tag: Hex): [string, unknown[]][] => [
      ["eth_getBalance", [testAccount, tag]],
      ["eth_getBalance", [validator, tag]],
      ["eth_getBalance", [validatorContract, tag]],
      ...[0, 1, 2, 3].map((slot): [string, unknown[]] => ["eth_getStorageAt", [validatorContract, numberToHex(slot), tag]]),
      ["eth_call", [{ to: validatorContract, data: callData }, tag]],
    ];
    for (const [method, params] of stateQueries(numberToHex(recent))) {
      const a = await outcome(full, method, params);
      const b = await outcome(archive, method, params);
      if (a !== b || a.startsWith("error:")) fail(`${method}(${canon(params)}) at ${recent}: full ${a}, archive ${b}`);
    }

    // Criterion 3: old state on the archive node; a missing-state error, not a value, on the full node.
    const oldTag = numberToHex(old);
    for (const [method, params] of [...stateQueries(oldTag), ["eth_getProof", [testAccount, [], oldTag]] as [string, unknown[]]]) {
      const a = await outcome(archive, method, params);
      const f = await outcome(full, method, params);
      if (a.startsWith("error:")) fail(`archive ${method}(${canon(params)}) at ${old}: ${a}`);
      if (!f.includes("missing trie node")) fail(`full ${method}(${canon(params)}) at ${old}: ${f}, want a missing trie node error`);
    }

    // Criterion 4: the reward at checkpoint 60, whose state the full node has pruned.
    const oracle = await expectedReward(archiveClient, network.genesis, checkpoint);
    if (!oracle) throw new Error(`setup: no reward at ${checkpoint}`);
    // vic-geth returns Go maps (keys sorted by hex); the oracle keeps checkpoint order. Compare with every
    // level's keys sorted, case-insensitively.
    const byKey = <T>(entries: [string, T][]) => Object.fromEntries(entries.map(([k, v]) => [k.toLowerCase(), v] as [string, T]).sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0)));
    const want = canon({
      rewards: byKey([...oracle.rewards].map(([v, m]) => [v, byKey([...m])])),
      signers: byKey([...oracle.signers].map(([v, s]) => [v, { sign: s.sign, reward: s.reward }])),
    });
    const normalize = (r: posv.EpochRewardResult) =>
      canon({
        rewards: byKey(Object.entries(r.rewards).map(([v, m]) => [v, byKey(Object.entries(m))])),
        signers: byKey(Object.entries(r.signers).map(([v, s]) => [v, { sign: s.sign, reward: s.reward }])),
      });
    const archiveReward = normalize(await posv.getReward(archive.rpcUrl, "number", { number: checkpoint }));
    if (archiveReward !== want) fail(`archive posv_getRewardByNumber(${checkpoint}): ${archiveReward}, oracle ${want}`);
    let fullReward: string;
    try {
      fullReward = normalize(await posv.getReward(full.rpcUrl, "number", { number: checkpoint }));
      if (fullReward !== want) fail(`full posv_getRewardByNumber(${checkpoint}) returned a different value: ${fullReward}, oracle ${want}`);
    } catch (err) {
      fullReward = `error: ${err instanceof Error ? err.message : err}`;
      if (!fullReward.includes("missing trie node")) fail(`full posv_getRewardByNumber(${checkpoint}): ${fullReward}, want the oracle's value or a missing-state error`);
    }
    console.log(`[DAT-5] recent ${recent}; full node posv_getRewardByNumber(${checkpoint}): ${fullReward.startsWith("error:") ? fullReward : "the oracle's value"}`);

    expect(failures).toEqual([]);
  });

  test("invariants held throughout", async () => {
    await waitFor(async () => (monitor.checkedUpTo >= lastBlock ? true : undefined), {
      timeoutMs: 60_000,
      what: `the invariant monitor to check block ${lastBlock} (checked up to ${monitor.checkedUpTo})`,
    });
    monitor.assertClean();
  });
});
