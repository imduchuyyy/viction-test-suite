import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { type Hex, type PublicClient, numberToHex } from "viem";
import { recoverCreator } from "../../src/chain/header.ts";
import { waitFor } from "../../src/chain/wait.ts";
import { getPosvHeader } from "../../src/client/blocks.ts";
import { publicClientFor } from "../../src/client/clients.ts";
import * as posv from "../../src/client/posv.ts";
import { KEEP_NETWORK } from "../../src/config.ts";
import { InvariantMonitor } from "../../src/invariants/index.ts";
import { type Network, restartNode, startNetwork, stopNode, waitForHeight } from "../../src/network/network.ts";
import { type Finality, FinalityOracle } from "../../src/oracle/finality.ts";
import { rpc } from "../../src/rpc.ts";

setDefaultTimeout(10 * 60_000);

interface DebugFinality {
  finality: number;
  signerFinality: number;
  closestFinalizedNumber?: number;
  closestFinalizedFinality?: number;
}

let network: Network;
let monitor: InvariantMonitor;
let full: PublicClient;
let checkedTo = 0;

beforeAll(async () => {
  network = await startNetwork("default", { stopOnExit: !KEEP_NETWORK });
  monitor = new InvariantMonitor(network).start();
  full = publicClientFor(network.fullNode, network.profile.chainId);
});

afterAll(async () => {
  await monitor?.stop();
  if (!network) return;
  console.log(`[CON-8] node logs:\n${network.nodes.map((n) => `  ${n.name.padEnd(12)} ${n.logPath}`).join("\n")}`);
  if (KEEP_NETWORK) {
    console.log(`[CON-8] KEEP_NETWORK=1: network left running; stop it with \`bun run down\``);
    return;
  }
  await network.stop();
});

const fullHead = async () => Number(await rpc<Hex>(network.fullNode.rpcUrl, "eth_blockNumber"));

async function waitForFullNode(n: number): Promise<number> {
  const head = await fullHead();
  return waitFor(
    async () => {
      const h = await fullHead();
      return h >= n ? h : undefined;
    },
    { timeoutMs: Math.max(0, n - head + 1) * network.profile.posv.period * 3000 + 60_000, intervalMs: 100, what: `the full node to reach block ${n}` },
  );
}

describe("consensus", () => {
  test("CON-8 block finality follows the block-sign transactions of each block's signed block", async () => {
    const { epoch } = network.profile.posv;
    const signInterval = network.genesis.config.viction.validatorSignInterval;
    const url = network.fullNode.rpcUrl;

    // Steps 1-2: leave out one validator's signatures for at least one sign block. The restarted node must
    // catch up before the checkpoint: a catch-up batch holding the checkpoint and its parent stalls
    // vic-geth (see .agents/status.md).
    const latestStop = epoch - signInterval - 6;
    const h = Math.max(3, await fullHead());
    if (h > latestStop) throw new Error(`setup: head ${h} is past block ${latestStop}, too late to stop and restart a validator before checkpoint ${epoch}`);
    await waitForFullNode(h);
    const v = await recoverCreator(await getPosvHeader(full, h));
    const vNode = network.validators.find((n) => n.account!.address === v)!;
    await stopNode(vNode);
    const stoppedAt = await fullHead();
    await waitForFullNode(stoppedAt + signInterval + 1);
    await restartNode(network, vNode);
    const restartedAt = Number(await rpc<Hex>(vNode.rpcUrl, "eth_blockNumber"));
    console.log(`[CON-8] ${vNode.name} (creator of block ${h}) stopped at block ${stoppedAt}, restarted at ${restartedAt}`);

    // Step 3.
    const target = 2 * epoch + signInterval + 1;
    await waitForHeight(network, target);
    const head = await fullHead();

    // Step 4 and criteria 1-2.
    const oracle = new FinalityOracle(full, network.genesis, head);
    const expected: string[] = [];
    const actual: string[] = [];
    const results = new Map<number, Finality>();
    const show = (n: number, f: { finality: number; signerFinality: number; closestNumber?: number; closestFinality?: number }) =>
      `${n}: finality ${f.finality} signer ${f.signerFinality} closest ${f.closestNumber ?? "-"}/${f.closestFinality ?? "-"}`;
    for (let n = 1; n <= epoch; n++) {
      const want = await oracle.finality(n);
      results.set(n, want);
      const { hash } = await rpc<{ hash: Hex }>(url, "eth_getBlockByNumber", [numberToHex(n), false]);
      const plain = [
        await posv.getBlockFinality(url, "number", { number: n }),
        await posv.getBlockFinality(url, "hash", { hash }),
        await posv.getBlockFinality(url, "hashOrNumber", { number: n }),
        await posv.getBlockFinality(url, "hashOrNumber", { hash }),
      ];
      const debug = await rpc<DebugFinality>(url, "posvdebug_getBlockFinalityByNumber", [numberToHex(n)]);
      expected.push(`${show(n, { ...want, closestNumber: want.closest?.number, closestFinality: want.closest?.finality })} plain ${want.finality},${want.finality},${want.finality},${want.finality}`);
      actual.push(`${show(n, { ...debug, closestNumber: debug.closestFinalizedNumber, closestFinality: debug.closestFinalizedFinality })} plain ${plain.join(",")}`);
    }
    checkedTo = head;
    console.log(`[CON-8] head ${head}; expected:\n  ${expected.join("\n  ")}`);
    expect(actual).toEqual(expected);

    // Criterion 3: both a partly signed block raised by a finalized block ahead, and a fully signed one.
    const all = [...results.values()];
    expect(all.some((f) => f.signerFinality < 100 && f.finality > f.signerFinality)).toBe(true);
    expect(all.some((f) => f.signerFinality === 100)).toBe(true);
  });

  test("invariants held throughout", async () => {
    expect(checkedTo).toBeGreaterThan(0);
    await waitFor(async () => (monitor.checkedUpTo >= checkedTo ? true : undefined), {
      timeoutMs: 60_000,
      what: `the invariant monitor to check block ${checkedTo} (checked up to ${monitor.checkedUpTo})`,
    });
    monitor.assertClean();
  });
});
