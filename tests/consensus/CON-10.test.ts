import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { type Address, type Hex, type PublicClient, numberToHex } from "viem";
import { checkpointOf } from "../../src/chain/epoch.ts";
import { recoverCreator, validatorsFromExtra } from "../../src/chain/header.ts";
import { waitFor } from "../../src/chain/wait.ts";
import { getPosvHeader } from "../../src/client/blocks.ts";
import { publicClientFor } from "../../src/client/clients.ts";
import { KEEP_NETWORK } from "../../src/config.ts";
import { InvariantMonitor } from "../../src/invariants/index.ts";
import { type Network, type NetworkNode, restartNode, startNetwork, stopNode, waitForHeight } from "../../src/network/network.ts";
import { turnOf } from "../../src/oracle/turn.ts";
import { rpc } from "../../src/rpc.ts";

setDefaultTimeout(10 * 60_000);

let network: Network;
let monitor: InvariantMonitor;
let full: PublicClient;
let endBlock = 0;

beforeAll(async () => {
  network = await startNetwork("default", { stopOnExit: !KEEP_NETWORK });
  monitor = new InvariantMonitor(network).start();
  full = publicClientFor(network.fullNode, network.profile.chainId);
});

afterAll(async () => {
  await monitor?.stop();
  if (!network) return;
  console.log(`[CON-10] node logs:\n${network.nodes.map((n) => `  ${n.name.padEnd(12)} ${n.logPath}`).join("\n")}`);
  if (KEEP_NETWORK) {
    console.log(`[CON-10] KEEP_NETWORK=1: network left running; stop it with \`bun run down\``);
    return;
  }
  await network.stop();
});

const fullHead = async () => Number(await rpc<Hex>(network.fullNode.rpcUrl, "eth_blockNumber"));

/** Wait until the full node's head is at least `n`, polling fast so a node can be stopped right after. */
async function waitForFullNode(n: number): Promise<void> {
  const head = await fullHead();
  await waitFor(async () => ((await fullHead()) >= n ? true : undefined), {
    timeoutMs: Math.max(0, n - head + 1) * network.profile.posv.period * 3000 + 60_000,
    intervalMs: 100,
    what: `the full node to reach block ${n}`,
  });
}

function nodeOf(address: Address): NetworkNode {
  const node = network.validators.find((n) => n.account!.address === address);
  if (!node) throw new Error(`${address} is not one of the network's validators`);
  return node;
}

/** Stop a node and start it again at once; returns the block it caught up to. */
async function bounce(node: NetworkNode): Promise<number> {
  await stopNode(node);
  await restartNode(network, node);
  return Number(await rpc<Hex>(node.rpcUrl, "eth_blockNumber"));
}

/** Blocks in from..to that `creator` created in turn, by the turn oracle. */
async function inTurnBlocks(creator: Address, from: number, to: number): Promise<number[]> {
  const { epoch, period } = network.profile.posv;
  const out: number[] = [];
  for (let k = from; k <= to; k++) {
    const header = await getPosvHeader(full, k);
    if ((await recoverCreator(header)) !== creator) continue;
    const validators = validatorsFromExtra((await getPosvHeader(full, checkpointOf(k - 1, epoch))).extraData);
    const parentCreator = await recoverCreator(await getPosvHeader(full, k - 1));
    if (turnOf(validators, parentCreator, k - 1, creator, epoch, period).hops === 0) out.push(k);
  }
  return out;
}

describe("consensus", () => {
  test("CON-10 a validator restarted mid-epoch and at a checkpoint resumes creating blocks in turn without a fork", async () => {
    const { epoch } = network.profile.posv;
    const n = network.validators.length;
    const window = 3 * n;

    // Step 1: mid-epoch restart of the creator of B.
    const b = epoch + 3;
    await waitForFullNode(b);
    const v = await recoverCreator(await getPosvHeader(full, b));
    const vNode = nodeOf(v);
    const r1 = await bounce(vNode);
    console.log(`[CON-10] block ${b} created by ${vNode.name}; restarted it, caught up to block ${r1}`);

    // Step 2: restart of the validator in turn for checkpoint C, at C - 1.
    const c = checkpointOf(r1 + window, epoch) + epoch;
    await waitForFullNode(c - 1);
    const validators = validatorsFromExtra((await getPosvHeader(full, c - epoch)).extraData);
    const parentCreator = await recoverCreator(await getPosvHeader(full, c - 1));
    const w = validators[(validators.indexOf(parentCreator) + 1) % validators.length]!;
    const wNode = nodeOf(w);
    await stopNode(wNode);
    // The case needs W down when C is due; if C already exists, W may have created it before stopping.
    const headAtStop = await fullHead();
    if (headAtStop >= c) throw new Error(`setup: the full node was at block ${headAtStop} when ${wNode.name} stopped, not before checkpoint ${c}`);
    await restartNode(network, wNode);
    const r2 = Number(await rpc<Hex>(wNode.rpcUrl, "eth_blockNumber"));
    console.log(`[CON-10] ${wNode.name} in turn for checkpoint ${c}; restarted it at ${c - 1}, caught up to block ${r2}`);

    // Step 3.
    endBlock = r2 + window;
    await waitForHeight(network, endBlock);

    // Criterion 1: same hash at every block on every node.
    const reference: Hex[] = [];
    for (let k = 1; k <= endBlock; k++) reference.push((await rpc<{ hash: Hex }>(network.fullNode.rpcUrl, "eth_getBlockByNumber", [numberToHex(k), false])).hash);
    for (const node of network.nodes) {
      const mismatches: string[] = [];
      for (let k = 1; k <= endBlock; k++) {
        const { hash } = await rpc<{ hash: Hex }>(node.rpcUrl, "eth_getBlockByNumber", [numberToHex(k), false]);
        if (hash !== reference[k - 1]) mismatches.push(`block ${k}: ${hash}, full node has ${reference[k - 1]}`);
      }
      expect(`${node.name}: ${mismatches.join("; ")}`).toBe(`${node.name}: `);
    }

    // Criterion 2: no node rejected a block.
    for (const node of network.nodes) {
      const bad = await rpc<{ hash: Hex; block: { number: Hex } }[]>(node.rpcUrl, "debug_getBadBlocks");
      expect(`${node.name}: ${bad.map((x) => `${Number(x.block.number)} ${x.hash}`).join(", ")}`).toBe(`${node.name}: `);
    }

    // Criterion 3: both restarted validators create an in-turn block soon after catching up.
    const vInTurn = await inTurnBlocks(v, r1 + 1, r1 + window);
    const wInTurn = await inTurnBlocks(w, r2 + 1, endBlock);
    console.log(`[CON-10] in-turn blocks: ${vNode.name} ${vInTurn.join(", ")} after ${r1}; ${wNode.name} ${wInTurn.join(", ")} after ${r2}`);
    expect(vInTurn.length).toBeGreaterThan(0);
    expect(wInTurn.length).toBeGreaterThan(0);
  });

  test("invariants held throughout", async () => {
    expect(endBlock).toBeGreaterThan(0);
    // The monitor checks a block only once every node is a few blocks past it.
    await waitFor(async () => (monitor.checkedUpTo >= endBlock ? true : undefined), {
      timeoutMs: 60_000,
      what: `the invariant monitor to check block ${endBlock} (checked up to ${monitor.checkedUpTo})`,
    });
    monitor.assertClean();
  });
});
