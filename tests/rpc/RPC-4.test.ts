import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { type Address, type Hex, type PublicClient, type TransactionReceipt, getAddress, getContractAddress, hexToBigInt, keccak256, numberToHex, parseGwei, stringToHex } from "viem";
import { waitFor } from "../../src/chain/wait.ts";
import { publicClientFor } from "../../src/client/clients.ts";
import { nonceAt, sendLegacy } from "../../src/client/txs.ts";
import { KEEP_NETWORK } from "../../src/config.ts";
import { LOG_RUNTIME, LOOP_RUNTIME, REVERT_RUNTIME, initCodeFor } from "../../src/contracts/fixtures.ts";
import type { KeyedAccount } from "../../src/genesis/accounts.ts";
import { InvariantMonitor } from "../../src/invariants/index.ts";
import { type Network, startNetwork, waitForHeight } from "../../src/network/network.ts";
import { eip2028Active, intrinsicGas } from "../../src/oracle/gas.ts";
import { decodeSignCall } from "../../src/oracle/specialTxs.ts";
import { rpc } from "../../src/rpc.ts";

setDefaultTimeout(10 * 60_000);

const GAS_PRICE = parseGwei("1");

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
  console.log(`[RPC-4] node logs:\n${network.nodes.map((n) => `  ${n.name.padEnd(12)} ${n.logPath}`).join("\n")}`);
  if (KEEP_NETWORK) {
    console.log(`[RPC-4] KEEP_NETWORK=1: network left running; stop it with \`bun run down\``);
    return;
  }
  await network.stop();
});

interface StructResult {
  gas: number;
  failed: boolean;
  returnValue: string;
  structLogs: unknown[];
}
interface CallResult {
  gasUsed: Hex;
  error?: string;
}
type BlockTrace<T> = { result?: T; error?: string }[];

const trace = <T>(method: string, params: unknown[]) => rpc<T>(network.archiveNode.rpcUrl, method, params);

