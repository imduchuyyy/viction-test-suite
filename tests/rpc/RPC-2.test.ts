import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  type Address,
  type Hex,
  type PublicClient,
  fromRlp,
  getAddress,
  getContractAddress,
  hexToBigInt,
  keccak256,
  numberToHex,
  pad,
  parseGwei,
  stringToHex,
  zeroAddress,
} from "viem";
import { checkpointOf } from "../../src/chain/epoch.ts";
import { attestorIndicesFrom, decodeBlockRlp, penaltiesFrom, recoverAttestor, recoverCreator, validatorsFromExtra } from "../../src/chain/header.ts";
import { getPosvHeader } from "../../src/client/blocks.ts";
import { waitFor } from "../../src/chain/wait.ts";
import { publicClientFor } from "../../src/client/clients.ts";
import { sendLegacy } from "../../src/client/txs.ts";
import { KEEP_NETWORK } from "../../src/config.ts";
import { LOG_RUNTIME, REVERT_RUNTIME, initCodeFor } from "../../src/contracts/fixtures.ts";
import type { KeyedAccount } from "../../src/genesis/accounts.ts";
import { InvariantMonitor } from "../../src/invariants/index.ts";
import { type Network, type NetworkNode, startNetwork, waitForHeight } from "../../src/network/network.ts";
import { logsBloom, orBlooms } from "../../src/oracle/bloom.ts";
import { expectedPairs } from "../../src/oracle/pairs.ts";
import { decodeSignCall } from "../../src/oracle/specialTxs.ts";
import { encodeReceipt, orderedTrieRoot, verifyProof } from "../../src/oracle/trie.ts";
import { RpcError, rpc } from "../../src/rpc.ts";

setDefaultTimeout(10 * 60_000);

const GAS_PRICE = parseGwei("1");

let network: Network;
let monitor: InvariantMonitor;
let full: PublicClient;
let lastBlock = 0;

beforeAll(async () => {
  network = await startNetwork("default", { stopOnExit: !KEEP_NETWORK });
  monitor = new InvariantMonitor(network).start();
  full = publicClientFor(network.fullNode, network.profile.chainId);
});

afterAll(async () => {
  await monitor?.stop();
  if (!network) return;
  console.log(`[RPC-2] node logs:\n${network.nodes.map((n) => `  ${n.name.padEnd(12)} ${n.logPath}`).join("\n")}`);
  if (KEEP_NETWORK) {
    console.log(`[RPC-2] KEEP_NETWORK=1: network left running; stop it with \`bun run down\``);
    return;
  }
  await network.stop();
});

