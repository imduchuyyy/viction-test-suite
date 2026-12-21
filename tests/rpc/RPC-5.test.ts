import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { type Address, type Hex, type PublicClient, getAddress, keccak256, numberToHex, parseGwei, stringToHex, zeroAddress, zeroHash } from "viem";
import { isCheckpoint } from "../../src/chain/epoch.ts";
import { validatorsFromExtra } from "../../src/chain/header.ts";
import { waitFor } from "../../src/chain/wait.ts";
import { getPosvHeader } from "../../src/client/blocks.ts";
import { publicClientFor } from "../../src/client/clients.ts";
import { GraphqlError, graphql } from "../../src/client/graphql.ts";
import { nonceAt, sendLegacy, signTx } from "../../src/client/txs.ts";
import { KEEP_NETWORK } from "../../src/config.ts";
import { LOG_RUNTIME, REVERT_RUNTIME, initCodeFor } from "../../src/contracts/fixtures.ts";
import type { KeyedAccount } from "../../src/genesis/accounts.ts";
import { InvariantMonitor } from "../../src/invariants/index.ts";
import { type Network, type NetworkNode, startNetwork, waitForHeight } from "../../src/network/network.ts";
import { TX_GAS } from "../../src/oracle/gas.ts";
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
  console.log(`[RPC-5] node logs:\n${network.nodes.map((n) => `  ${n.name.padEnd(12)} ${n.logPath}`).join("\n")}`);
  if (KEEP_NETWORK) {
    console.log(`[RPC-5] KEEP_NETWORK=1: network left running; stop it with \`bun run down\``);
    return;
  }
  await network.stop();
});

const TX_FIELDS = `hash nonce index from { address } to { address } value gasPrice maxFeePerGas maxPriorityFeePerGas gas inputData
  block { hash number } status gasUsed cumulativeGasUsed effectiveGasPrice createdContract { address }
  logs { index account { address } topics data transaction { hash } } r s v type accessList { address }`;
const BLOCK_FIELDS = `number hash parent { hash } nonce transactionsRoot transactionCount stateRoot receiptsRoot miner { address }
  extraData gasLimit gasUsed baseFeePerGas timestamp logsBloom mixHash difficulty totalDifficulty ommerCount ommers { hash }
  ommerHash transactions { ${TX_FIELDS} }`;

type Num = number | string;
interface GqlLog {
  index: number;
  account: { address: Hex };
  topics: Hex[];
  data: Hex;
  transaction: { hash: Hex };
}
interface GqlTx {
  hash: Hex;
  nonce: Num;
  index: number | null;
  from: { address: Hex };
  to: { address: Hex } | null;
  value: Num;
  gasPrice: Num;
  maxFeePerGas: Num | null;
  maxPriorityFeePerGas: Num | null;
  gas: Num;
  inputData: Hex;
  block: { hash: Hex; number: Num };
  status: Num | null;
  gasUsed: Num | null;
  cumulativeGasUsed: Num | null;
  effectiveGasPrice: Num | null;
  createdContract: { address: Hex } | null;
  logs: GqlLog[] | null;
  r: Num;
  s: Num;
  v: Num;
  type: number | null;
  accessList: { address: Hex }[] | null;
}
interface GqlBlock {
  number: Num;
  hash: Hex;
  parent: { hash: Hex } | null;
  nonce: Hex;
  transactionsRoot: Hex;
  transactionCount: number | null;
  stateRoot: Hex;
  receiptsRoot: Hex;
  miner: { address: Hex };
  extraData: Hex;
  gasLimit: Num;
  gasUsed: Num;
  baseFeePerGas: Num | null;
  timestamp: Num;
  logsBloom: Hex;
  mixHash: Hex;
  difficulty: Num;
  totalDifficulty: Num;
  ommerCount: number | null;
  ommers: { hash: Hex }[] | null;
  ommerHash: Hex;
  transactions: GqlTx[] | null;
}
interface RpcLog {
  address: Hex;
  topics: Hex[];
  data: Hex;
  transactionHash: Hex;
  logIndex: Hex;
}
interface RpcTx {
  hash: Hex;
  nonce: Hex;
  transactionIndex: Hex;
  from: Hex;
  to: Hex | null;
  value: Hex;
  gasPrice: Hex;
  gas: Hex;
  input: Hex;
  blockHash: Hex;
  blockNumber: Hex;
  r: Hex;
  s: Hex;
  v: Hex;
  type?: Hex;
}
interface RpcReceipt {
  status: Hex;
  gasUsed: Hex;
  cumulativeGasUsed: Hex;
  effectiveGasPrice?: Hex;
  contractAddress: Hex | null;
  logs: RpcLog[];
}
interface RpcBlock {
  number: Hex;
  hash: Hex;
  parentHash: Hex;
  nonce: Hex;
  transactionsRoot: Hex;
  stateRoot: Hex;
  receiptsRoot: Hex;
  miner: Hex;
  extraData: Hex;
  gasLimit: Hex;
  gasUsed: Hex;
  baseFeePerGas?: Hex;
  timestamp: Hex;
  logsBloom: Hex;
  mixHash: Hex;
  difficulty: Hex;
  totalDifficulty: Hex;
  sha3Uncles: Hex;
  uncles: Hex[];
  transactions: RpcTx[];
}

