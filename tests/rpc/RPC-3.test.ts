import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { type Address, type Hex, type PublicClient, getAddress, getContractAddress, hexToNumber, keccak256, parseGwei, stringToHex } from "viem";
import { waitFor } from "../../src/chain/wait.ts";
import { publicClientFor } from "../../src/client/clients.ts";
import { nonceAt, sendLegacy } from "../../src/client/txs.ts";
import { WsClient } from "../../src/client/ws.ts";
import { KEEP_NETWORK } from "../../src/config.ts";
import { LOG_RUNTIME, initCodeFor } from "../../src/contracts/fixtures.ts";
import type { KeyedAccount } from "../../src/genesis/accounts.ts";
import { InvariantMonitor } from "../../src/invariants/index.ts";
import { type Network, startNetwork, waitForHeight } from "../../src/network/network.ts";
import { decodeSignCall } from "../../src/oracle/specialTxs.ts";
import { rpc } from "../../src/rpc.ts";

setDefaultTimeout(10 * 60_000);

const GAS_PRICE = parseGwei("1");

let network: Network;
let monitor: InvariantMonitor;
let full: PublicClient;
let sockets: WsClient[] = [];
let lastBlock = 0;

beforeAll(async () => {
  network = await startNetwork("default", { stopOnExit: !KEEP_NETWORK });
  monitor = new InvariantMonitor(network).start();
  full = publicClientFor(network.fullNode, network.profile.chainId);
});

afterAll(async () => {
  for (const s of sockets) s.close();
  await monitor?.stop();
  if (!network) return;
  console.log(`[RPC-3] node logs:\n${network.nodes.map((n) => `  ${n.name.padEnd(12)} ${n.logPath}`).join("\n")}`);
  if (KEEP_NETWORK) {
    console.log(`[RPC-3] KEEP_NETWORK=1: network left running; stop it with \`bun run down\``);
    return;
  }
  await network.stop();
});

interface Head {
  number: Hex;
  hash: Hex;
  parentHash: Hex;
  stateRoot: Hex;
  extraData: Hex;
}
interface Log {
  address: Hex;
  topics: Hex[];
  data: Hex;
  blockNumber: Hex;
  blockHash: Hex;
  transactionHash: Hex;
  transactionIndex: Hex;
  logIndex: Hex;
  removed: boolean;
}

const logKey = (l: Log) => `${l.transactionHash}:${hexToNumber(l.logIndex)}`;
/** Per log key, the net count (adds minus removals) and the last notification. */
function netLogs(logs: Log[]): Map<string, { net: number; last: Log }> {
  const out = new Map<string, { net: number; last: Log }>();
  for (const l of logs) {
    const e = out.get(logKey(l)) ?? { net: 0, last: l };
    e.net += l.removed ? -1 : 1;
    e.last = l;
    out.set(logKey(l), e);
  }
  return out;
}
const sameLog = (a: Log, b: Log) =>
  getAddress(a.address) === getAddress(b.address) &&
  JSON.stringify(a.topics) === JSON.stringify(b.topics) &&
  a.data === b.data &&
  a.blockHash === b.blockHash &&
  a.blockNumber === b.blockNumber &&
  a.transactionHash === b.transactionHash &&
  a.transactionIndex === b.transactionIndex &&
  a.logIndex === b.logIndex;

