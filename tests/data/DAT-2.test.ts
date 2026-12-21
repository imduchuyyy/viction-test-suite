import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { type Address, type Hex, type PublicClient, getAddress, keccak256, numberToHex, parseGwei, stringToHex } from "viem";
import { nextGapBlock } from "../../src/chain/epoch.ts";
import { recoverCreator } from "../../src/chain/header.ts";
import { waitFor } from "../../src/chain/wait.ts";
import { getPosvHeader } from "../../src/client/blocks.ts";
import { publicClientFor } from "../../src/client/clients.ts";
import { sendLegacy } from "../../src/client/txs.ts";
import { KEEP_NETWORK } from "../../src/config.ts";
import { InvariantMonitor } from "../../src/invariants/index.ts";
import { type Network, type NetworkNode, killNode, restartNode, startNetwork, stopNode, waitForHeight } from "../../src/network/network.ts";
import { rpc } from "../../src/rpc.ts";

setDefaultTimeout(20 * 60_000);

/** Block after which validator-2 is crashed (DAT-2 step 1). */
const CRASH_AFTER = 5;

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
  console.log(`[DAT-2] node logs:\n${network.nodes.map((n) => `  ${n.name.padEnd(12)} ${n.logPath}`).join("\n")}`);
  if (KEEP_NETWORK) {
    console.log(`[DAT-2] KEEP_NETWORK=1: network left running; stop it with \`bun run down\``);
    return;
  }
  await network.stop();
});

const head = async (node: NetworkNode) => Number(await rpc<Hex>(node.rpcUrl, "eth_blockNumber"));
const hashAt = async (node: NetworkNode, n: number) => (await rpc<{ hash: Hex } | null>(node.rpcUrl, "eth_getBlockByNumber", [numberToHex(n), false]))?.hash;
const logSize = async (node: NetworkNode) => (await Bun.file(node.logPath).text()).length;

/**
 * Head the node loaded at startup, from the last "Loaded most recent local full block" line written after
 * `from` (geth logs it again after repairing a head whose state is missing). The hash is geth's terminal
 * form: the first and last 6 hex digits.
 */
async function loadedHead(node: NetworkNode, from: number): Promise<{ number: number; hash: string }> {
  const text = (await Bun.file(node.logPath).text()).slice(from);
  const matches = [...text.matchAll(/Loaded most recent local full block\s+number=(\d+)\s+hash=([0-9a-f]{6}\.\.[0-9a-f]{6})/g)];
  if (matches.length === 0) throw new Error(`${node.name}: no "Loaded most recent local full block" line after its restart`);
  return { number: Number(matches.at(-1)![1]), hash: matches.at(-1)![2]! };
}
const terminal = (hash: Hex | undefined) => (hash ? `${hash.slice(2, 8)}..${hash.slice(-6)}` : "none");

