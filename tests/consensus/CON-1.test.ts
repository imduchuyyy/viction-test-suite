import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { type Address, type Hex, type PublicClient, numberToHex } from "viem";
import { waitFor } from "../../src/chain/wait.ts";
import { checkpointOf } from "../../src/chain/epoch.ts";
import { type PosvHeader, recoverCreator, validatorsFromExtra } from "../../src/chain/header.ts";
import { getPosvHeader } from "../../src/client/blocks.ts";
import { publicClientFor } from "../../src/client/clients.ts";
import { KEEP_NETWORK } from "../../src/config.ts";
import { InvariantMonitor } from "../../src/invariants/index.ts";
import { type Network, runningNodes, startNetwork, stopNode, waitForHeight } from "../../src/network/network.ts";
import { CHECKPOINT_OUT_OF_TURN_WAIT_SECONDS, OUT_OF_TURN_WAIT_SECONDS, type Turn, expectedTurn, turnOf } from "../../src/oracle/turn.ts";
import { rpc } from "../../src/rpc.ts";

setDefaultTimeout(10 * 60_000);

/** Slack above the oracle's wait for one block: the miner's 3s resubmit timer plus propagation (spec pass criterion 4). */
const SLACK_SECONDS = 5;
/** Miner log lines that show whether an out-of-turn validator built a block once its wait expired. */
const TURN_LOG = /Waiting for my turn|Waited until timeout|Commit new mining work/;

let network: Network;
let monitor: InvariantMonitor;
let full: PublicClient;
let stoppedAt = 0;

/** The last miner turn lines of each running validator, for a failed wait. */
async function turnLogLines(): Promise<string> {
  const out: string[] = [];
  for (const node of runningNodes(network).filter((n) => n.role === "validator")) {
    const text = await Bun.file(node.logPath)
      .text()
      .catch(() => "");
    const lines = text.split("\n").filter((l) => TURN_LOG.test(l));
    out.push(`${node.name} (last 4 of ${lines.length}):\n  ${lines.slice(-4).join("\n  ")}`);
  }
  return out.join("\n");
}

beforeAll(async () => {
  network = await startNetwork("default", { stopOnExit: !KEEP_NETWORK });
  monitor = new InvariantMonitor(network).start();
  full = publicClientFor(network.fullNode, network.profile.chainId);
});

afterAll(async () => {
  await monitor?.stop();
  if (!network) return;
  console.log(`[CON-1] node logs:\n${network.nodes.map((n) => `  ${n.name.padEnd(12)} ${n.logPath}`).join("\n")}`);
  if (KEEP_NETWORK) {
    console.log(`[CON-1] KEEP_NETWORK=1: network left running; stop it with \`bun run down\``);
    return;
  }
  await network.stop();
});