describe("rpc", () => {
  test("RPC-4 debug_trace* replays every transaction as import applied it", async () => {
    const { epoch, period } = network.profile.posv;
    const { viction } = network.genesis.config;
    const blockSigner = getAddress(viction.validatorBlockSignContract);
    const randomizer = getAddress(viction.randomizerContract);
    const end = epoch + viction.validatorSignInterval;
    const blockWait = (blocks: number) => (blocks * period * 2 + 60) * 1000;
    const [a] = network.accounts.testAccounts as [KeyedAccount];

    // Setup: the seven transactions go out back to back with consecutive nonces, so they are mined within a
    // few blocks; the contract addresses follow from the nonces. Waiting for each receipt in turn took
    // about 4.5 blocks per transaction and missed block 25.
    await waitForHeight(network, 2, blockWait(2));
    let nonce = await nonceAt(network.fullNode, a.address, "pending");
    const send = (tx: { to?: Address; data?: Hex; value?: bigint; gas: bigint }) => sendLegacy(network.fullNode, network.profile.chainId, a, { ...tx, gasPrice: GAS_PRICE, nonce: nonce++ });
    const deployed = () => getContractAddress({ from: a.address, nonce: BigInt(nonce - 1) });
    const hashes: Hex[] = [];
    hashes.push(await send({ to: getAddress(keccak256(stringToHex("rpc-4 recipient")).slice(0, 42)), value: 1n, gas: 21_000n }));
    hashes.push(await send({ data: initCodeFor(LOG_RUNTIME), gas: 200_000n }));
    const logAddress = deployed();
    hashes.push(await send({ to: logAddress, data: keccak256(stringToHex("rpc-4 word")), gas: 100_000n }));
    hashes.push(await send({ data: initCodeFor(REVERT_RUNTIME), gas: 200_000n }));
    const revertAddress = deployed();
    hashes.push(await send({ to: revertAddress, gas: 100_000n }));
    hashes.push(await send({ data: initCodeFor(LOOP_RUNTIME), gas: 200_000n }));
    const loopAddress = deployed();
    hashes.push(await send({ to: loopAddress, gas: 50_000n }));
    const [transfer, logDeploy, logCall, revertDeploy, revertCall, loopDeploy, loopCall] = (await Promise.all(
      hashes.map((hash) => archive.waitForTransactionReceipt({ hash, timeout: 60_000 })),
    )) as [TransactionReceipt, TransactionReceipt, TransactionReceipt, TransactionReceipt, TransactionReceipt, TransactionReceipt, TransactionReceipt];
    for (const [r, addr] of [[logDeploy, logAddress], [revertDeploy, revertAddress], [loopDeploy, loopAddress]] as const) {
      if (r.contractAddress && getAddress(r.contractAddress) !== addr) throw new Error(`setup: contract created at ${r.contractAddress}, predicted ${addr}`);
    }
    const testReceipts = [transfer, logDeploy, logCall, revertDeploy, revertCall, loopDeploy, loopCall];
    expect(testReceipts.map((r) => r.status)).toEqual(["success", "success", "success", "success", "reverted", "success", "reverted"]);
    const lastSetup = Math.max(...testReceipts.map((r) => Number(r.blockNumber)));
    if (lastSetup >= epoch - network.profile.posv.gap) throw new Error(`setup: the last setup transaction was mined in block ${lastSetup}, not before ${epoch - network.profile.posv.gap}`);
    const testHashes = new Set<Hex>(testReceipts.map((r) => r.transactionHash));

    await waitForHeight(network, end, blockWait(end));
    lastBlock = end;
    const failures: string[] = [];
    const fail = (msg: string) => failures.push(msg);

    // Steps 2 and criteria 1-2: every block, both tracers, against the receipts.
    const byTx = new Map<Hex, { block: number; index: number; struct: StructResult }>();
    /** A sign and a randomize transaction with no earlier transaction from their sender in their block, for the prestate check. */
    let signHash: Hex | undefined;
    let randomizeHash: Hex | undefined;
    let nativeSigns = 0;
    for (let n = 1; n <= end; n++) {
      const block = await archive.getBlock({ blockNumber: BigInt(n), includeTransactions: true });
      if (block.transactions.length === 0) continue;
      const structs = await trace<BlockTrace<StructResult>>("debug_traceBlockByNumber", [numberToHex(n), {}]);
      const calls = await trace<BlockTrace<CallResult>>("debug_traceBlockByNumber", [numberToHex(n), { tracer: "callTracer" }]);
      if (structs.length !== block.transactions.length || calls.length !== block.transactions.length) {
        fail(`block ${n}: ${structs.length} struct and ${calls.length} call traces for ${block.transactions.length} transactions`);
        continue;
      }
      for (let i = 0; i < block.transactions.length; i++) {
        const tx = block.transactions[i]!;
        const receipt = await archive.getTransactionReceipt({ hash: tx.hash });
        const isSign = decodeSignCall(tx, blockSigner) !== undefined;
        if (isSign) nativeSigns++;
        const kind = isSign ? "sign" : tx.to && getAddress(tx.to) === randomizer ? "randomize" : "normal";
        const firstFromSender = !block.transactions.slice(0, i).some((t) => getAddress(t.from) === getAddress(tx.from));
        if (kind === "sign" && firstFromSender) signHash ??= tx.hash;
        if (kind === "randomize" && firstFromSender) randomizeHash ??= tx.hash;
        const at = `block ${n} tx ${i} (${kind} ${tx.hash})`;
        const s = structs[i]!;
        const c = calls[i]!;
        if (s.error || !s.result) {
          fail(`${at}: struct trace error ${s.error}`);
          continue;
        }
        if (c.error || !c.result) fail(`${at}: call trace error ${c.error}`);
        if (BigInt(s.result.gas) !== receipt.gasUsed) fail(`${at}: traced gas ${s.result.gas}, receipt gasUsed ${receipt.gasUsed}`);
        if (s.result.failed !== (receipt.status === "reverted")) fail(`${at}: traced failed ${s.result.failed}, receipt status ${receipt.status}`);
        // callTracer's top-level gasUsed is the EVM's execution gas (CaptureEnd's startGas - gas), without
        // intrinsic gas and before refunds. The test's own transactions have no refund, so for them it plus
        // the intrinsic gas equals the receipt's; with a refund the receipt's is lower. Native sign
        // transactions do not enter the EVM, so their gas is checked with the struct logger only.
        if (c.result && !isSign) {
          const traced = hexToBigInt(c.result.gasUsed) + intrinsicGas(tx.input, tx.to === null, eip2028Active(network.genesis, n));
          if (testHashes.has(tx.hash) ? traced !== receipt.gasUsed : traced < receipt.gasUsed) {
            fail(`${at}: callTracer gasUsed + intrinsic gas ${traced}, receipt gasUsed ${receipt.gasUsed}`);
          }
        }
        if (isSign && s.result.structLogs.length !== 0) fail(`${at}: ${s.result.structLogs.length} EVM steps for a native sign transaction`);
        byTx.set(tx.hash, { block: n, index: i, struct: s.result });
      }
    }
    if (!signHash || !randomizeHash) throw new Error(`setup: blocks 1..${end} hold no sign or no randomize transaction`);

    // Step 3 and criteria 3-4: per-transaction traces.
    for (const hash of [...testReceipts.map((r) => r.transactionHash), signHash, randomizeHash]) {
      const fromBlock = byTx.get(hash);
      const single = await trace<StructResult>("debug_traceTransaction", [hash, {}]);
      if (!fromBlock) fail(`debug_traceTransaction ${hash}: no block trace result to compare with`);
      else if (JSON.stringify(single) !== JSON.stringify(fromBlock.struct)) fail(`debug_traceTransaction ${hash} differs from its block trace`);
      const tx = await archive.getTransaction({ hash });
      const n = Number(tx.blockNumber);
      const block = await archive.getBlock({ blockNumber: BigInt(n), includeTransactions: true });
      // The sender's pre-state is the state at n − 1 less what its earlier transactions in block n spent
      // (value plus gasUsed × gas price; the test's transactions share a block). A transfer to the sender
      // earlier in the block would make that inexact, so it fails the check instead.
      const before = block.transactions.slice(0, tx.transactionIndex!);
      const earlier = before.filter((t) => getAddress(t.from) === getAddress(tx.from));
      if (before.some((t) => t.to && getAddress(t.to) === getAddress(tx.from) && t.value > 0n)) {
        fail(`prestateTracer ${hash}: an earlier transaction in block ${n} pays its sender; the check would not be exact`);
        continue;
      }
      let spent = 0n;
      for (const t of earlier) spent += t.value + (await archive.getTransactionReceipt({ hash: t.hash })).gasUsed * t.gasPrice!;
      const pre = await trace<Record<string, { balance: Hex; nonce?: number }>>("debug_traceTransaction", [hash, { tracer: "prestateTracer" }]);
      const entry = Object.entries(pre).find(([addr]) => getAddress(addr) === getAddress(tx.from))?.[1];
      const balance = (await archive.getBalance({ address: tx.from, blockNumber: BigInt(n - 1) })) - spent;
      const nonce = (await nonceAt(network.archiveNode, tx.from, n - 1)) + earlier.length;
      if (!entry) fail(`prestateTracer ${hash}: no entry for the sender`);
      else if (hexToBigInt(entry.balance) !== balance || (entry.nonce ?? 0) !== nonce) {
        fail(`prestateTracer ${hash}: sender balance ${hexToBigInt(entry.balance)} nonce ${entry.nonce}, expected ${balance} / ${nonce} (state at ${n - 1} less ${earlier.length} earlier transactions)`);
      }
    }

    // Step 4 and criterion 5: debug_traceCall against eth_call and eth_estimateGas at block epoch.
    const at = numberToHex(epoch);
    const callArgs = { from: a.address, to: logAddress, data: keccak256(stringToHex("rpc-4 traceCall word")) };
    const traced = await trace<StructResult>("debug_traceCall", [callArgs, at, {}]);
    const output = await rpc<Hex>(network.archiveNode.rpcUrl, "eth_call", [callArgs, at]);
    const estimate = hexToBigInt(await rpc<Hex>(network.archiveNode.rpcUrl, "eth_estimateGas", [callArgs, at]));
    if (`0x${traced.returnValue}` !== output && traced.returnValue !== output) fail(`debug_traceCall returnValue ${traced.returnValue}, eth_call ${output}`);
    if (BigInt(traced.gas) !== estimate) fail(`debug_traceCall gas ${traced.gas}, eth_estimateGas ${estimate}`);

    console.log(`[RPC-4] traced ${byTx.size} transactions in 1..${end} (${nativeSigns} native sign txs)`);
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
