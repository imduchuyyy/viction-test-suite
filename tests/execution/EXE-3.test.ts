import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  type Address,
  type Hex,
  type PublicClient,
  type TransactionReceipt,
  concatHex,
  getAddress,
  getContractAddress,
  hexToBigInt,
  keccak256,
  pad,
  parseEther,
  parseGwei,
  parseTransaction,
  stringToHex,
} from "viem";
import { rewardWindow } from "../../src/chain/epoch.ts";
import { waitFor } from "../../src/chain/wait.ts";
import { publicClientFor } from "../../src/client/clients.ts";
import { nonceAt, sendRaw, signTx } from "../../src/client/txs.ts";
import { KEEP_NETWORK } from "../../src/config.ts";
import type { KeyedAccount } from "../../src/genesis/accounts.ts";
import { InvariantMonitor } from "../../src/invariants/index.ts";
import { type Network, startNetwork, waitForHeight } from "../../src/network/network.ts";
import { logsBloom, orBlooms } from "../../src/oracle/bloom.ts";
import { feeRecipientOf, feesCreditedTo } from "../../src/oracle/fees.ts";
import { codeDepositGas, eip2028Active, intrinsicGas } from "../../src/oracle/gas.ts";
import { rpc } from "../../src/rpc.ts";

setDefaultTimeout(5 * 60_000);

/** At or above the validators' txpool minimum: miner.gasprice, 1 gwei by default (eth/ethconfig). */
const GAS_PRICE = parseGwei("1");
/** Gas limit for calls whose gas is checked against an exact expected value. */
const CALL_GAS = 100_000n;

/** Runtime: store calldata word 0 at slot 0, emit it as LOG1 topic and data, return it (as SMK-5). */
const LOG_RUNTIME: Hex = "0x600035806000558060005260206000a160206000f3";
/** Runtime: SSTORE 1 at slot 0, then REVERT with no data. */
const REVERT_RUNTIME: Hex = "0x600160005560006000fd";

/**
 * Init code that copies a runtime of at most 32 bytes, placed right after this 12-byte prefix, to
 * memory and returns it: PUSH1 len, PUSH1 12, PUSH1 0, CODECOPY, PUSH1 len, PUSH1 0, RETURN.
 */
function initCodeFor(runtime: Hex): Hex {
  const len = (runtime.length - 2) / 2;
  if (len > 32) throw new Error("initCodeFor only handles runtimes of up to 32 bytes");
  const l = len.toString(16).padStart(2, "0");
  return concatHex([`0x60${l}600c60003960${l}6000f3`, runtime]);
}

/**
 * Execution gas of initCodeFor's prefix (Istanbul schedule): 5 × PUSH1 (3) = 15, CODECOPY 3 + 3 per
 * word (1 word) + memory expansion to 1 word (3) = 9, RETURN 0 (memory already expanded). Total 24.
 */
const INIT_CODE_EXEC_GAS = 24n;

/**
 * Execution gas of REVERT_RUNTIME up to its REVERT (Istanbul, EIP-2200): PUSH1 + PUSH1 (6), SSTORE
 * of a zero slot to non-zero (20000), PUSH1 + PUSH1 (6), REVERT (0, no memory). REVERT returns the
 * gas left, so this is all the call execution costs. Total 20012.
 */
const REVERT_EXEC_GAS = 20_012n;

let network: Network;
let monitor: InvariantMonitor;
let full: PublicClient;
/** Highest block a test read; the invariant check waits for the monitor to pass it. */
let lastBlock = 0;

/** A fresh address no genesis account or earlier test uses. */
const freshAddress = (label: string): Address => getAddress(keccak256(stringToHex(`exe-3 ${label}`)).slice(0, 42));

const clients = () => network.nodes.map((node) => ({ node, client: publicClientFor(node, network.profile.chainId) }));

async function mined(hash: Hex): Promise<TransactionReceipt> {
  const receipt = await full.waitForTransactionReceipt({ hash, timeout: 60_000 });
  const n = Number(receipt.blockNumber);
  await waitForHeight(network, n);
  lastBlock = Math.max(lastBlock, n);
  return receipt;
}

/** Sign a protected (EIP-155) legacy transaction at `from`'s pending nonce and send it to the full node. */
async function send(from: KeyedAccount, tx: { to?: Address; value?: bigint; data?: Hex; gas: bigint; nonce?: number }): Promise<Hex> {
  const nonce = tx.nonce ?? (await nonceAt(network.fullNode, from.address, "pending"));
  const raw = await signTx(from, { type: "legacy", chainId: network.profile.chainId, nonce, gasPrice: GAS_PRICE, gas: tx.gas, to: tx.to, value: tx.value, data: tx.data });
  return sendRaw(network.fullNode, raw);
}

