import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { resolve } from "node:path";
import { type Hex, numberToHex } from "viem";
import { waitFor } from "../../src/chain/wait.ts";
import { KEEP_NETWORK } from "../../src/config.ts";
import { canonicalHash, exportChain, importChain, initDatadir } from "../../src/geth.ts";
import { InvariantMonitor } from "../../src/invariants/index.ts";
import { type Network, type NetworkNode, markRunning, restartNode, startLateNode, startNetwork, stopNode, waitForHeight } from "../../src/network/network.ts";
import { rpc } from "../../src/rpc.ts";

setDefaultTimeout(20 * 60_000);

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
  console.log(`[DAT-3] node logs:\n${network.nodes.map((n) => `  ${n.name.padEnd(12)} ${n.logPath}`).join("\n")}`);
  if (KEEP_NETWORK) {
    console.log(`[DAT-3] KEEP_NETWORK=1: network left running; stop it with \`bun run down\``);
    return;
  }
  await network.stop();
});

interface Block {
  hash: Hex;
  stateRoot: Hex;
}
const head = async (node: NetworkNode) => Number(await rpc<Hex>(node.rpcUrl, "eth_blockNumber"));
const block = (node: NetworkNode, n: number) => rpc<Block>(node.rpcUrl, "eth_getBlockByNumber", [numberToHex(n), false]);
/** geth import, with a timeout failure that names blocker 3 when geth was waiting for a gap block. */
async function importNamingBlocker3(datadir: string, file: string): Promise<string> {
  try {
    return await importChain(datadir, file);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes("Waiting for gap block")) throw new Error(`geth import stalled on .agents/status.md blocker 3 (a checkpoint and its parent in one import batch):\n${msg}`);
    throw err;
  }
}

/** Blocks geth import reports: the sum of `blocks=` over its "Imported new chain segment" lines. */
const importedCount = (out: string) => [...out.matchAll(/Imported new chain segment\s+blocks=(\d+)/g)].reduce((s, m) => s + Number(m[1]), 0);

describe("data", () => {
  test("DAT-3 a chain exported with geth export imports into a fresh datadir with the same blocks and state", async () => {
    const { epoch, period } = network.profile.posv;
    const archive = network.archiveNode;
    const late = network.late[0]!;
    const blockWait = (blocks: number) => (blocks * period * 3 + 60) * 1000;
    const failures: string[] = [];
    const fail = (msg: string) => failures.push(msg);

    // Step 1.
    const start = 3 * epoch + 5;
    await waitForHeight(network, start, blockWait(start));

    // Step 2: stop the archive node (the monitor pauses its block checks) and export from its datadir.
    const exported = await head(archive);
    const want = new Map<number, Block>();
    for (let n = 0; n <= exported; n++) want.set(n, await block(archive, n));
    await stopNode(archive);
    const fullFile = resolve(network.runDir, "export.rlp");
    const firstFile = resolve(network.runDir, `export-0-${epoch}.rlp`);
    const secondFile = resolve(network.runDir, `export-${epoch + 1}-${2 * epoch}.rlp`);
    try {
      // A fixed range: the archive node keeps importing until it stops, so its head at stop time may be past `exported`.
      await exportChain(archive.datadir, fullFile, 0, exported);
      await exportChain(archive.datadir, firstFile, 0, epoch);
      await exportChain(archive.datadir, secondFile, epoch + 1, 2 * epoch);
    } finally {
      await restartNode(network, archive, 180_000);
    }

    // Step 3 and criteria 1-2: import into late-0's genesis-only datadir.
    const out = await importNamingBlocker3(late.datadir, fullFile);
    if (out.includes("BAD BLOCK")) fail(`geth import logged BAD BLOCK:\n${out.slice(-2000)}`);
    if (importedCount(out) !== exported) fail(`geth import reported ${importedCount(out)} blocks, the export holds 1..${exported}`);
    const importedHead = await canonicalHash(late.datadir, exported);
    if (importedHead !== want.get(exported)!.hash) fail(`after import, block ${exported} is ${importedHead}, archive ${want.get(exported)!.hash}`);
    if ((await canonicalHash(late.datadir, exported + 1)) !== undefined) fail(`after import, the datadir holds a block past ${exported}`);

    // Step 4 and criterion 4: a range starting after a checkpoint, into a datadir holding 0..epoch.
    const ranged = resolve(network.runDir, "ranged");
    await initDatadir(ranged, resolve(network.runDir, "genesis.json"));
    const out1 = await importNamingBlocker3(ranged, firstFile);
    const out2 = await importNamingBlocker3(ranged, secondFile);
    if (`${out1}${out2}`.includes("BAD BLOCK")) fail(`ranged import logged BAD BLOCK`);
    for (const n of [epoch, epoch + 1, 2 * epoch]) {
      const h = await canonicalHash(ranged, n);
      if (h !== want.get(n)!.hash) fail(`ranged import: block ${n} is ${h}, archive ${want.get(n)!.hash}`);
    }

    // Criterion 3 and the state roots of criterion 2: start late-0, check it, let it sync and follow.
    await startLateNode(network, late);
    for (let n = 0; n <= exported; n++) {
      const got = await block(late, n);
      const w = want.get(n)!;
      if (got.hash !== w.hash || got.stateRoot !== w.stateRoot) fail(`late-0 block ${n}: ${got.hash}/${got.stateRoot}, archive ${w.hash}/${w.stateRoot}`);
    }
    const target = await head(network.validators[0]!);
    await waitFor(async () => ((await head(late)) >= target ? true : undefined), { timeoutMs: 180_000, what: `late-0 to sync to block ${target}` });
    markRunning(late);
    await waitForHeight(network, target + 5, blockWait(5));
    lastBlock = target + 5;
    const lateLog = await Bun.file(late.logPath).text();
    if (lateLog.includes("BAD BLOCK")) fail(`late-0 logged BAD BLOCK`);

    console.log(`[DAT-3] exported 0..${exported}; imported ${importedCount(out)} blocks; late-0 followed to ${target + 5}`);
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