// Long variables go as decimal strings: geth 1.10.7's Long.UnmarshalGraphQL (graphql/graphql.go) accepts a
// string, int32, or int64, and a JSON variable number decodes as float64, which it refuses. FilterCriteria's
// fromBlock/toBlock are declared Long in the schema but are *hexutil.Uint64 in Go, so they go as 0x-hex strings.

/** A GraphQL Long (JSON number), BigInt or hexutil value (0x-hex string), or decimal string, as an integer. */
const int = (v: Num | null | undefined): bigint | null => (v === null || v === undefined ? null : BigInt(v));
const addr = (a: Hex | null | undefined) => (a ? getAddress(a) : null);
const lower = (h: Hex) => h.toLowerCase();
const canon = (x: unknown) => JSON.stringify(x, (_, v) => (typeof v === "bigint" ? v.toString() : v));
const call = <T>(node: NetworkNode, method: string, params: unknown[] = []) => rpc<T>(node.rpcUrl, method, params);

const logFromGql = (l: GqlLog) => ({ index: BigInt(l.index), address: addr(l.account.address), topics: l.topics.map(lower), data: lower(l.data), tx: lower(l.transaction.hash) });
const logFromRpc = (l: RpcLog) => ({ index: BigInt(l.logIndex), address: addr(l.address), topics: l.topics.map(lower), data: lower(l.data), tx: lower(l.transactionHash) });