describe("consensus", () => {
  test("CON-1 a stopped validator's turns are taken out of turn after the PoSV wait", async () => {
    const { epoch, period } = network.profile.posv;
    // B must be odd, and B + 3 (the first turn the stopped validator misses, same parity as every later
    // one) must come before the checkpoint, so the 10s wait is exercised before the 20s one at `epoch`.
    const latestB = epoch - 5;

    // Step 1: the first odd block B at or after the current head, and its creator V.
    const head = Number(await rpc<Hex>(network.fullNode.rpcUrl, "eth_blockNumber"));
    const b = head % 2 === 1 ? head : head + 1;
    if (b > latestB) throw new Error(`setup: head ${head} is past block ${latestB}, too late to stop a validator before checkpoint ${epoch}`);
    await waitFor(async () => (Number(await rpc<Hex>(network.fullNode.rpcUrl, "eth_blockNumber")) >= b ? true : undefined), {
      timeoutMs: (b - head + 1) * period * 3000 + 30_000,
      intervalMs: 100,
      what: `the full node to reach block ${b}`,
    });
    const v = await recoverCreator(await getPosvHeader(full, b));
    const stopped = network.validators.find((n) => n.account!.address === v);
    if (!stopped) throw new Error(`block ${b} was created by ${v}, which is not one of the network's validators`);

    // Step 2: stop V.
    await stopNode(stopped);
    stoppedAt = b;
    console.log(`[CON-1] block ${b} created by ${stopped.name}; stopped it`);

    // Step 3: wait for the checkpoint, within the oracle's upper bound for every block up to it.
    const validators = validatorsFromExtra((await getPosvHeader(full, checkpointOf(b, epoch))).extraData);
    const running = new Set<Address>(validators.filter((a) => a !== v));
    const planned: Turn[] = [];
    let parentCreator: Address = v;
    for (let k = b + 1; k <= epoch; k++) {
      const turn = expectedTurn(validators, parentCreator, k - 1, running, epoch, period);
      planned.push(turn);
      parentCreator = turn.creator;
    }
    const timeoutMs = (planned.reduce((sum, t) => sum + t.waitSeconds + SLACK_SECONDS, 0) + period) * 1000;
    console.log(`[CON-1] expecting blocks ${b + 1}..${epoch} within ${timeoutMs}ms; out of turn: ${planned.flatMap((t, i) => (t.hops > 0 ? [b + 1 + i] : [])).join(", ")}`);
    try {
      await waitForHeight(network, epoch, timeoutMs);
    } catch (err) {
      const fullHead = Number(await rpc<Hex>(network.fullNode.rpcUrl, "eth_blockNumber")).toString();
      throw new Error(`${(err as Error).message}\nfull node head: ${fullHead}\nminer turn lines:\n${await turnLogLines()}`);
    }

    // Step 4: headers of B .. epoch from the full node, hashes from every running node.
    const headers = new Map<number, PosvHeader>();
    const creators = new Map<number, Address>();
    for (let k = b; k <= epoch; k++) {
      const header = await getPosvHeader(full, k);
      headers.set(k, header);
      creators.set(k, await recoverCreator(header));
    }

    // Criterion 1: every running node has the same hash at every block in B+1 .. epoch.
    for (const node of runningNodes(network)) {
      for (let k = b + 1; k <= epoch; k++) {
        const { hash } = await rpc<{ hash: Hex }>(node.rpcUrl, "eth_getBlockByNumber", [numberToHex(k), false]);
        expect(`${node.name} block ${k} ${hash}`).toBe(`${node.name} block ${k} ${headers.get(k)!.hash}`);
      }
    }

    // Criteria 2-4: creator, hops, difficulty, and timestamp gap of every block after B.
    const actual: string[] = [];
    const expected: string[] = [];
    const turns = new Map<number, Turn>();
    const gapErrors: string[] = [];
    for (let k = b + 1; k <= epoch; k++) {
      const parent = k - 1;
      const header = headers.get(k)!;
      const blockValidators = validatorsFromExtra((await getPosvHeader(full, checkpointOf(parent, epoch))).extraData);
      const want = expectedTurn(blockValidators, creators.get(parent)!, parent, running, epoch, period);
      const have = turnOf(blockValidators, creators.get(parent)!, parent, creators.get(k)!, epoch, period);
      turns.set(k, have);
      expected.push(`${k}: creator ${want.creator} hops ${want.hops} difficulty ${want.difficulty}`);
      actual.push(`${k}: creator ${have.creator} hops ${have.hops} difficulty ${header.difficulty}`);
      const gap = header.timestamp - headers.get(parent)!.timestamp;
      if (gap < want.waitSeconds || gap > want.waitSeconds + SLACK_SECONDS) {
        gapErrors.push(`block ${k}: ${gap}s after its parent, expected ${want.waitSeconds}..${want.waitSeconds + SLACK_SECONDS}s`);
      }
    }
    expect([...creators.entries()].filter(([k, c]) => k > b && c === v).map(([k]) => k)).toEqual([]);
    expect(actual).toEqual(expected);
    expect(gapErrors).toEqual([]);

    // Criterion 5: both out-of-turn waits were exercised.
    const tenSecondBlocks = [...turns.entries()].filter(([k, t]) => k < epoch && t.hops === 1 && t.waitSeconds === OUT_OF_TURN_WAIT_SECONDS);
    expect(tenSecondBlocks.length).toBeGreaterThan(0);
    expect(turns.get(epoch)).toMatchObject({ hops: 1, waitSeconds: CHECKPOINT_OUT_OF_TURN_WAIT_SECONDS });
  });

  test("invariants held throughout", () => {
    expect(stoppedAt).toBeGreaterThan(0);
    expect(monitor.checkedUpTo).toBeGreaterThanOrEqual(stoppedAt);
    monitor.assertClean();
  });
});
