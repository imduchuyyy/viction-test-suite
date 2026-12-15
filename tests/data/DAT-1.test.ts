import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { type Hex, numberToHex } from "viem";
import { waitFor } from "../../src/chain/wait.ts";
import { KEEP_NETWORK } from "../../src/config.ts";
import { InvariantMonitor } from "../../src/invariants/index.ts";
import { type Network, type NetworkNode, markRunning, startLateNode, startNetwork, waitForHeight } from "../../src/network/network.ts";
import { rpc } from "../../src/rpc.ts";

setDefaultTimeout(15 * 60_000);

/** Sync timeout: about 4× the import rate of a node syncing 100 blocks; blocker 3's 20-minute stall exceeds it. */
const SYNC_TIMEOUT_MS = 3 * 60_000;

let network: Network;
let monitor: InvariantMonitor;
let lastBlock = 0;

beforeAll(async () => {
  network = await startNetwork("late", { stopOnExit: !KEEP_NETWORK });
  monitor = new InvariantMonitor(network).start();
});

afterAll(async () => {
  await monitor?.stop();
  if (!network) return;
  console.log(`[DAT-1] node logs:\n${network.nodes.map((n) => `  ${n.name.padEnd(12)} ${n.logPath}`).join("\n")}`);
  if (KEEP_NETWORK) {
    console.log(`[DAT-1] KEEP_NETWORK=1: network left running; stop it with \`bun run down\``);
    return;
  }
  await network.stop();
});

interface Block {
  hash: Hex;
  stateRoot: Hex;
  receiptsRoot: Hex;
}
const head = async (node: NetworkNode) => Number(await rpc<Hex>(node.rpcUrl, "eth_blockNumber"));
const block = (node: NetworkNode, n: number) => rpc<Block>(node.rpcUrl, "eth_getBlockByNumber", [numberToHex(n), false]);

describe("data", () => {
  test("DAT-1 a fresh full node syncs every block across checkpoints and matches the archive node", async () => {
    const { epoch, period } = network.profile.posv;
    const late = network.late[0]!;
    const start = 3 * epoch + 10;

    // Step 1.
    await waitForHeight(network, start, (start * period * 3 + 60) * 1000);

    // Steps 2-3 and criterion 1: start the fresh node and wait until it reaches the archive node's head.
    const target = await head(network.archiveNode);
    const startedAt = Date.now();
    await startLateNode(network, late);
    await waitFor(async () => ((await head(late)) >= target ? true : undefined), {
      timeoutMs: SYNC_TIMEOUT_MS,
      what: `${late.name} to sync to block ${target}`,
    }).catch(async (err: Error) => {
      const stalled = (await Bun.file(late.logPath).text()).includes("Waiting for gap block");
      throw stalled ? new Error(`${err.message}; ${late.name} logged "Waiting for gap block": .agents/status.md blocker 3`) : err;
    });
    console.log(`[DAT-1] ${late.name} synced 0..${target} in ${Math.round((Date.now() - startedAt) / 1000)}s`);
    // It then follows the chain: 5 more blocks with the others.
    markRunning(late);
    await waitForHeight(network, target + 5, (5 * period * 3 + 60) * 1000);
    lastBlock = target + 5;

    const failures: string[] = [];
    const fail = (msg: string) => failures.push(msg);

    // Step 4 and criterion 2: every block, field by field.
    for (let n = 0; n <= target; n++) {
      const [a, b] = await Promise.all([block(late, n), block(network.archiveNode, n)]);
      if (a.hash !== b.hash || a.stateRoot !== b.stateRoot || a.receiptsRoot !== b.receiptsRoot) {
        fail(`block ${n}: ${late.name} ${a.hash}/${a.stateRoot}/${a.receiptsRoot}, archive ${b.hash}/${b.stateRoot}/${b.receiptsRoot}`);
      }
    }

    // Criterion 3: the consensus snapshots agree, and the log shows no bad block or gap-block wait.
    for (const cp of [epoch, 2 * epoch, 3 * epoch]) {
      const [a, b] = await Promise.all([late, network.archiveNode].map((n) => rpc<unknown>(n.rpcUrl, "posv_getSnapshot", [numberToHex(cp)])));
      if (JSON.stringify(a) !== JSON.stringify(b)) fail(`posv_getSnapshot(${cp}) differs: ${JSON.stringify(a)} vs ${JSON.stringify(b)}`);
    }
    const signersAt = target;
    const [sa, sb] = await Promise.all([late, network.archiveNode].map((n) => rpc<string[]>(n.rpcUrl, "posv_getSigners", [numberToHex(signersAt)])));
    if (JSON.stringify(sa) !== JSON.stringify(sb)) fail(`posv_getSigners(${signersAt}) differs`);
    const log = await Bun.file(late.logPath).text();
    for (const marker of ["BAD BLOCK", "Waiting for gap block"]) {
      const count = log.split(marker).length - 1;
      if (count > 0) fail(`${late.name} logged "${marker}" ${count} times`);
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