describe("rpc", () => {
  test("RPC-3 eth_subscribe delivers new heads, filtered logs, native sign logs, and pending transactions", async () => {
    const { epoch, period } = network.profile.posv;
    const { viction } = network.genesis.config;
    const blockSigner = getAddress(viction.validatorBlockSignContract);
    const end = epoch + viction.validatorSignInterval;
    const blockWait = (blocks: number) => (blocks * period * 2 + 60) * 1000;
    const [a] = network.accounts.testAccounts as [KeyedAccount];

    await waitForHeight(network, 2, blockWait(2));
    const fullWs = await WsClient.connect(network.fullNode.wsUrl);
    const v0Ws = await WsClient.connect(network.validators[0]!.wsUrl);
    sockets = [fullWs, v0Ws];

    // The fixture's address is known before it is deployed, so the logs filter can name it.
    const deployNonce = await nonceAt(network.fullNode, a.address, "pending");
    const fixture = getContractAddress({ from: a.address, nonce: BigInt(deployNonce) });
    const words = Array.from({ length: 5 }, (_, i) => keccak256(stringToHex(`rpc-3 word ${i}`)));
    const matching = words.slice(0, 3);

    // Step 1: logs subscriptions first, so every block a head arrives for is covered by them.
    const fixtureSub = await fullWs.subscribe("logs", { address: fixture, topics: [matching] });
    const signSub = await fullWs.subscribe("logs", { address: blockSigner });
    const pendingSub = await fullWs.subscribe("newPendingTransactions");
    const headSubs = [
      { ws: fullWs, id: await fullWs.subscribe("newHeads"), name: "full" },
      { ws: v0Ws, id: await v0Ws.subscribe("newHeads"), name: network.validators[0]!.name },
    ];

    // Step 2: deploy, 5 calls, 1 transfer.
    const send = (tx: { to?: Address; data?: Hex; value?: bigint; gas: bigint; nonce: number }) => sendLegacy(network.fullNode, network.profile.chainId, a, { ...tx, gasPrice: GAS_PRICE });
    const sent: Hex[] = [await send({ data: initCodeFor(LOG_RUNTIME), gas: 200_000n, nonce: deployNonce })];
    for (let i = 0; i < words.length; i++) sent.push(await send({ to: fixture, data: words[i], gas: 100_000n, nonce: deployNonce + 1 + i }));
    sent.push(await send({ to: getAddress(keccak256(stringToHex("rpc-3 recipient")).slice(0, 42)), value: 1n, gas: 21_000n, nonce: deployNonce + 6 }));
    const receipts = [];
    for (const hash of sent) receipts.push(await full.waitForTransactionReceipt({ hash, timeout: 60_000 }));
    if (receipts.some((r) => r.status !== "success")) throw new Error(`setup: a setup transaction failed`);
    const lastSetup = Math.max(...receipts.map((r) => Number(r.blockNumber)));
    if (lastSetup > end) throw new Error(`setup: the last setup transaction was mined in block ${lastSetup}, after ${end}`);

    // Step 3: wait, unsubscribe, and watch 3 more blocks.
    await waitForHeight(network, end, blockWait(end));
    lastBlock = end;
    const failures: string[] = [];
    const fail = (msg: string) => failures.push(msg);
    const subs: [WsClient, string, string][] = [
      [fullWs, fixtureSub, "fixture logs"],
      [fullWs, signSub, "0x89 logs"],
      [fullWs, pendingSub, "pending"],
      ...headSubs.map((h) => [h.ws, h.id, `newHeads ${h.name}`] as [WsClient, string, string]),
    ];
    for (const [ws, id, name] of subs) if ((await ws.unsubscribe(id)) !== true) fail(`eth_unsubscribe ${name} did not return true`);
    const after = Number(await full.getBlockNumber()) + 3;
    await waitForHeight(network, after, blockWait(3));
    lastBlock = after;

    // Criterion 5: nothing arrives after eth_unsubscribe returned.
    for (const [ws, id, name] of subs) {
      const late = ws.received(id).filter((n) => n.receivedAt > ws.unsubscribedAt.get(id)!);
      if (late.length > 0) fail(`${name}: ${late.length} notifications after eth_unsubscribe`);
    }

    // Criterion 1: new heads.
    /** First block the full node's newHeads delivered; the 0x89 logs subscription on the same node covers it. */
    let firstHead = Number.POSITIVE_INFINITY;
    for (const { ws, id, name } of headSubs) {
      const heads = ws.received<Head>(id).map((n) => n.result);
      if (heads.length === 0) {
        fail(`newHeads ${name}: nothing received`);
        continue;
      }
      const lastByNumber = new Map<number, Head>();
      for (const h of heads) lastByNumber.set(hexToNumber(h.number), h);
      const first = Math.min(...lastByNumber.keys());
      if (ws === fullWs) firstHead = first;
      if (first > lastSetup) throw new Error(`setup: newHeads ${name} started at ${first}, after the setup transactions`);
      for (let n = first; n <= end; n++) {
        const h = lastByNumber.get(n);
        if (!h) {
          fail(`newHeads ${name}: no head for block ${n}`);
          continue;
        }
        const block = await full.getBlock({ blockNumber: BigInt(n) });
        if (h.hash !== block.hash) fail(`newHeads ${name} block ${n}: last hash ${h.hash}, canonical ${block.hash}`);
        if (h.parentHash !== block.parentHash || h.stateRoot !== block.stateRoot || h.extraData !== block.extraData) fail(`newHeads ${name} block ${n}: fields differ from eth_getBlockByNumber`);
      }
    }

    // Criterion 2: exactly the matching calls' logs, equal to their receipts' logs.
    const fixtureNet = netLogs(fullWs.received<Log>(fixtureSub).map((n) => n.result));
    const want = new Map<string, Log>();
    for (const r of receipts.slice(1, 6)) {
      const raw = await rpc<{ logs: Log[] }>(network.fullNode.rpcUrl, "eth_getTransactionReceipt", [r.transactionHash]);
      for (const log of raw.logs) if (matching.includes(log.topics[0]!)) want.set(logKey(log), log);
    }
    if (want.size !== matching.length) throw new Error(`setup: ${want.size} matching receipt logs, want ${matching.length}`);
    for (const [key, { net, last }] of fixtureNet) {
      const w = want.get(key);
      if (!w) fail(`fixture logs: unexpected log ${key} (topic ${last.topics[0]})`);
      else if (net !== 1 || last.removed || !sameLog(last, w)) fail(`fixture logs ${key}: net ${net}, last ${JSON.stringify(last)}, receipt ${JSON.stringify(w)}`);
    }
    for (const key of want.keys()) if (!fixtureNet.has(key)) fail(`fixture logs: missing ${key}`);

    // Criterion 3: one 0x89 log per successful native sign transaction in the heads' blocks.
    const signNet = netLogs(fullWs.received<Log>(signSub).map((n) => n.result));
    const signLogsPerTx = new Map<Hex, number>();
    for (const e of signNet.values()) {
      const n = hexToNumber(e.last.blockNumber);
      if (e.net !== 1 || n < firstHead || n > end) continue;
      signLogsPerTx.set(e.last.transactionHash, (signLogsPerTx.get(e.last.transactionHash) ?? 0) + 1);
    }
    const signTxs = new Set<Hex>();
    for (let n = firstHead; n <= end; n++) {
      const block = await full.getBlock({ blockNumber: BigInt(n), includeTransactions: true });
      for (const tx of block.transactions) {
        if (!decodeSignCall(tx, blockSigner)) continue;
        if ((await full.getTransactionReceipt({ hash: tx.hash })).status === "success") signTxs.add(tx.hash);
      }
    }
    if (signTxs.size === 0) throw new Error(`setup: no native sign transaction in ${firstHead}..${end}`);
    const wrongCount = [...signTxs].filter((h) => signLogsPerTx.get(h) !== 1);
    const extra = [...signLogsPerTx.keys()].filter((h) => !signTxs.has(h));
    if (wrongCount.length || extra.length) fail(`0x89 logs: ${wrongCount.length} sign txs without exactly one log, ${extra.length} logs of other transactions (of ${signTxs.size})`);

    // Criterion 4: the sent transactions reach newPendingTransactions.
    const pendingHashes = new Set(fullWs.received<Hex>(pendingSub).map((n) => n.result));
    const notSeen = sent.filter((h) => !pendingHashes.has(h));
    if (notSeen.length > 0) fail(`newPendingTransactions: ${notSeen.length} of ${sent.length} sent transactions never arrived`);

    console.log(`[RPC-3] heads from ${firstHead}, ${fixtureNet.size} fixture logs, ${signTxs.size} sign txs, ${pendingHashes.size} pending hashes`);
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
