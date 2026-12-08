import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { type Address, type Hex, type PublicClient, numberToHex } from "viem";
import { recoverCreator } from "../../src/chain/header.ts";
import { waitFor } from "../../src/chain/wait.ts";
import { getPosvHeader } from "../../src/client/blocks.ts";
import { publicClientFor } from "../../src/client/clients.ts";
import { KEEP_NETWORK } from "../../src/config.ts";
import { InvariantMonitor } from "../../src/invariants/index.ts";
import { type Network, runningNodes, setMining, startNetwork, waitForHeight } from "../../src/network/network.ts";
import { checkpointContent, expectedCheckpoint } from "../../src/oracle/penalties.ts";
import { rpc } from "../../src/rpc.ts";

setDefaultTimeout(15 * 60_000);

let network: Network;
let monitor: InvariantMonitor;
let full: PublicClient;
let archive: PublicClient;
let lastCheckpoint = 0;

beforeAll(async () => {
  network = await startNetwork("default", { stopOnExit: !KEEP_NETWORK });
  monitor = new InvariantMonitor(network).start();
  full = publicClientFor(network.fullNode, network.profile.chainId);
  archive = publicClientFor(network.archiveNode, network.profile.chainId);
});

afterAll(async () => {
  await monitor?.stop();
  if (!network) return;
  console.log(`[CON-4] node logs:\n${network.nodes.map((n) => `  ${n.name.padEnd(12)} ${n.logPath}`).join("\n")}`);
  if (KEEP_NETWORK) {
    console.log(`[CON-4] KEEP_NETWORK=1: network left running; stop it with \`bun run down\``);
    return;
  }
  await network.stop();
});

const fullHead = async () => Number(await rpc<Hex>(network.fullNode.rpcUrl, "eth_blockNumber"));

/** Wait for checkpoint `c` on every running node; return its content and the oracle's, as comparable lines. */
async function checkpointLines(c: number): Promise<{ actual: string[]; expected: string[]; penalties: Address[]; validators: Address[] }> {
  await waitForHeight(network, c);
  const hashes = await Promise.all(
    runningNodes(network).map(async (node) => `${node.name} ${(await rpc<{ hash: Hex }>(node.rpcUrl, "eth_getBlockByNumber", [numberToHex(c), false])).hash}`),
  );
  const have = checkpointContent(await getPosvHeader(full, c));
  const want = await expectedCheckpoint(archive, network.genesis, c);
  const reference = hashes[0]!.split(" ")[1];
  console.log(`[CON-4] checkpoint ${c}: penalties [${have.penalties.join(", ")}], validators [${have.validators.join(", ")}]`);
  return {
    actual: [`${c} penalties ${have.penalties.join(",")}`, `${c} validators ${have.validators.join(",")}`, ...hashes.map((h) => `${c} hash ${h}`)],
    expected: [`${c} penalties ${want.penalties.join(",")}`, `${c} validators ${want.validators.join(",")}`, ...hashes.map((h) => `${c} hash ${h.split(" ")[0]} ${reference}`)],
    penalties: have.penalties,
    validators: have.validators,
  };
}

describe("consensus", () => {
  test("CON-4 a validator that creates no block in an epoch is penalized and left out for penaltyEpochCount more epochs", async () => {
    const { epoch, gap } = network.profile.posv;
    const penaltyEpochs = Number(network.genesis.config.viction.penaltyEpochCount);
    const xNode = network.validators[1]!;
    const x = xNode.account!.address;

    // Step 1: X stops creating blocks before the second epoch, and stays online.
    const head = await fullHead();
    await waitFor(async () => ((await fullHead()) >= epoch - gap ? true : undefined), {
      timeoutMs: Math.max(0, epoch - gap - head) * network.profile.posv.period * 3000 + 60_000,
      intervalMs: 200,
      what: `the full node to reach block ${epoch - gap}`,
    });
    await setMining(xNode, false);
    const stoppedAt = await fullHead();
    if (stoppedAt >= epoch) throw new Error(`setup: ${xNode.name}'s miner stopped at block ${stoppedAt}, not before checkpoint ${epoch}`);
    console.log(`[CON-4] ${xNode.name} (${x}) stopped mining at block ${stoppedAt}`);

    // Step 2 and criteria 2-3.
    const actual: string[] = [];
    const expected: string[] = [];
    const penaltiesAt = new Map<number, Address[]>();
    const listed: number[] = [];
    for (let i = 2; i <= 2 + penaltyEpochs; i++) {
      const c = i * epoch;
      const lines = await checkpointLines(c);
      actual.push(...lines.actual);
      expected.push(...lines.expected);
      penaltiesAt.set(c, lines.penalties);
      if (lines.validators.includes(x)) listed.push(c);
      lastCheckpoint = c;
    }
    expect(actual).toEqual(expected);
    expect(penaltiesAt.get(2 * epoch)).toEqual([x]);
    for (let i = 3; i <= 2 + penaltyEpochs; i++) expect(penaltiesAt.get(i * epoch)).toEqual([]);
    expect(listed).toEqual([]);

    // Step 3 and criterion 1.
    const byX: number[] = [];
    for (let k = epoch + 1; k <= lastCheckpoint; k++) if ((await recoverCreator(await getPosvHeader(full, k))) === x) byX.push(k);
    expect(byX).toEqual([]);
  });

  test("invariants held throughout", async () => {
    expect(lastCheckpoint).toBeGreaterThan(0);
    await waitFor(async () => (monitor.checkedUpTo >= lastCheckpoint ? true : undefined), {
      timeoutMs: 60_000,
      what: `the invariant monitor to check block ${lastCheckpoint} (checked up to ${monitor.checkedUpTo})`,
    });
    monitor.assertClean();
  });
});
