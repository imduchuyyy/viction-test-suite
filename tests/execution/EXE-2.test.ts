import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { type Address, type Hex, type PublicClient, type TransactionReceipt, getAddress, keccak256, parseEther, parseGwei, stringToHex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { waitFor } from "../../src/chain/wait.ts";
import { publicClientFor } from "../../src/client/clients.ts";
import { inPool, nonceAt, poolContent, sendRaw, signTx } from "../../src/client/txs.ts";
import { KEEP_NETWORK } from "../../src/config.ts";
import type { KeyedAccount } from "../../src/genesis/accounts.ts";
import { InvariantMonitor } from "../../src/invariants/index.ts";
import { type Network, startNetwork, waitForHeight } from "../../src/network/network.ts";
import { eip2028Active, intrinsicGas } from "../../src/oracle/gas.ts";
import { rpc } from "../../src/rpc.ts";

setDefaultTimeout(5 * 60_000);

/**
 * The validators' txpool minimum for remote transactions: miner.gasprice, 1 gwei by default
 * (eth/ethconfig Defaults.Miner.GasPrice), applied with TxPool.SetGasPrice when mining starts.
 */
const MIN_GAS_PRICE = parseGwei("1");
/** geth's default txpool price bump for a replacement, in percent (core.DefaultTxPoolConfig.PriceBump). */
const PRICE_BUMP = 10n;
/** Blocks to wait before concluding that a transaction is not being mined. */
const NOT_MINED_BLOCKS = 5;

let network: Network;
let monitor: InvariantMonitor;
let full: PublicClient;
/** Highest block a test read; the invariant check waits for the monitor to pass it. */
let lastBlock = 0;
/** Hashes of transactions every node refused; none may ever be mined. */
const refused: Hex[] = [];

const freshAddress = (label: string): Address => getAddress(keccak256(stringToHex(`exe-2 ${label}`)).slice(0, 42));
/** An account with a key but no genesis balance. */
const unfunded: KeyedAccount = (() => {
  const privateKey = keccak256(stringToHex("exe-2 unfunded account"));
  return { address: privateKeyToAccount(privateKey).address, privateKey };
})();

async function mined(hash: Hex): Promise<TransactionReceipt> {
  const receipt = await full.waitForTransactionReceipt({ hash, timeout: 60_000 });
  const n = Number(receipt.blockNumber);
  await waitForHeight(network, n);
  lastBlock = Math.max(lastBlock, n);
  return receipt;
}

async function waitBlocks(count: number): Promise<number> {
  const target = Number(await full.getBlockNumber()) + count;
  await waitForHeight(network, target);
  lastBlock = Math.max(lastBlock, target);
  return target;
}

/** Sign a protected legacy transfer from `from`. */
function transfer(from: KeyedAccount, nonce: number, opts: { to?: Address; value?: bigint; gasPrice?: bigint; gas?: bigint; data?: Hex } = {}): Promise<Hex> {
  return signTx(from, {
    type: "legacy",
    chainId: network.profile.chainId,
    nonce,
    gasPrice: opts.gasPrice ?? MIN_GAS_PRICE,
    gas: opts.gas ?? 21_000n,
    to: opts.to ?? freshAddress("default recipient"),
    value: opts.value ?? 1n,
    data: opts.data,
  });
}

/** Send `raw` to the full node and expect geth's `message`; the transaction must not enter the pool. */
async function expectRefused(raw: Hex, message: string): Promise<void> {
  await expect(sendRaw(network.fullNode, raw)).rejects.toThrow(message);
  refused.push(keccak256(raw));
  expect(await inPool(network.fullNode, keccak256(raw))).toBe(false);
}

const poolEntry = async (address: Address, nonce: number) => {
  const content = await poolContent(network.fullNode);
  return { pending: content.pending[address]?.[String(nonce)], queued: content.queued[address]?.[String(nonce)] };
};

beforeAll(async () => {
  network = await startNetwork("default", { stopOnExit: !KEEP_NETWORK });
  monitor = new InvariantMonitor(network).start();
  full = publicClientFor(network.fullNode, network.profile.chainId);
});

afterAll(async () => {
  await monitor?.stop();
  if (!network) return;
  console.log(`[EXE-2] node logs:\n${network.nodes.map((n) => `  ${n.name.padEnd(12)} ${n.logPath}`).join("\n")}`);
  if (KEEP_NETWORK) {
    console.log(`[EXE-2] KEEP_NETWORK=1: network left running; stop it with \`bun run down\``);
    return;
  }
  await network.stop();
});

describe("execution", () => {
  test("EXE-2 a nonce gap holds a transaction in the queue; replacement needs a 10% price bump; filling the gap mines both in order", async () => {
    await waitForHeight(network, 2);
    const sender = network.accounts.testAccounts[0]!;
    const recipient = freshAddress("gap recipient");
    const n = await nonceAt(network.fullNode, sender.address, "pending");

    // Step 1: nonce n + 1 with nonce n missing is queued, not pending, and is not mined.
    const original = await sendRaw(network.fullNode, await transfer(sender, n + 1, { to: recipient, value: parseEther("1") }));
    let entry = await poolEntry(sender.address, n + 1);
    expect(entry.queued?.hash).toBe(original);
    expect(entry.pending).toBeUndefined();
    const waited = await waitBlocks(NOT_MINED_BLOCKS);
    expect(await nonceAt(network.fullNode, sender.address, waited)).toBe(n);
    expect(await rpc<unknown>(network.fullNode.rpcUrl, "eth_getTransactionReceipt", [original])).toBeNull();

    // Step 2: replacing it needs gasPrice ≥ old × (100 + bump) / 100. One wei less is refused,
    // exactly the threshold is accepted and evicts the original.
    const threshold = (MIN_GAS_PRICE * (100n + PRICE_BUMP)) / 100n;
    await expectRefused(await transfer(sender, n + 1, { to: recipient, value: parseEther("2"), gasPrice: threshold - 1n }), "replacement transaction underpriced");
    const replacement = await sendRaw(network.fullNode, await transfer(sender, n + 1, { to: recipient, value: parseEther("2"), gasPrice: threshold }));
    entry = await poolEntry(sender.address, n + 1);
    expect(entry.queued?.hash).toBe(replacement);
    expect(await inPool(network.fullNode, original)).toBe(false);
    refused.push(original);

    // Step 3: nonce n fills the gap; both are mined, n first.
    const filler = await sendRaw(network.fullNode, await transfer(sender, n, { to: recipient, value: parseEther("1") }));
    const r0 = await mined(filler);
    const r1 = await mined(replacement);
    expect(r0.status).toBe("success");
    expect(r1.status).toBe("success");
    expect(Number(r0.blockNumber) * 10_000 + r0.transactionIndex).toBeLessThan(Number(r1.blockNumber) * 10_000 + r1.transactionIndex);
    for (const node of network.nodes) {
      const client = publicClientFor(node, network.profile.chainId);
      expect(await client.getBalance({ address: recipient, blockNumber: r1.blockNumber })).toBe(parseEther("3"));
      expect(await client.getTransactionCount({ address: sender.address, blockNumber: r1.blockNumber })).toBe(n + 2);
    }
  });

  test("EXE-2 the txpool refuses nonce too low, insufficient funds, intrinsic gas too low, and over the block gas limit", async () => {
    const sender = network.accounts.testAccounts[1]!;
    const n = await nonceAt(network.fullNode, sender.address, "pending");
    const first = await mined(await sendRaw(network.fullNode, await transfer(sender, n)));
    expect(first.status).toBe("success");
    // The pool resets to a new head asynchronously; until it drops `first`, a transaction at nonce n
    // would meet `first` in the pending list and be refused as an underpriced replacement instead.
    await waitFor(async () => ((await inPool(network.fullNode, first.transactionHash)) ? undefined : true), {
      timeoutMs: 30_000,
      what: `the full node's txpool to drop mined transaction ${first.transactionHash}`,
    });

    // A different transaction at the nonce just mined.
    await expectRefused(await transfer(sender, n, { value: 2n }), "nonce too low");

    // An account with no balance cannot pay gas × price + value.
    expect(await full.getBalance({ address: unfunded.address, blockNumber: first.blockNumber })).toBe(0n);
    await expectRefused(await transfer(unfunded, 0), "insufficient funds for gas * price + value");

    // One gas below the intrinsic cost of its data.
    const data = stringToHex("exe-2 intrinsic gas");
    const head = Number(await full.getBlockNumber());
    const intrinsic = intrinsicGas(data, false, eip2028Active(network.genesis, head));
    await expectRefused(await transfer(sender, n + 1, { data, gas: intrinsic - 1n }), "intrinsic gas too low");

    // More gas than any block's gas limit. The miner moves the limit from the genesis value toward its
    // gas ceiling (8M by default, below the profile's), so no block's limit, and so no pool's
    // currentMaxGas, exceeds the genesis value. Reading the head's limit instead would race the pool,
    // which resets to a new head asynchronously while the limit falls every block.
    const genesisGasLimit = BigInt(network.profile.gasLimit);
    expect((await full.getBlock({ blockNumber: first.blockNumber })).gasLimit).toBeLessThanOrEqual(genesisGasLimit);
    await expectRefused(await transfer(sender, n + 1, { gas: genesisGasLimit + 1n }), "exceeds block gas limit");

    // None of them was mined anywhere, and the sender's nonce counts only the mined transfer.
    const waited = await waitBlocks(NOT_MINED_BLOCKS);
    for (const node of network.nodes) {
      expect(await nonceAt(node, sender.address, waited)).toBe(n + 1);
      expect(await nonceAt(node, unfunded.address, waited)).toBe(0);
    }
  });

  test("EXE-2 validators refuse a remote transaction under their minimum gas price, so it is never mined", async () => {
    const low = network.accounts.testAccounts[3]!;
    const control = network.accounts.testAccounts[2]!;
    const lowNonce = await nonceAt(network.fullNode, low.address, "pending");

    // The full node takes it. Only mining nodes raise their pool minimum to miner.gasprice
    // (cmd/geth/main.go startNode); the full and archive nodes keep txpool.pricelimit, 1 wei.
    const cheap = await sendRaw(network.fullNode, await transfer(low, lowNonce, { gasPrice: MIN_GAS_PRICE / 2n }));
    expect((await poolEntry(low.address, lowNonce)).pending?.hash).toBe(cheap);

    // The full node relays it: the archive node, a peer that does not mine, takes it as a remote transaction.
    await waitFor(async () => ((await inPool(network.archiveNode, cheap)) ? true : undefined), {
      timeoutMs: 30_000,
      what: `the archive node to receive ${cheap} from the full node`,
    });
    // A control transaction at the minimum, sent the same way right after, is mined by the validators.
    const ctl = await mined(await sendRaw(network.fullNode, await transfer(control, await nonceAt(network.fullNode, control.address, "pending"))));
    expect(ctl.status).toBe("success");
    const waited = Number(ctl.blockNumber) + NOT_MINED_BLOCKS;
    await waitForHeight(network, waited);
    lastBlock = Math.max(lastBlock, waited);

    for (const node of network.nodes) {
      expect(await rpc<unknown>(node.rpcUrl, "eth_getTransactionReceipt", [cheap])).toBeNull();
      expect(await nonceAt(node, low.address, waited)).toBe(lowNonce);
    }
    for (const validator of network.validators) expect(await inPool(validator, cheap)).toBe(false);
    // Still waiting in the full node's pool.
    expect((await poolEntry(low.address, lowNonce)).pending?.hash).toBe(cheap);
  });

  test("EXE-2 no refused or replaced transaction is in any block", async () => {
    // The replaced original, the underpriced replacement, and the four refusals of the second test.
    expect(refused.length).toBe(6);
    for (const node of network.nodes) {
      for (const hash of refused) expect(await rpc<unknown>(node.rpcUrl, "eth_getTransactionByHash", [hash])).toBeNull();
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