describe("data", () => {
  test("DAT-2 a validator crashed in epoch 1 and a cleanly stopped full node keep a canonical chain and catch up", async () => {
    const { epoch, gap, period } = network.profile.posv;
    const full = network.fullNode;
    const v2 = network.validators[2]!;
    const sender = network.accounts.testAccounts[0]!;
    const recipientOf = (label: string) => getAddress(keccak256(stringToHex(`dat-2 ${label} recipient`)).slice(0, 42)) as Address;
    const blockWait = (blocks: number) => (blocks * period * 3 + 60) * 1000;
    const failures: string[] = [];
    const fail = (msg: string) => failures.push(msg);
    /** Send a transfer and wait until every node has passed the block that holds it. */
    const transfer = async (to: Address) => {
      const hash = await sendLegacy(full, network.profile.chainId, sender, { to, value: 12345n, gas: 21_000n, gasPrice: parseGwei("1") });
      const mined = await archive.waitForTransactionReceipt({ hash, timeout: 60_000 });
      await waitForHeight(network, Number(mined.blockNumber) + 1, blockWait(2));
      return Number(mined.blockNumber);
    };

    // Step 1: crash validator-2 in epoch 1, where the other two keep the chain going (from block epoch + 1
    // every block needs its paired attestor) and its re-sync crosses no checkpoint (blocker 3).
    const gapBlock = nextGapBlock(1, epoch, gap);
    // After block 5: with validator-2 down each of its turns costs an out-of-turn wait, so this leaves
    // about 20 blocks of margin before the gap block.
    await waitForHeight(network, CRASH_AFTER, blockWait(CRASH_AFTER));
    const crashRecipient = recipientOf("crash");
    await transfer(crashRecipient);
    const hPrime = await head(v2);
    const v2LogFrom = await logSize(v2);
    monitor.exclude(v2);
    await killNode(v2);
    const afterKill = await head(network.archiveNode);
    await waitForHeight(network, afterKill + 5, blockWait(5));
    const restartedAt = Date.now();
    await restartNode(network, v2, 120_000);
    const v2Resumed = await head(network.archiveNode);
    if (v2Resumed >= gapBlock) throw new Error(`setup: the chain reached ${v2Resumed}, past gap block ${gapBlock}, before validator-2 caught up`);
    // Criterion 2: the head it loaded at startup is canonical, so the crash wrote no fork below it.
    const { number: loadedV2, hash: loadedV2Hash } = await loadedHead(v2, v2LogFrom);
    console.log(`[DAT-2] validator-2 crashed at head ${hPrime}, loaded ${loadedV2} on restart, caught up in ${Math.round((Date.now() - restartedAt) / 1000)}s`);
    if (loadedV2Hash !== terminal(await hashAt(network.archiveNode, loadedV2))) fail(`validator-2 loaded block ${loadedV2} ${loadedV2Hash}, canonical ${terminal(await hashAt(network.archiveNode, loadedV2))}`);
    monitor.include(v2);

    // Step 2: clean stop of the full node.
    await waitForHeight(network, epoch + 10, blockWait(epoch + 10 - v2Resumed));
    const cleanRecipient = recipientOf("clean");
    await transfer(cleanRecipient);
    const snapshot30 = await rpc<unknown>(full.rpcUrl, "posv_getSnapshot", [numberToHex(epoch)]);
    const h = await head(full);
    const recipientBalance = BigInt(await rpc<Hex>(full.rpcUrl, "eth_getBalance", [cleanRecipient, numberToHex(h)]));
    const fullLogFrom = await logSize(full);
    monitor.exclude(full);
    await stopNode(full);
    const afterStop = await head(network.archiveNode);
    await waitForHeight(network, afterStop + 5, blockWait(5));
    await restartNode(network, full, 120_000);
    monitor.include(full);

    // Criterion 1.
    const { number: loaded, hash: loadedHash } = await loadedHead(full, fullLogFrom);
    console.log(`[DAT-2] full node stopped at head ${h}, loaded ${loaded} on restart`);
    if (loaded < h) fail(`full node loaded head ${loaded} after a clean stop at ${h}`);
    if (loadedHash !== terminal(await hashAt(network.archiveNode, loaded))) fail(`full node loaded block ${loaded} ${loadedHash}, canonical ${terminal(await hashAt(network.archiveNode, loaded))}`);
    const balanceAtLoaded = BigInt(await rpc<Hex>(full.rpcUrl, "eth_getBalance", [cleanRecipient, numberToHex(loaded)]));
    if (balanceAtLoaded !== recipientBalance) fail(`recipient balance at ${loaded} is ${balanceAtLoaded}, recorded ${recipientBalance} at ${h}`);
    const snapshotAfter = await rpc<unknown>(full.rpcUrl, "posv_getSnapshot", [numberToHex(epoch)]);
    if (JSON.stringify(snapshotAfter) !== JSON.stringify(snapshot30)) fail(`posv_getSnapshot(${epoch}) changed across the restart`);

    // Step 3 and criterion 3: both nodes follow the chain past checkpoint 60 and agree on every block.
    const end = Math.max(2 * epoch, v2Resumed + epoch) + 1;
    await waitForHeight(network, end, blockWait(end - afterStop));
    lastBlock = end;
    for (const node of [full, v2]) {
      for (let n = 0; n <= end; n++) {
        if ((await hashAt(node, n)) !== (await hashAt(network.archiveNode, n))) {
          fail(`${node.name} block ${n} differs from the archive node after catching up`);
          break;
        }
      }
    }
    let v2Created: number | undefined;
    for (let n = v2Resumed + 1; n <= v2Resumed + epoch; n++) {
      if ((await recoverCreator(await getPosvHeader(archive, n))) === v2.account!.address) {
        v2Created = n;
        break;
      }
    }
    if (v2Created === undefined) fail(`validator-2 created no block in ${v2Resumed + 1}..${v2Resumed + epoch} after its restart`);
    const tag = numberToHex(end);
    const [onV2, onArchive] = await Promise.all([v2, network.archiveNode].map((node) => rpc<Hex>(node.rpcUrl, "eth_getBalance", [crashRecipient, tag])));
    if (onV2 !== onArchive || BigInt(onArchive!) === 0n) fail(`crash-case recipient at ${end}: validator-2 ${onV2}, archive ${onArchive}`);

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
