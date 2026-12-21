import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { type Hex, type PublicClient, numberToHex } from "viem";
import { nextGapBlock } from "../../src/chain/epoch.ts";
import { waitFor } from "../../src/chain/wait.ts";
import { getPosvHeader } from "../../src/client/blocks.ts";
import { publicClientFor } from "../../src/client/clients.ts";
import { KEEP_NETWORK } from "../../src/config.ts";
import { InvariantMonitor } from "../../src/invariants/index.ts";
import { type Network, type NetworkNode, heal, partition, startNetwork, waitForHeight } from "../../src/network/network.ts";
import { checkpointContent, expectedCheckpoint } from "../../src/oracle/penalties.ts";
import { OUT_OF_TURN_WAIT_SECONDS } from "../../src/oracle/turn.ts";
import { rpc } from "../../src/rpc.ts";

setDefaultTimeout(15 * 60_000);

/** Blocks the majority side must add while validator-0 is cut off. */
const PARTITION_BLOCKS = 15;
/**
 * Partition start, in epoch 1: from block epoch + 1 every block needs its paired attestor, so without
 * validator-0 the majority would stall (CON-1).
 */
const PARTITION_AT = 5;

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
  console.log(`[CON-9] node logs:\n${network.nodes.map((n) => `  ${n.name.padEnd(12)} ${n.logPath}`).join("\n")}`);
  if (KEEP_NETWORK) {
    console.log(`[CON-9] KEEP_NETWORK=1: network left running; stop it with \`bun run down\``);
    return;
  }
  await network.stop();
});

const head = async (node: NetworkNode) => Number(await rpc<Hex>(node.rpcUrl, "eth_blockNumber"));
const hashAt = async (node: NetworkNode, n: number) => (await rpc<{ hash: Hex } | null>(node.rpcUrl, "eth_getBlockByNumber", [numberToHex(n), false]))?.hash;