interface RpcLog {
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
interface RpcTx {
  hash: Hex;
  from: Hex;
  to: Hex | null;
  input: Hex;
  nonce: Hex;
  blockHash: Hex;
  blockNumber: Hex;
  transactionIndex: Hex;
}
interface RpcReceipt {
  transactionHash: Hex;
  transactionIndex: Hex;
  blockHash: Hex;
  blockNumber: Hex;
  from: Hex;
  to: Hex | null;
  contractAddress: Hex | null;
  status: Hex;
  gasUsed: Hex;
  cumulativeGasUsed: Hex;
  logsBloom: Hex;
  logs: RpcLog[];
}
interface RpcBlock {
  hash: Hex;
  number: Hex;
  parentHash: Hex;
  sha3Uncles: Hex;
  miner: Hex;
  stateRoot: Hex;
  transactionsRoot: Hex;
  receiptsRoot: Hex;
  logsBloom: Hex;
  difficulty: Hex;
  gasLimit: Hex;
  gasUsed: Hex;
  timestamp: Hex;
  extraData: Hex;
  mixHash: Hex;
  nonce: Hex;
  uncles: Hex[];
  transactions: RpcTx[];
}

const canon = (x: unknown) => JSON.stringify(x);
const call = <T>(node: NetworkNode, method: string, params: unknown[] = []) => rpc<T>(node.rpcUrl, method, params);
const hexNum = (h: Hex) => Number(hexToBigInt(h));
/** An RLP integer item as a JSON-RPC quantity ("0x" is zero). */
const quantity = (item: Hex) => numberToHex(item === "0x" ? 0n : hexToBigInt(item));

describe("rpc", () => {
  test("RPC-2 eth_* methods return consistent, well-formed data for PoSV blocks", async () => {
    const { epoch, period } = network.profile.posv;
    const { viction } = network.genesis.config;
    const blockSigner = getAddress(viction.validatorBlockSignContract);
    const end = epoch + viction.validatorSignInterval;
    const blockWait = (blocks: number) => (blocks * period * 2 + 60) * 1000;
    const [a] = network.accounts.testAccounts as [KeyedAccount];
    const send = (tx: { to?: Address; data?: Hex; value?: bigint; gas: bigint }) => sendLegacy(network.fullNode, network.profile.chainId, a, { ...tx, gasPrice: GAS_PRICE });
    const receiptOf = async (hash: Hex) => full.waitForTransactionReceipt({ hash, timeout: 60_000 });

    // Setup: a transfer, two fixture creations, a logging call, and a reverting call, before block 25.
    await waitForHeight(network, 2, blockWait(2));
    const recipient = getAddress(keccak256(stringToHex("rpc-2 recipient")).slice(0, 42));
    const transfer = await receiptOf(await send({ to: recipient, value: 1n, gas: 21_000n }));
    const logDeploy = await receiptOf(await send({ data: initCodeFor(LOG_RUNTIME), gas: 200_000n }));
    const revertDeploy = await receiptOf(await send({ data: initCodeFor(REVERT_RUNTIME), gas: 200_000n }));
    const logAddress = getAddress(logDeploy.contractAddress!);
    const revertAddress = getAddress(revertDeploy.contractAddress!);
    const word = keccak256(stringToHex("rpc-2 log word"));
    const logCall = await receiptOf(await send({ to: logAddress, data: word, gas: 100_000n }));
    const revertCall = await receiptOf(await send({ to: revertAddress, gas: 100_000n }));
    expect([transfer.status, logDeploy.status, revertDeploy.status, logCall.status, revertCall.status]).toEqual(["success", "success", "success", "success", "reverted"]);
    const lastSetup = Number(revertCall.blockNumber);
    if (lastSetup >= epoch - network.profile.posv.gap) throw new Error(`setup: the last setup transaction was mined in block ${lastSetup}, not before 25`);

    await waitForHeight(network, end, blockWait(end));
    lastBlock = end;
    const failures: string[] = [];
    const fail = (msg: string) => failures.push(msg);

    let nativeSigns = 0;
    const signTxHashes = new Set<Hex>();
    for (const node of [network.fullNode, network.archiveNode]) {
      for (let n = 0; n <= end; n++) {
        const at = `${node.name} block ${n}`;
        const block = await call<RpcBlock>(node, "eth_getBlockByNumber", [numberToHex(n), true]);
        const byHash = await call<RpcBlock>(node, "eth_getBlockByHash", [block.hash, true]);
        if (JSON.stringify(byHash) !== JSON.stringify(block)) fail(`${at}: by hash differs from by number`);
        const thin = await call<RpcBlock & { transactions: Hex[] }>(node, "eth_getBlockByNumber", [numberToHex(n), false]);
        if (JSON.stringify(thin.transactions) !== JSON.stringify(block.transactions.map((t) => t.hash))) fail(`${at}: hashes-only transactions differ`);

        // Criterion 1: the hash is the keccak of the header RLP, and the RLP matches the JSON fields.
        const rlp = await call<Hex>(node, "debug_getBlockRlp", [n]);
        const header = decodeBlockRlp(`0x${rlp.replace(/^0x/, "")}` as Hex);
        if (header.hash !== block.hash) fail(`${at}: keccak(header RLP) ${header.hash} != hash ${block.hash}`);
        const h = header.items;
        const fields: [string, Hex, Hex][] = [
          ["parentHash", h[0]!, block.parentHash],
          ["sha3Uncles", h[1]!, block.sha3Uncles],
          ["miner", h[2]!, block.miner],
          ["stateRoot", h[3]!, block.stateRoot],
          ["transactionsRoot", h[4]!, block.transactionsRoot],
          ["receiptsRoot", h[5]!, block.receiptsRoot],
          ["logsBloom", h[6]!, block.logsBloom],
          ["difficulty", quantity(h[7]!), block.difficulty],
          ["number", quantity(h[8]!), block.number],
          ["gasLimit", quantity(h[9]!), block.gasLimit],
          ["gasUsed", quantity(h[10]!), block.gasUsed],
          ["timestamp", quantity(h[11]!), block.timestamp],
          ["extraData", h[12]!, block.extraData],
          ["mixHash", h[13]!, block.mixHash],
          ["nonce", h[14]!, block.nonce],
        ];
        for (const [name, fromRlpItem, fromJson] of fields) if (fromRlpItem.toLowerCase() !== fromJson.toLowerCase()) fail(`${at}: ${name} RLP ${fromRlpItem} JSON ${fromJson}`);
        if (getAddress(block.miner) !== zeroAddress) fail(`${at}: miner ${block.miner}, want the zero address`);
        // Viction's extra header fields are not in eth_getBlockBy*'s JSON (RPCMarshalHeader), so they are
        // checked against independent data: the attestor recovers to the pair oracle's attestor for the
        // block's creator after the first epoch, NewAttestors is a permutation at checkpoints after
        // genesis and empty elsewhere, and no block carries penalties (every validator mines here).
        const n2 = validatorsFromExtra((await getPosvHeader(full, checkpointOf(n, epoch))).extraData).length;
        if (n > 0 && n % epoch === 0) {
          const indices = attestorIndicesFrom(header.newAttestors);
          if (canon(indices.slice().sort((x, y) => x - y)) !== canon(Array.from({ length: n2 }, (_, i) => i))) fail(`${at}: NewAttestors ${indices} is not a permutation of 0..${n2 - 1}`);
        } else if (header.newAttestors !== "0x") fail(`${at}: NewAttestors ${header.newAttestors} on a non-checkpoint block`);
        if (penaltiesFrom(header.penalties).length !== 0) fail(`${at}: penalties ${penaltiesFrom(header.penalties)}`);
        if (n > epoch) {
          const cp = await getPosvHeader(full, checkpointOf(n, epoch));
          const pairs = expectedPairs(validatorsFromExtra(cp.extraData), attestorIndicesFrom(cp.newAttestors), n, epoch);
          const creator = await recoverCreator(header);
          const attestor = await recoverAttestor(header);
          if (attestor !== pairs.get(creator)) fail(`${at}: attestor ${attestor}, the pair oracle gives ${pairs.get(creator)} for creator ${creator}`);
        }

        // Raw transactions and receipts.
        const raws: Hex[] = [];
        const receipts: RpcReceipt[] = [];
        for (let i = 0; i < block.transactions.length; i++) {
          raws.push(await call<Hex>(node, "eth_getRawTransactionByBlockNumberAndIndex", [numberToHex(n), numberToHex(i)]));
          receipts.push(await call<RpcReceipt>(node, "eth_getTransactionReceipt", [block.transactions[i]!.hash]));
        }

        // Criterion 2: transaction and receipt roots.
        const txRoot = orderedTrieRoot(raws);
        if (txRoot !== block.transactionsRoot) fail(`${at}: transactionsRoot ${block.transactionsRoot}, trie of raw txs ${txRoot}`);
        const rcRoot = orderedTrieRoot(
          receipts.map((r) =>
            encodeReceipt({ status: r.status === "0x1" ? "success" : "reverted", cumulativeGasUsed: hexToBigInt(r.cumulativeGasUsed), logsBloom: r.logsBloom, logs: r.logs }),
          ),
        );
        if (rcRoot !== block.receiptsRoot) fail(`${at}: receiptsRoot ${block.receiptsRoot}, trie of receipts ${rcRoot}`);

        // Criterion 3: blooms.
        const blockBloom = orBlooms(receipts.map((r) => r.logsBloom));
        if (blockBloom !== block.logsBloom.toLowerCase()) fail(`${at}: logsBloom is not the OR of its receipts' blooms`);
        for (const r of receipts) if (logsBloom(r.logs) !== r.logsBloom.toLowerCase()) fail(`${at}: receipt ${r.transactionHash} bloom is not the bloom of its logs`);

        // Criterion 4: consistency across methods.
        const count = (m: string, p: unknown) => call<Hex>(node, m, [p]).then(hexNum);
        if ((await count("eth_getBlockTransactionCountByNumber", numberToHex(n))) !== block.transactions.length) fail(`${at}: tx count by number`);
        if ((await count("eth_getBlockTransactionCountByHash", block.hash)) !== block.transactions.length) fail(`${at}: tx count by hash`);
        if ((await count("eth_getUncleCountByBlockNumber", numberToHex(n))) !== 0) fail(`${at}: uncle count by number`);
        if ((await count("eth_getUncleCountByBlockHash", block.hash)) !== 0) fail(`${at}: uncle count by hash`);
        let prevCumulative = 0n;
        for (let i = 0; i < block.transactions.length; i++) {
          const tx = block.transactions[i]!;
          const r = receipts[i]!;
          const byIndex = await call<RpcTx>(node, "eth_getTransactionByBlockNumberAndIndex", [numberToHex(n), numberToHex(i)]);
          const byHashIndex = await call<RpcTx>(node, "eth_getTransactionByBlockHashAndIndex", [block.hash, numberToHex(i)]);
          const byTxHash = await call<RpcTx>(node, "eth_getTransactionByHash", [tx.hash]);
          for (const [name, other] of [["by number and index", byIndex], ["by hash and index", byHashIndex], ["by hash", byTxHash]] as const) {
            if (JSON.stringify(other) !== JSON.stringify(tx)) fail(`${at} tx ${i}: ${name} differs from the block's`);
          }
          if (keccak256(raws[i]!) !== tx.hash) fail(`${at} tx ${i}: keccak(raw) != hash`);
          if (r.transactionHash !== tx.hash || r.blockHash !== block.hash || r.blockNumber !== block.number || hexNum(r.transactionIndex) !== i) fail(`${at} tx ${i}: receipt position fields`);
          if (r.from.toLowerCase() !== tx.from.toLowerCase() || (r.to ?? null)?.toLowerCase() !== (tx.to ?? null)?.toLowerCase()) fail(`${at} tx ${i}: receipt from/to`);
          const wantContract = tx.to === null ? getContractAddress({ from: getAddress(tx.from), nonce: hexToBigInt(tx.nonce) }) : null;
          if ((r.contractAddress ? getAddress(r.contractAddress) : null) !== wantContract) fail(`${at} tx ${i}: contractAddress ${r.contractAddress}, want ${wantContract}`);
          const cumulative = hexToBigInt(r.cumulativeGasUsed);
          if (cumulative - prevCumulative !== hexToBigInt(r.gasUsed)) fail(`${at} tx ${i}: gasUsed is not the cumulative difference`);
          prevCumulative = cumulative;
          r.logs.forEach((l, j) => {
            if (l.transactionHash !== tx.hash || l.blockHash !== block.hash || l.removed) fail(`${at} tx ${i} log ${j}: position fields`);
          });
          if (node === network.fullNode && decodeSignCall({ to: tx.to as Address | null, input: tx.input }, blockSigner) && r.status === "0x1") {
            nativeSigns++;
            signTxHashes.add(tx.hash);
          }
        }
        if (prevCumulative !== hexToBigInt(block.gasUsed)) fail(`${at}: last cumulativeGasUsed ${prevCumulative} != gasUsed ${hexToBigInt(block.gasUsed)}`);
        if (block.uncles.length !== 0) fail(`${at}: has uncles`);
      }
    }

    // Criterion 5: eth_getLogs.
    const range = { fromBlock: "0x0", toBlock: numberToHex(end) };
    const signLogs = await call<RpcLog[]>(network.fullNode, "eth_getLogs", [{ ...range, address: blockSigner }]);
    const logsPerTx = new Map<Hex, number>();
    for (const l of signLogs) logsPerTx.set(l.transactionHash, (logsPerTx.get(l.transactionHash) ?? 0) + 1);
    for (const h of signTxHashes) if (logsPerTx.get(h) !== 1) fail(`eth_getLogs 0x89: native sign ${h} has ${logsPerTx.get(h) ?? 0} logs, want 1`);
    for (const h of logsPerTx.keys()) if (!signTxHashes.has(h)) fail(`eth_getLogs 0x89: a log of ${h}, which is not a successful native sign`);
    if (nativeSigns === 0) throw new Error(`setup: no native sign transaction in 0..${end}`);
    for (const blockHash of new Set(signLogs.map((l) => l.blockHash))) {
      const byBlock = await call<RpcLog[]>(network.fullNode, "eth_getLogs", [{ blockHash, address: blockSigner }]);
      const want = signLogs.filter((l) => l.blockHash === blockHash);
      if (JSON.stringify(byBlock) !== JSON.stringify(want)) fail(`eth_getLogs by blockHash ${blockHash} differs from the range query`);
    }
    const fixtureLogs = await call<RpcLog[]>(network.fullNode, "eth_getLogs", [{ ...range, address: logAddress, topics: [word] }]);
    const callLogs = (await call<RpcReceipt>(network.fullNode, "eth_getTransactionReceipt", [logCall.transactionHash])).logs;
    if (JSON.stringify(fixtureLogs) !== JSON.stringify(callLogs) || callLogs.length !== 1) fail(`eth_getLogs fixture: ${JSON.stringify(fixtureLogs)}, receipt ${JSON.stringify(callLogs)}`);
    const otherTopic = await call<RpcLog[]>(network.fullNode, "eth_getLogs", [{ ...range, address: logAddress, topics: [pad("0x01", { size: 32 })] }]);
    if (otherTopic.length !== 0) fail(`eth_getLogs fixture with another topic returned ${otherTopic.length} logs`);

    // Criterion 6: eth_estimateGas and eth_call.
    const estimate = (tx: object) => call<Hex>(network.fullNode, "eth_estimateGas", [tx]).then(hexToBigInt);
    const plain = await estimate({ from: a.address, to: recipient, value: "0x1" });
    if (plain !== 21_000n) fail(`eth_estimateGas transfer: ${plain}, want 21000`);
    const word2 = keccak256(stringToHex("rpc-2 estimated word"));
    const est = await estimate({ from: a.address, to: logAddress, data: word2 });
    const estimated = await receiptOf(await send({ to: logAddress, data: word2, gas: est }));
    if (estimated.status !== "success" || estimated.gasUsed > est) fail(`fixture call with the estimated ${est} gas: ${estimated.status}, used ${estimated.gasUsed}`);
    lastBlock = Math.max(lastBlock, Number(estimated.blockNumber));
    try {
      await call(network.fullNode, "eth_call", [{ from: a.address, to: revertAddress }, numberToHex(end)]);
      fail(`eth_call of the reverting fixture succeeded`);
    } catch (err) {
      if (!(err instanceof RpcError) || !err.message.includes("execution reverted")) fail(`eth_call of the reverting fixture: ${err}`);
    }

    // Criterion 7: eth_getProof verifies against the state root.
    const proofBlock = epoch;
    const root = (await call<RpcBlock>(network.archiveNode, "eth_getBlockByNumber", [numberToHex(proofBlock), false])).stateRoot;
    for (const address of [a.address, logAddress]) {
      const proof = await call<{ balance: Hex; nonce: Hex; codeHash: Hex; storageHash: Hex; accountProof: Hex[] }>(network.archiveNode, "eth_getProof", [address, [], numberToHex(proofBlock)]);
      const value = verifyProof(root, keccak256(address), proof.accountProof);
      if (!value) {
        fail(`eth_getProof ${address}: the proof shows no account`);
        continue;
      }
      const [nonce, balance, storageRoot, codeHash] = fromRlp(value, "hex") as Hex[];
      const balanceAt = await call<Hex>(network.archiveNode, "eth_getBalance", [address, numberToHex(proofBlock)]);
      const nonceAt = await call<Hex>(network.archiveNode, "eth_getTransactionCount", [address, numberToHex(proofBlock)]);
      const code = await call<Hex>(network.archiveNode, "eth_getCode", [address, numberToHex(proofBlock)]);
      if (quantity(balance!) !== numberToHex(hexToBigInt(balanceAt)) || quantity(balance!) !== numberToHex(hexToBigInt(proof.balance))) fail(`eth_getProof ${address}: balance`);
      if (quantity(nonce!) !== numberToHex(hexToBigInt(nonceAt)) || quantity(nonce!) !== numberToHex(hexToBigInt(proof.nonce))) fail(`eth_getProof ${address}: nonce`);
      if (codeHash !== keccak256(code) || codeHash !== proof.codeHash || storageRoot !== proof.storageHash) fail(`eth_getProof ${address}: code hash or storage root`);
    }

    // Criterion 8: node methods.
    for (const node of network.nodes) {
      if (hexNum(await call<Hex>(node, "eth_chainId")) !== network.profile.chainId) fail(`${node.name}: eth_chainId`);
      if ((await call<string>(node, "net_version")) !== String(network.profile.chainId)) fail(`${node.name}: net_version`);
      if ((await call<unknown>(node, "eth_syncing")) !== false) fail(`${node.name}: eth_syncing is not false`);
      const mining = await call<boolean>(node, "eth_mining");
      if (mining !== (node.role === "validator")) fail(`${node.name}: eth_mining ${mining}`);
      if (node.role === "validator" && getAddress(await call<Hex>(node, "eth_coinbase")) !== node.account!.address) fail(`${node.name}: eth_coinbase is not its etherbase`);
    }

    console.log(`[RPC-2] blocks 0..${end} on the full and archive nodes; ${nativeSigns} native sign txs`);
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