const txFromGql = (t: GqlTx) => ({
  hash: lower(t.hash),
  nonce: int(t.nonce),
  index: int(t.index),
  from: addr(t.from.address),
  to: addr(t.to?.address),
  value: int(t.value),
  gasPrice: int(t.gasPrice),
  gas: int(t.gas),
  input: lower(t.inputData),
  blockHash: lower(t.block.hash),
  blockNumber: int(t.block.number),
  r: int(t.r),
  s: int(t.s),
  v: int(t.v),
});
const txFromRpc = (t: RpcTx) => ({
  hash: lower(t.hash),
  nonce: int(t.nonce),
  index: int(t.transactionIndex),
  from: addr(t.from),
  to: addr(t.to),
  value: int(t.value),
  gasPrice: int(t.gasPrice),
  gas: int(t.gas),
  input: lower(t.input),
  blockHash: lower(t.blockHash),
  blockNumber: int(t.blockNumber),
  r: int(t.r),
  s: int(t.s),
  v: int(t.v),
});
const receiptFromGql = (t: GqlTx) => ({
  status: int(t.status),
  gasUsed: int(t.gasUsed),
  cumulativeGasUsed: int(t.cumulativeGasUsed),
  effectiveGasPrice: int(t.effectiveGasPrice),
  contractAddress: addr(t.createdContract?.address),
  logs: (t.logs ?? []).map(logFromGql),
});
const receiptFromRpc = (r: RpcReceipt) => ({
  status: int(r.status),
  gasUsed: int(r.gasUsed),
  cumulativeGasUsed: int(r.cumulativeGasUsed),
  effectiveGasPrice: int(r.effectiveGasPrice),
  contractAddress: addr(r.contractAddress),
  logs: r.logs.map(logFromRpc),
});
const headerFromGql = (b: GqlBlock) => ({
  number: int(b.number),
  hash: lower(b.hash),
  parentHash: b.parent ? lower(b.parent.hash) : zeroHash,
  nonce: lower(b.nonce),
  transactionsRoot: lower(b.transactionsRoot),
  stateRoot: lower(b.stateRoot),
  receiptsRoot: lower(b.receiptsRoot),
  miner: addr(b.miner.address),
  extraData: lower(b.extraData),
  gasLimit: int(b.gasLimit),
  gasUsed: int(b.gasUsed),
  timestamp: int(b.timestamp),
  logsBloom: lower(b.logsBloom),
  mixHash: lower(b.mixHash),
  difficulty: int(b.difficulty),
  totalDifficulty: int(b.totalDifficulty),
  sha3Uncles: lower(b.ommerHash),
  transactionCount: int(b.transactionCount),
});
const headerFromRpc = (b: RpcBlock) => ({
  number: int(b.number),
  hash: lower(b.hash),
  parentHash: lower(b.parentHash),
  nonce: lower(b.nonce),
  transactionsRoot: lower(b.transactionsRoot),
  stateRoot: lower(b.stateRoot),
  receiptsRoot: lower(b.receiptsRoot),
  miner: addr(b.miner),
  extraData: lower(b.extraData),
  gasLimit: int(b.gasLimit),
  gasUsed: int(b.gasUsed),
  timestamp: int(b.timestamp),
  logsBloom: lower(b.logsBloom),
  mixHash: lower(b.mixHash),
  difficulty: int(b.difficulty),
  totalDifficulty: int(b.totalDifficulty),
  sha3Uncles: lower(b.sha3Uncles),
  transactionCount: BigInt(b.transactions.length),
});