describe("consensus", () => {
  test("CON-9 a validator cut off in epoch 1 and reconnected adopts the majority chain, and checkpoints 30 and 60 do not penalize it", async () => {
    const { epoch, gap, period } = network.profile.posv;
    const n = network.validators.length;
    const v0 = network.validators[0]!;
    const majority = network.nodes.filter((node) => node !== v0 && node.role !== "late");
    const reference = network.validators[1]!;
    const gapBlock = nextGapBlock(1, epoch, gap);
    const failures: string[] = [];
    const fail = (msg: string) => failures.push(msg);

    // Step 1.
    await waitForHeight(network, PARTITION_AT, (PARTITION_AT * period * 3 + 60) * 1000);
    // The majority must finish its blocks before the gap block: from block epoch + 1 it would stall without
    // validator-0's attestations. A slow startup (static redial backoff) can leave too little room.
    const startHead = await head(reference);
    if (startHead + PARTITION_BLOCKS >= gapBlock) {
      throw new Error(`setup: the chain is at ${startHead} when the test starts; ${PARTITION_BLOCKS} partition blocks would pass gap block ${gapBlock} (slow startup peering)`);
    }
    monitor.exclude(v0);
    await partition(network, [v0], majority);
    const majorityStart = await head(reference);
    const v0Start = await head(v0);

    // Step 2 and criterion 1: the majority side advances at the liveness rate, with an out-of-turn wait
    // for each of validator-0's turns it skips.
    const missedTurns = Math.ceil(PARTITION_BLOCKS / n);
    const limitMs = (PARTITION_BLOCKS * period * 3 + missedTurns * OUT_OF_TURN_WAIT_SECONDS) * 1000;
    const startedAt = Date.now();
    await waitFor(async () => ((await head(reference)) >= majorityStart + PARTITION_BLOCKS ? true : undefined), {
      timeoutMs: limitMs,
      what: `the majority side to add ${PARTITION_BLOCKS} blocks past ${majorityStart} during the partition`,
    });
    const majorityEnd = await head(reference);
    console.log(`[CON-9] majority ${majorityStart}..${majorityEnd} in ${Math.round((Date.now() - startedAt) / 1000)}s (limit ${limitMs / 1000}s)`);
    if (majorityEnd >= gapBlock) throw new Error(`setup: the partition reached gap block ${gapBlock} (majority head ${majorityEnd}) before the heal`);
    const v0End = await head(v0);
    const v0Blocks: { number: number; hash: Hex }[] = [];
    for (let b = v0Start + 1; b <= v0End; b++) v0Blocks.push({ number: b, hash: (await hashAt(v0, b))! });
    console.log(`[CON-9] validator-0 alone: head ${v0Start} -> ${v0End}`);
    if (v0Blocks.length > 1) fail(`validator-0 alone added ${v0Blocks.length} blocks (${v0Start + 1}..${v0End}); the recency rule allows 1`);

    // Step 3 and criterion 2: heal; validator-0 adopts the majority chain within 1 minute of the heal starting.
    const healStarted = Date.now();
    await heal(network, [v0], majority);
    const goal = await head(reference);
    const goalHash = await hashAt(reference, goal);
    await waitFor(async () => ((await hashAt(v0, goal)) === goalHash ? true : undefined), {
      timeoutMs: Math.max(1, 60_000 - (Date.now() - healStarted)),
      what: `validator-0 to adopt the majority chain at block ${goal} within 1 minute of the heal starting`,
    });
    console.log(`[CON-9] validator-0 adopted the majority chain ${Math.round((Date.now() - healStarted) / 1000)}s after the heal started`);
    monitor.include(v0);
    for (let b = 0; b <= goal; b++) {
      if ((await hashAt(v0, b)) !== (await hashAt(reference, b))) {
        fail(`validator-0 block ${b} differs from ${reference.name} after the heal`);
        break;
      }
    }
    for (const block of v0Blocks) {
      for (const node of network.nodes.filter((x) => x.role !== "late")) {
        if ((await hashAt(node, block.number)) === block.hash) fail(`validator-0's partition-side block ${block.number} ${block.hash} is canonical on ${node.name}`);
      }
    }

    // Criterion 3: checkpoints 30 and 60 list all validators, match the penalty oracle, and do not
    // penalize validator-0; the chain passes 60.
    const last = 2 * epoch;
    await waitForHeight(network, last + 3, ((last + 3 - goal) * period * 3 + 60) * 1000);
    lastBlock = last + 3;
    const sort = (xs: string[]) => [...xs].map((x) => x.toLowerCase()).sort();
    for (const checkpoint of [epoch, last]) {
      const actual = checkpointContent(await getPosvHeader(archive, checkpoint));
      const expected = await expectedCheckpoint(archive, network.genesis, checkpoint);
      if (JSON.stringify(sort(actual.validators)) !== JSON.stringify(sort(network.accounts.validators.map((v) => v.address)))) {
        fail(`checkpoint ${checkpoint} validators ${actual.validators}, want all ${n}`);
      }
      if (actual.penalties.some((p) => p.toLowerCase() === v0.account!.address.toLowerCase())) fail(`checkpoint ${checkpoint} penalizes validator-0`);
      if (JSON.stringify(sort(actual.penalties)) !== JSON.stringify(sort(expected.penalties)) || JSON.stringify(sort(actual.validators)) !== JSON.stringify(sort(expected.validators))) {
        fail(`checkpoint ${checkpoint}: ${JSON.stringify(actual)}, oracle ${JSON.stringify({ penalties: expected.penalties, validators: expected.validators })}`);
      }
    }

    // Criterion 4.
    for (const node of network.nodes) {
      const count = (await Bun.file(node.logPath).text()).split("BAD BLOCK").length - 1;
      if (count > 0) fail(`${node.name} logged BAD BLOCK ${count} times`);
    }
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
