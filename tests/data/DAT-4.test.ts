import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { type Hex, type PublicClient, numberToHex } from "viem";
import { waitFor } from "../../src/chain/wait.ts";
import { publicClientFor } from "../../src/client/clients.ts";
import * as posv from "../../src/client/posv.ts";
import { KEEP_NETWORK } from "../../src/config.ts";
import { InvariantMonitor } from "../../src/invariants/index.ts";
import { type Network, type NetworkNode, heal, partition, startNetwork, waitForHeight } from "../../src/network/network.ts";
import { nextGapBlock } from "../../src/chain/epoch.ts";
import { expectedReward } from "../../src/oracle/rewards.ts";
import { rpc } from "../../src/rpc.ts";

setDefaultTimeout(15 * 60_000);

let network: Network;
let monitor: InvariantMonitor;
let archive: PublicClient;
let lastBlock = 0;

beforeAll(async () => {
  network = await startNetwork("default", { stopOnExit: !KEEP_NETWORK });
  monitor = new InvariantMonitor(network).start();
  archive = publicClientFor(network.archiveNode, network.profile.chainId);
});

afterAll(async () => {
  await monitor?.stop();
  if (!network) return;
  console.log(`[DAT-4] node logs:\n${network.nodes.map((n) => `  ${n.name.padEnd(12)} ${n.logPath}`).join("\n")}`);
  if (KEEP_NETWORK) {
    console.log(`[DAT-4] KEEP_NETWORK=1: network left running; stop it with \`bun run down\``);
    return;
  }
  await network.stop();
});

const head = async (node: NetworkNode) => Number(await rpc<Hex>(node.rpcUrl, "eth_blockNumber"));
const blockAt = (node: NetworkNode, n: number) => rpc<{ hash: Hex; stateRoot: Hex } | null>(node.rpcUrl, "eth_getBlockByNumber", [numberToHex(n), false]);
const canon = (x: unknown) => JSON.stringify(x, (_, v) => (typeof v === "bigint" ? v.toString() : v));

describe("data", () => {
  test("DAT-4 debug_setHead across a gap block and a checkpoint re-syncs to the same chain and consensus state", async () => {
    const { epoch, gap, period } = network.profile.posv;
    const reference = network.validators[0]!;
    const others = (node: NetworkNode) => network.nodes.filter((n) => n !== node && n.role !== "late");
    const blockWait = (blocks: number) => (blocks * period * 3 + 60) * 1000;
    const failures: string[] = [];
    const fail = (msg: string) => failures.push(msg);
    const checkpoint = 2 * epoch;
    const gapBlock = nextGapBlock(epoch + 1, epoch, gap);
    // Full node: after the gap block, before the checkpoint. Archive node: before the gap block.
    const rewinds: [NetworkNode, number][] = [
      [network.fullNode, Math.floor((gapBlock + checkpoint) / 2)],
      [network.archiveNode, gapBlock - 2],
    ];

    // Step 1.
    await waitForHeight(network, checkpoint + 10, blockWait(checkpoint + 10));

    for (const [node, target] of rewinds) {
      // Steps 2-3 and criterion 1: rewind while cut off from its peers, so nothing re-imports before the check.
      const logFrom = (await Bun.file(node.logPath).text()).length;
      monitor.exclude(node);
      await partition(network, [node], others(node));
      await rpc<null>(node.rpcUrl, "debug_setHead", [numberToHex(target)]);
      const rewoundHead = await head(node);
      const next = await blockAt(node, target + 1);
      if (rewoundHead !== target) fail(`${node.name}: head ${rewoundHead} right after debug_setHead(${target})`);
      if (next !== null) fail(`${node.name}: block ${target + 1} is still served after debug_setHead(${target})`);

      // Step 4 and criterion 2: reconnect and re-sync within 2 minutes.
      await heal(network, [node], others(node));
      const goal = await head(reference);
      const startedAt = Date.now();
      await waitFor(async () => ((await head(node)) >= goal ? true : undefined), { timeoutMs: 120_000, what: `${node.name} to re-sync to block ${goal}` }).catch(async (err: Error) => {
        const stalled = (await Bun.file(node.logPath).text()).slice(logFrom).includes("Waiting for gap block");
        throw stalled ? new Error(`${err.message}; ${node.name} logged "Waiting for gap block": .agents/status.md blocker 3`) : err;
      });
      console.log(`[DAT-4] ${node.name}: rewound to ${target}, re-synced to ${goal} in ${Math.round((Date.now() - startedAt) / 1000)}s`);
      monitor.include(node);
      for (let n = 0; n <= goal; n++) {
        const [a, b] = await Promise.all([blockAt(node, n), blockAt(reference, n)]);
        if (a?.hash !== b?.hash || a?.stateRoot !== b?.stateRoot) {
          fail(`${node.name} block ${n} after re-sync: ${a?.hash}/${a?.stateRoot}, ${reference.name} ${b?.hash}/${b?.stateRoot}`);
          break;
        }
      }

      // Criterion 3: consensus state at and around the checkpoint equals validator-0's.
      const signersAt = goal;
      for (const [method, params] of [
        ["posv_getSnapshot", [numberToHex(checkpoint)]],
        ["posv_getValidators", [numberToHex(checkpoint)]],
        ["posv_getSigners", [numberToHex(signersAt)]],
        ["posv_getRewardByNumber", [numberToHex(checkpoint)]],
      ] as const) {
        const [a, b] = await Promise.all([rpc<unknown>(node.rpcUrl, method, [...params]), rpc<unknown>(reference.rpcUrl, method, [...params])]);
        if (canon(a) !== canon(b)) fail(`${node.name} ${method}(${params}) differs from ${reference.name}: ${canon(a)} vs ${canon(b)}`);
      }

      // Criterion 4.
      const log = (await Bun.file(node.logPath).text()).slice(logFrom);
      for (const marker of ["BAD BLOCK", "validators mismatch", "Waiting for gap block"]) if (log.includes(marker)) fail(`${node.name} logged "${marker}" after the rewind`);
    }

    // Criterion 3, oracle side: the reward at the checkpoint on both re-synced nodes equals the oracle's.
    const oracle = await expectedReward(archive, network.genesis, checkpoint);
    if (!oracle) throw new Error(`setup: no reward at ${checkpoint}`);
    const byKey = <T>(entries: [string, T][]) => Object.fromEntries(entries.map(([k, v]) => [k.toLowerCase(), v] as [string, T]).sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0)));
    const want = canon({
      rewards: byKey([...oracle.rewards].map(([v, m]) => [v, byKey([...m])])),
      signers: byKey([...oracle.signers].map(([v, x]) => [v, { sign: x.sign, reward: x.reward }])),
    });
    for (const [node] of rewinds) {
      const got = await posv.getReward(node.rpcUrl, "number", { number: checkpoint });
      const normalized = canon({
        rewards: byKey(Object.entries(got.rewards).map(([v, m]) => [v, byKey(Object.entries(m))])),
        signers: byKey(Object.entries(got.signers).map(([v, x]) => [v, { sign: x.sign, reward: x.reward }])),
      });
      if (normalized !== want) fail(`${node.name} reward at ${checkpoint}: ${normalized}, oracle ${want}`);
    }

    lastBlock = await head(reference);
    expect(failures).toEqual([]);
  });

  test("invariants held throughout", async () => {
    await waitFor(async () => (monitor.checkedUpTo >= lastBlock ? true : undefined), {
      timeoutMs: 90_000,
      what: `the invariant monitor to check block ${lastBlock} (checked up to ${monitor.checkedUpTo})`,
    });
    monitor.assertClean();
  });
});