/** Balance change of `address` in block `n`, on `client`. */
async function balanceDelta(client: PublicClient, address: Address, n: bigint): Promise<bigint> {
  return (await client.getBalance({ address, blockNumber: n })) - (await client.getBalance({ address, blockNumber: n - 1n }));
}

/** Balance deltas here only model fees and values, so block `n` must not pay a checkpoint reward. */
function assertNoReward(n: bigint): void {
  if (rewardWindow(Number(n), network.profile.posv.epoch)) throw new Error(`setup: block ${n} pays a checkpoint reward; its balance deltas would include it`);
}

beforeAll(async () => {
  network = await startNetwork("default", { stopOnExit: !KEEP_NETWORK });
  monitor = new InvariantMonitor(network).start();
  full = publicClientFor(network.fullNode, network.profile.chainId);
});

afterAll(async () => {
  await monitor?.stop();
  if (!network) return;
  console.log(`[EXE-3] node logs:\n${network.nodes.map((n) => `  ${n.name.padEnd(12)} ${n.logPath}`).join("\n")}`);
  if (KEEP_NETWORK) {
    console.log(`[EXE-3] KEEP_NETWORK=1: network left running; stop it with \`bun run down\``);
    return;
  }
  await network.stop();
});

describe("execution", () => {
  test("EXE-3 an EIP-155 transfer moves the value and charges gasUsed × gasPrice to the fee recipient", async () => {
    await waitForHeight(network, 2);
    const sender = network.accounts.testAccounts[0]!;
    const recipient = freshAddress("transfer recipient");
    const value = parseEther("1");

    const hash = await send(sender, { to: recipient, value, gas: 21_000n });
    const receipt = await mined(hash);
    const n = receipt.blockNumber;
    assertNoReward(n);
    expect(receipt.status).toBe("success");
    expect(receipt.gasUsed).toBe(intrinsicGas("0x", false, eip2028Active(network.genesis, Number(n))));

    // EIP-155: v = chainId × 2 + 35 or 36.
    const chainId = BigInt(network.profile.chainId);
    const tx = await rpc<{ v: Hex }>(network.fullNode.rpcUrl, "eth_getTransactionByHash", [hash]);
    expect([chainId * 2n + 35n, chainId * 2n + 36n]).toContain(hexToBigInt(tx.v));

    const fee = receipt.gasUsed * GAS_PRICE;
    const feeRecipient = await feeRecipientOf(full, network.genesis, Number(n));
    // The default profile's validators all have an owner, so the fees go somewhere checkable.
    if (!feeRecipient) throw new Error(`setup: block ${n} has no fee recipient (its creator has no owner)`);
    for (const { client } of clients()) {
      expect(await balanceDelta(client, recipient, n)).toBe(value);
      expect(await balanceDelta(client, sender.address, n)).toBe(-(value + fee));
      expect(await balanceDelta(client, feeRecipient, n)).toBe(await feesCreditedTo(client, network.genesis, Number(n), feeRecipient));
    }
    expect(fee).toBeGreaterThan(0n);
  });

  test("EXE-3 calldata costs 4 gas per zero byte and, until Prometheus, 68 per non-zero byte (EIP-2028 deferred on Viction)", async () => {
    const sender = network.accounts.testAccounts[0]!;
    // 32 zero bytes, then 32 non-zero bytes.
    const data = concatHex([pad("0x", { size: 32 }), keccak256(stringToHex("exe-3 calldata"))]);
    const head = Number(await full.getBlockNumber());
    // The default profile activates Istanbul at 0 but leaves Prometheus unset, so EIP-2028 is off.
    if (eip2028Active(network.genesis, head)) throw new Error("setup: EIP-2028 is active; this test expects the default profile without Prometheus");
    const expected = intrinsicGas(data, false, false);
    expect(expected).toBe(21_000n + 32n * 4n + 32n * 68n);

    // Exactly the intrinsic gas: a transfer to an account without code executes nothing more.
    const receipt = await mined(await send(sender, { to: freshAddress("calldata recipient"), value: 1n, data, gas: expected }));
    expect(receipt.status).toBe("success");
    expect(receipt.gasUsed).toBe(expected);
  });

  test("EXE-3 contract creation charges intrinsic + init code + 200 gas per stored byte", async () => {
    const sender = network.accounts.testAccounts[0]!;
    for (const runtime of [LOG_RUNTIME, REVERT_RUNTIME]) {
      const init = initCodeFor(runtime);
      const nonce = await nonceAt(network.fullNode, sender.address, "pending");
      const receipt = await mined(await send(sender, { data: init, gas: 200_000n, nonce }));
      expect(receipt.status).toBe("success");
      const contract = getContractAddress({ from: sender.address, nonce: BigInt(nonce) });
      expect(getAddress(receipt.contractAddress!)).toBe(contract);
      const eip2028 = eip2028Active(network.genesis, Number(receipt.blockNumber));
      expect(receipt.gasUsed).toBe(intrinsicGas(init, true, eip2028) + INIT_CODE_EXEC_GAS + codeDepositGas((runtime.length - 2) / 2));
      for (const { client } of clients()) {
        expect(await client.getCode({ address: contract, blockNumber: receipt.blockNumber })).toBe(runtime);
        expect(await client.getTransactionCount({ address: sender.address, blockNumber: receipt.blockNumber })).toBe(nonce + 1);
      }
    }
  });

  test("EXE-3 a reverted call charges gas, keeps the value with the sender, and rolls back storage", async () => {
    const sender = network.accounts.testAccounts[0]!;
    const deployNonce = await nonceAt(network.fullNode, sender.address, "pending");
    const deploy = await mined(await send(sender, { data: initCodeFor(REVERT_RUNTIME), gas: 200_000n, nonce: deployNonce }));
    expect(deploy.status).toBe("success");
    const contract = getContractAddress({ from: sender.address, nonce: BigInt(deployNonce) });

    const value = parseEther("1");
    const callNonce = deployNonce + 1;
    const receipt = await mined(await send(sender, { to: contract, value, gas: CALL_GAS, nonce: callNonce }));
    const n = receipt.blockNumber;
    assertNoReward(n);
    expect(receipt.status).toBe("reverted");
    expect(receipt.gasUsed).toBe(intrinsicGas("0x", false, eip2028Active(network.genesis, Number(n))) + REVERT_EXEC_GAS);
    expect(receipt.logs).toEqual([]);

    for (const { client } of clients()) {
      expect(await balanceDelta(client, sender.address, n)).toBe(-(receipt.gasUsed * GAS_PRICE));
      expect(await client.getBalance({ address: contract, blockNumber: n })).toBe(0n);
      expect(hexToBigInt((await client.getStorageAt({ address: contract, slot: "0x0", blockNumber: n }))!)).toBe(0n);
      expect(await client.getTransactionCount({ address: sender.address, blockNumber: n })).toBe(callNonce + 1);
    }
  });

  test("EXE-3 receipt and block blooms match the logs, and eth_getLogs filters by address and topic", async () => {
    const a = network.accounts.testAccounts[0]!;
    const b = network.accounts.testAccounts[1]!;
    const deployNonce = await nonceAt(network.fullNode, a.address, "pending");
    const deploy = await mined(await send(a, { data: initCodeFor(LOG_RUNTIME), gas: 200_000n, nonce: deployNonce }));
    const contract = getContractAddress({ from: a.address, nonce: BigInt(deployNonce) });

    const w1 = pad(stringToHex("exe-3 word one"), { size: 32 });
    const w2 = pad(stringToHex("exe-3 word two"), { size: 32 });
    // Sent back to back so some may share a block.
    const a1 = await send(a, { to: contract, data: w1, gas: CALL_GAS, nonce: deployNonce + 1 });
    const a2 = await send(a, { to: contract, data: w2, gas: CALL_GAS, nonce: deployNonce + 2 });
    const b1 = await send(b, { to: contract, data: w1, gas: CALL_GAS });
    const receipts = [await mined(a1), await mined(a2), await mined(b1)];
    for (const r of receipts) expect(r.status).toBe("success");
    const order = (r: TransactionReceipt) => Number(r.blockNumber) * 10_000 + r.transactionIndex;
    const inChainOrder = [...receipts].sort((x, y) => order(x) - order(y)).map((r) => r.transactionHash);

    const blocks = [...new Set(receipts.map((r) => r.blockNumber))];
    type RawLog = { address: Hex; topics: Hex[]; transactionHash: Hex };
    for (const { node, client } of clients()) {
      // Every receipt's bloom covers its own logs; a block's bloom is the OR of its receipts' blooms.
      for (const n of blocks) {
        const block = await client.getBlock({ blockNumber: n, includeTransactions: false });
        const blockReceipts = await Promise.all(block.transactions.map((hash) => client.getTransactionReceipt({ hash })));
        for (const r of blockReceipts) expect(r.logsBloom).toBe(logsBloom(r.logs));
        expect(block.logsBloom).toBe(orBlooms(blockReceipts.map((r) => r.logsBloom)));
        expect(block.logsBloom).toBe(logsBloom(blockReceipts.flatMap((r) => r.logs)));
      }
      const getLogs = (filter: Record<string, unknown>) =>
        rpc<RawLog[]>(node.rpcUrl, "eth_getLogs", [{ fromBlock: `0x${deploy.blockNumber.toString(16)}`, toBlock: `0x${blocks.reduce((m, x) => (x > m ? x : m)).toString(16)}`, ...filter }]);
      expect((await getLogs({ address: contract })).map((l) => l.transactionHash)).toEqual(inChainOrder);
      expect((await getLogs({ topics: [w1] })).map((l) => l.transactionHash)).toEqual(inChainOrder.filter((h) => h !== a2));
      expect((await getLogs({ address: contract, topics: [w2] })).map((l) => l.transactionHash)).toEqual([a2]);
      expect((await getLogs({ address: freshAddress("no logs here") })).length).toBe(0);
    }
  });

  test("EXE-3 a pre-EIP-155 transaction is refused over RPC by default and mined when the node allows it", async () => {
    const sender = network.accounts.testAccounts[3]!;
    const recipient = freshAddress("unprotected recipient");
    const value = parseEther("1");
    const nonce = await nonceAt(network.fullNode, sender.address, "pending");
    // No chainId: signed without replay protection.
    const raw = await signTx(sender, { type: "legacy", nonce, gasPrice: GAS_PRICE, gas: 21_000n, to: recipient, value });
    const parsed = parseTransaction(raw);
    expect(parsed.chainId).toBeUndefined();
    expect([27n, 28n]).toContain(parsed.v!);

    // The full node runs with geth's default; the archive node with --rpc.allow-unprotected-txs.
    await expect(sendRaw(network.fullNode, raw)).rejects.toThrow("only replay-protected (EIP-155) transactions allowed over RPC");
    const hash = await sendRaw(network.archiveNode, raw);
    expect(hash).toBe(keccak256(raw));
    const receipt = await mined(hash);
    expect(receipt.status).toBe("success");
    const tx = await rpc<{ v: Hex }>(network.fullNode.rpcUrl, "eth_getTransactionByHash", [hash]);
    expect([27n, 28n]).toContain(hexToBigInt(tx.v));
    for (const { client } of clients()) {
      expect(await client.getBalance({ address: recipient, blockNumber: receipt.blockNumber })).toBe(value);
    }
  });

  test("EXE-3 an EIP-2930 transaction is rejected while Berlin is not active", async () => {
    expect(network.genesis.config.berlinBlock).toBeUndefined();
    const sender = network.accounts.testAccounts[4]!;
    const nonce = await nonceAt(network.fullNode, sender.address, "pending");
    const raw = await signTx(sender, { type: "eip2930", chainId: network.profile.chainId, nonce, gasPrice: GAS_PRICE, gas: 21_000n, to: freshAddress("typed recipient"), value: 1n, accessList: [] });
    // geth 1.10's TxPool.addTxs recovers the sender with the pool's signer before validateTx's type
    // check; before Berlin that is the EIP-155 signer, which cannot read a typed transaction.
    for (const node of [network.fullNode, network.archiveNode]) {
      await expect(sendRaw(node, raw)).rejects.toThrow("invalid sender");
    }
    // Control: the same account's legacy transaction at that nonce is accepted and mined, so the
    // refusal is about the type, not the key or the nonce.
    const control = await mined(await send(sender, { to: freshAddress("typed recipient"), value: 1n, gas: 21_000n, nonce }));
    expect(control.status).toBe("success");
    for (const { node } of clients()) {
      expect(await rpc<unknown>(node.rpcUrl, "eth_getTransactionByHash", [keccak256(raw)])).toBeNull();
      expect(await nonceAt(node, sender.address, Number(control.blockNumber))).toBe(nonce + 1);
    }
  });

  test("invariants held throughout", async () => {
    await waitFor(async () => (monitor.checkedUpTo >= lastBlock ? true : undefined), {
      timeoutMs: 60_000,
      what: `the invariant monitor to check block ${lastBlock} (checked up to ${monitor.checkedUpTo})`,
    });
    monitor.assertClean();
  });
});