describe("rpc", () => {
  test("RPC-5 GraphQL returns the same blocks, transactions, receipts, logs, state, and calls as JSON-RPC", async () => {
    const { epoch, period } = network.profile.posv;
    const { viction } = network.genesis.config;
    const chainId = network.profile.chainId;
    const blockSigner = getAddress(viction.validatorBlockSignContract);
    const blockWait = (blocks: number) => (blocks * period * 2 + 60) * 1000;
    const fn = network.fullNode;
    const [a] = network.accounts.testAccounts as [KeyedAccount];
    const send = (tx: { to?: Address; data?: Hex; value?: bigint; gas: bigint }) => sendLegacy(fn, chainId, a, { ...tx, gasPrice: GAS_PRICE });
    const receiptOf = async (hash: Hex) => full.waitForTransactionReceipt({ hash, timeout: 60_000 });
    const fails: string[] = [];
    const fail = (m: string) => fails.push(m);

    // Step 1: setup transactions; the transfer goes through GraphQL sendRawTransaction.
    const recipient = getAddress(keccak256(stringToHex("rpc-5 recipient")).slice(0, 42));
    const raw = await signTx(a, { type: "legacy", chainId, nonce: await nonceAt(fn, a.address, "pending"), gasPrice: GAS_PRICE, gas: TX_GAS, to: recipient, value: 1n });
    const mutation = await graphql<{ sendRawTransaction: Hex }>(fn, "mutation ($data: Bytes!) { sendRawTransaction(data: $data) }", { data: raw });
    const transferHash = mutation.sendRawTransaction;
    if (lower(transferHash) !== lower(keccak256(raw))) fail(`criterion 8: sendRawTransaction returned ${transferHash}, keccak256(raw) is ${keccak256(raw)}`);
    const transfer = await receiptOf(transferHash);
    const logDeploy = await receiptOf(await send({ data: initCodeFor(LOG_RUNTIME), gas: 200_000n }));
    const logAddress = getAddress(logDeploy.contractAddress!);
    const word = keccak256(stringToHex("rpc-5 log word"));
    const logCall = await receiptOf(await send({ to: logAddress, data: word, gas: 100_000n }));
    const revertDeploy = await receiptOf(await send({ data: initCodeFor(REVERT_RUNTIME), gas: 200_000n }));
    const revertAddress = getAddress(revertDeploy.contractAddress!);
    const revertCall = await receiptOf(await send({ to: revertAddress, gas: 100_000n }));
    expect([transfer.status, logDeploy.status, logCall.status, revertDeploy.status, revertCall.status]).toEqual(["success", "success", "success", "success", "reverted"]);
    const L = Number(revertCall.blockNumber);
    const H = Math.max(epoch + viction.validatorSignInterval, L + viction.validatorSignInterval);

    // Step 2.
    await waitForHeight(network, H, blockWait(H));
    lastBlock = H;

    // Steps 3-4: blocks, transactions, receipts.
    let nativeSigns = 0;
    let revertSeen = false;
    let creationSeen = false;
    for (let n = 0; n <= H; n++) {
      const rpcBlock = await call<RpcBlock>(fn, "eth_getBlockByNumber", [numberToHex(n), true]);
      const { block: byNumber } = await graphql<{ block: GqlBlock }>(fn, `query ($n: Long) { block(number: $n) { ${BLOCK_FIELDS} } }`, { n: String(n) });
      const { block: byHash } = await graphql<{ block: GqlBlock }>(fn, `query ($h: Bytes32) { block(hash: $h) { ${BLOCK_FIELDS} } }`, { h: rpcBlock.hash });
      if (canon(byHash) !== canon(byNumber)) fail(`criterion 2: block ${n} by hash differs from by number`);
      if (canon(headerFromGql(byNumber)) !== canon(headerFromRpc(rpcBlock))) fail(`criterion 2: block ${n}: GraphQL ${canon(headerFromGql(byNumber))}, JSON-RPC ${canon(headerFromRpc(rpcBlock))}`);
      if ((n === 0) !== (byNumber.parent === null)) fail(`criterion 2: block ${n} parent ${canon(byNumber.parent)}`);
      const extras = { miner: addr(byNumber.miner.address), baseFeePerGas: byNumber.baseFeePerGas, rpcBaseFee: rpcBlock.baseFeePerGas ?? null, ommerCount: byNumber.ommerCount, ommers: byNumber.ommers };
      if (canon(extras) !== canon({ miner: zeroAddress, baseFeePerGas: null, rpcBaseFee: null, ommerCount: 0, ommers: [] })) fail(`criterion 2: block ${n} extras ${canon(extras)}`);
      if (isCheckpoint(n, epoch) && n > 0 && validatorsFromExtra(byNumber.extraData as Hex).length !== network.validators.length) fail(`criterion 2: checkpoint ${n} extraData lists ${validatorsFromExtra(byNumber.extraData as Hex).length} validators`);
      // getPosvHeader hashes the header items of debug_getBlockRlp: keccak256(rlp(header)).
      if (lower((await getPosvHeader(full, n)).hash) !== lower(byNumber.hash)) fail(`criterion 2: block ${n} hash ${byNumber.hash} is not keccak256 of debug_getBlockRlp's header`);

      const gqlTxs = byNumber.transactions ?? [];
      if (gqlTxs.length !== rpcBlock.transactions.length) fail(`criterion 3: block ${n} has ${gqlTxs.length} GraphQL transactions, ${rpcBlock.transactions.length} JSON-RPC`);
      for (const [i, t] of gqlTxs.entries()) {
        const r = rpcBlock.transactions[i];
        if (!r) continue;
        if (canon(txFromGql(t)) !== canon(txFromRpc(r))) fail(`criterion 3: block ${n} tx ${i}: GraphQL ${canon(txFromGql(t))}, JSON-RPC ${canon(txFromRpc(r))}`);
        const shape = { type: t.type, maxFeePerGas: t.maxFeePerGas, maxPriorityFeePerGas: t.maxPriorityFeePerGas, accessList: t.accessList ?? [] };
        if (canon(shape) !== canon({ type: 0, maxFeePerGas: null, maxPriorityFeePerGas: null, accessList: [] })) fail(`criterion 3: ${t.hash} shape ${canon(shape)}`);
        const { transaction: lookedUp } = await graphql<{ transaction: GqlTx }>(fn, `query ($h: Bytes32!) { transaction(hash: $h) { ${TX_FIELDS} } }`, { h: t.hash });
        if (canon(lookedUp) !== canon(t)) fail(`criterion 3: transaction(${t.hash}) differs from the block's transaction ${i}`);
        const receipt = await call<RpcReceipt>(fn, "eth_getTransactionReceipt", [t.hash]);
        if (canon(receiptFromGql(t)) !== canon(receiptFromRpc(receipt))) fail(`criterion 4: ${t.hash}: GraphQL ${canon(receiptFromGql(t))}, JSON-RPC ${canon(receiptFromRpc(receipt))}`);
        const to = addr(t.to?.address);
        if (to === blockSigner) {
          const logs = t.logs ?? [];
          if (int(t.status) === 1n && int(t.gasUsed) === 0n && logs.length === 1 && addr(logs[0]!.account.address) === blockSigner && logs[0]!.topics.length === 0 && lower(logs[0]!.data) === "0x") nativeSigns++;
        }
        if (lower(t.hash) === lower(revertCall.transactionHash)) revertSeen = int(t.status) === 0n && (t.logs ?? []).length === 0;
        if (lower(t.hash) === lower(logDeploy.transactionHash)) creationSeen = addr(t.createdContract?.address) === logAddress && t.to === null;
      }

      // Criterion 5: per-block logs.
      const { block: withLogs } = await graphql<{ block: { logs: GqlLog[] } }>(fn, "query ($n: Long) { block(number: $n) { logs(filter: {}) { index account { address } topics data transaction { hash } } } }", { n: String(n) });
      const rpcLogs = await call<RpcLog[]>(fn, "eth_getLogs", [{ blockHash: rpcBlock.hash }]);
      if (canon(withLogs.logs.map(logFromGql)) !== canon(rpcLogs.map(logFromRpc))) fail(`criterion 5: block ${n} logs differ`);
    }
    if (nativeSigns === 0) fail("criterion 4: no native sign transaction with status 1, gasUsed 0, and one empty log");
    if (!revertSeen) fail("criterion 4: the reverted call is not status 0 with no logs");
    if (!creationSeen) fail("criterion 4: the creation's createdContract is not the receipt's contractAddress");

    const { blocks } = await graphql<{ blocks: { number: Num; hash: Hex }[] }>(fn, "query ($to: Long) { blocks(from: 0, to: $to) { number hash } }", { to: String(H) });
    const rangeWant = await Promise.all([...Array(H + 1).keys()].map(async (n) => ({ number: BigInt(n), hash: lower((await call<RpcBlock>(fn, "eth_getBlockByNumber", [numberToHex(n), false])).hash) })));
    if (canon(blocks.map((b) => ({ number: int(b.number), hash: lower(b.hash) }))) !== canon(rangeWant)) fail("criterion 2: blocks(from: 0, to: H) differs from eth_getBlockByNumber");

    // Criterion 5: range logs.
    const LOG_FIELDS = "index account { address } topics data transaction { hash }";
    for (const [label, filter, rpcFilter] of [
      ["unfiltered", {}, {}],
      ["block signer", { addresses: [blockSigner] }, { address: [blockSigner] }],
      ["fixture and topic", { addresses: [logAddress], topics: [[word]] }, { address: [logAddress], topics: [[word]] }],
    ] as const) {
      const { logs } = await graphql<{ logs: GqlLog[] }>(fn, `query ($f: FilterCriteria!) { logs(filter: $f) { ${LOG_FIELDS} } }`, { f: { fromBlock: "0x0", toBlock: numberToHex(H), ...filter } });
      const want = await call<RpcLog[]>(fn, "eth_getLogs", [{ fromBlock: "0x0", toBlock: numberToHex(H), ...rpcFilter }]);
      if (canon(logs.map(logFromGql)) !== canon(want.map(logFromRpc))) fail(`criterion 5: logs (${label}): GraphQL ${logs.length} entries, eth_getLogs ${want.length}`);
      if (want.length === 0) fail(`criterion 5: eth_getLogs (${label}) found nothing to compare`);
    }

    // Step 5 and criterion 6: accounts.
    const addresses = [a.address, recipient, logAddress, getAddress(viction.validatorContract), blockSigner, getAddress(viction.randomizerContract), ...network.accounts.validators.map((v) => v.address), network.accounts.owner.address, getAddress(viction.rewardFoundationAddress)];
    for (const n of [0, epoch, H]) {
      for (const address of addresses) {
        const { block } = await graphql<{ block: { account: { balance: Num; transactionCount: Num; code: Hex; storage: Hex } } }>(
          fn,
          "query ($n: Long, $a: Address!) { block(number: $n) { account(address: $a) { balance transactionCount code storage(slot: \"0x0000000000000000000000000000000000000000000000000000000000000000\") } } }",
          { n: String(n), a: address },
        );
        const got = { balance: int(block.account.balance), nonce: int(block.account.transactionCount), code: lower(block.account.code), storage: lower(block.account.storage) };
        const want = {
          balance: int(await call<Hex>(fn, "eth_getBalance", [address, numberToHex(n)])),
          nonce: int(await call<Hex>(fn, "eth_getTransactionCount", [address, numberToHex(n)])),
          code: lower(await call<Hex>(fn, "eth_getCode", [address, numberToHex(n)])),
          storage: lower(await call<Hex>(fn, "eth_getStorageAt", [address, "0x0", numberToHex(n)])),
        };
        if (canon(got) !== canon(want)) fail(`criterion 6: ${address} at ${n}: GraphQL ${canon(got)}, JSON-RPC ${canon(want)}`);
      }
    }

    // Step 6 and criterion 7: calls at H.
    const freshWord = keccak256(stringToHex("rpc-5 call word"));
    const cases = [
      { label: "log fixture", data: { from: a.address, to: logAddress, data: freshWord } },
      { label: "revert fixture", data: { from: a.address, to: revertAddress } },
      { label: "transfer", data: { from: a.address, to: recipient, value: "0x1" } },
    ];
    for (const c of cases) {
      const { block } = await graphql<{ block: { call: { status: Num; data: Hex } } }>(fn, "query ($n: Long, $d: CallData!) { block(number: $n) { call(data: $d) { status data } } }", { n: String(H), d: c.data });
      // estimateGas is queried on its own. For the revert fixture it is the one query expected to answer with a
      // GraphQL error (an execution-reverted estimate, as eth_estimateGas errors); any other error fails the test.
      let gqlEstimate: bigint | string;
      try {
        gqlEstimate = int((await graphql<{ block: { estimateGas: Num } }>(fn, "query ($n: Long, $d: CallData!) { block(number: $n) { estimateGas(data: $d) } }", { n: String(H), d: c.data })).block.estimateGas)!;
      } catch (err) {
        if (!(err instanceof GraphqlError) || c.label !== "revert fixture") throw err;
        gqlEstimate = `error: ${err.message}`;
      }
      let rpcCall: string;
      try {
        rpcCall = lower(await call<Hex>(fn, "eth_call", [c.data, numberToHex(H)]));
      } catch (err) {
        rpcCall = err instanceof RpcError ? `error: ${err.message}` : String(err);
      }
      if (c.label === "revert fixture") {
        if (int(block.call.status) !== 0n || lower(block.call.data) !== "0x" || !rpcCall.includes("execution reverted")) fail(`criterion 7: revert fixture: GraphQL ${canon(block.call)}, eth_call ${rpcCall}`);
      } else if (int(block.call.status) !== 1n || lower(block.call.data) !== rpcCall) {
        fail(`criterion 7: ${c.label}: GraphQL ${canon(block.call)}, eth_call ${rpcCall}`);
      }
      if (c.label === "log fixture" && rpcCall !== lower(freshWord)) fail(`criterion 7: log fixture eth_call returned ${rpcCall}, not the word`);
      let rpcEstimate: bigint | string;
      try {
        rpcEstimate = int(await call<Hex>(fn, "eth_estimateGas", [c.data, numberToHex(H)]))!;
      } catch (err) {
        rpcEstimate = err instanceof RpcError ? `error: ${err.message}` : String(err);
      }
      if (c.label === "revert fixture") {
        const bothReverted = typeof gqlEstimate === "string" && typeof rpcEstimate === "string" && gqlEstimate.includes("execution reverted") && rpcEstimate.includes("execution reverted");
        if (!bothReverted) fail(`criterion 7: revert fixture estimateGas GraphQL ${gqlEstimate}, eth_estimateGas ${rpcEstimate}`);
      } else if (gqlEstimate !== rpcEstimate) {
        fail(`criterion 7: ${c.label} estimateGas GraphQL ${gqlEstimate}, eth_estimateGas ${rpcEstimate}`);
      }
      if (c.label === "transfer" && rpcEstimate !== TX_GAS) fail(`criterion 7: transfer estimate ${rpcEstimate}, want ${TX_GAS}`);
    }

    // Criterion 8: the mutation's transaction propagated.
    const onV0 = await call<{ hash: Hex } | null>(network.validators[0]!, "eth_getTransactionByHash", [transferHash]);
    if (!onV0 || lower(onV0.hash) !== lower(transferHash)) fail(`criterion 8: validator-0 returns ${canon(onV0)} for ${transferHash}`);

    // Step 7 and criterion 9: top level.
    const top = await graphql<{ chainID: Num; syncing: unknown }>(fn, "{ chainID syncing { currentBlock } }");
    if (int(top.chainID) !== BigInt(chainId) || int(await call<Hex>(fn, "eth_chainId")) !== BigInt(chainId)) fail(`criterion 9: chainID ${top.chainID}, profile ${chainId}`);
    if (top.syncing !== null || (await call<unknown>(fn, "eth_syncing")) !== false) fail(`criterion 9: syncing ${canon(top.syncing)}`);
    const price = await waitFor(
      async () => {
        const head0 = await full.getBlockNumber();
        const g1 = int((await graphql<{ gasPrice: Num }>(fn, "{ gasPrice }")).gasPrice);
        const r = int(await call<Hex>(fn, "eth_gasPrice"));
        const g2 = int((await graphql<{ gasPrice: Num }>(fn, "{ gasPrice }")).gasPrice);
        const head1 = await full.getBlockNumber();
        return head0 === head1 && g1 === g2 ? { g: g1, r } : undefined;
      },
      { timeoutMs: 60_000, intervalMs: 200, what: "gasPrice reads within one head" },
    );
    if (price.g !== price.r) fail(`criterion 9: gasPrice GraphQL ${price.g}, eth_gasPrice ${price.r}`);
    const future = Number(await full.getBlockNumber()) + 1000;
    const unknownHash = keccak256(stringToHex("rpc-5 unknown"));
    const unknown = await graphql<{ block: unknown; transaction: unknown }>(fn, `query ($n: Long, $h: Bytes32!) { block(number: $n) { hash } transaction(hash: $h) { hash } }`, { n: String(future), h: unknownHash });
    if (unknown.block !== null || unknown.transaction !== null) fail(`criterion 9: unknown block/transaction ${canon(unknown)}`);
    if ((await call<unknown>(fn, "eth_getBlockByNumber", [numberToHex(future), false])) !== null) fail("criterion 9: eth_getBlockByNumber(future) is not null");
    if ((await call<unknown>(fn, "eth_getTransactionByHash", [unknownHash])) !== null) fail("criterion 9: eth_getTransactionByHash(unknown) is not null");

    expect(fails).toEqual([]);
  });

  test("invariants held throughout", async () => {
    expect(lastBlock).toBeGreaterThan(0);
    await waitFor(async () => (monitor.checkedUpTo >= lastBlock ? true : undefined), {
      timeoutMs: 60_000,
      what: `the invariant monitor to check block ${lastBlock} (checked up to ${monitor.checkedUpTo})`,
    });
    monitor.assertClean();
  });
});
