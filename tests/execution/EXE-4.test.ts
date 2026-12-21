import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { type Address, type Hex, type PublicClient, type TransactionReceipt, encodeFunctionData, getAddress, keccak256, numberToHex, parseEther, parseEventLogs, parseGwei, stringToHex } from "viem";
import { blocksToNextCheckpoint, rewardWindow } from "../../src/chain/epoch.ts";
import { waitFor } from "../../src/chain/wait.ts";
import { publicClientFor } from "../../src/client/clients.ts";
import { nonceAt, sendRaw, signTx } from "../../src/client/txs.ts";
import { KEEP_NETWORK } from "../../src/config.ts";
import { fungibleTokenAbi, zeroGasAbi } from "../../src/contracts/index.ts";
import { type KeyedAccount, labelAccount } from "../../src/genesis/accounts.ts";
import { InvariantMonitor } from "../../src/invariants/index.ts";
import { type Network, startNetwork, waitForHeight } from "../../src/network/network.ts";
import { feeRecipientOf } from "../../src/oracle/fees.ts";
import { type BlockFees, blockFees, expectedTransferEffects, readAllowance, readCapacity, readMinFee, readTokenBalance, readTokensArray } from "../../src/oracle/vrc25.ts";
import { rpc } from "../../src/rpc.ts";

setDefaultTimeout(15 * 60_000);

/** Gas limit of every checked transaction unless a step says otherwise. */
const G = 200_000n;
const GWEI = parseGwei("1");

let network: Network;
let monitor: InvariantMonitor;
let full: PublicClient;
let archive: PublicClient;
let lastBlock = 0;

const fresh = (label: string): Address => getAddress(keccak256(stringToHex(`exe-4 ${label}`)).slice(0, 42));

beforeAll(async () => {
  network = await startNetwork("vrc25-fees", { stopOnExit: !KEEP_NETWORK });
  monitor = new InvariantMonitor(network).start();
  full = publicClientFor(network.fullNode, network.profile.chainId);
  archive = publicClientFor(network.archiveNode, network.profile.chainId);
});

afterAll(async () => {
  await monitor?.stop();
  if (!network) return;
  console.log(`[EXE-4] node logs:\n${network.nodes.map((n) => `  ${n.name.padEnd(12)} ${n.logPath}`).join("\n")}`);
  if (KEEP_NETWORK) {
    console.log(`[EXE-4] KEEP_NETWORK=1: network left running; stop it with \`bun run down\``);
    return;
  }
  await network.stop();
});

/** One checked transaction: its receipt and block, the oracle's fees for the block, and the block's fee recipient. */
interface Sent {
  receipt: TransactionReceipt;
  block: number;
  fees: BlockFees;
  recipient: Address | undefined;
}

const fullHead = async () => Number(await rpc<Hex>(network.fullNode.rpcUrl, "eth_blockNumber"));

/**
 * Send a legacy EIP-155 transaction to the full node once the head is at least 3 blocks before the next
 * checkpoint, wait for its receipt, then until every node has passed its block. Fails as a setup error when the
 * block pays a checkpoint reward.
 */
async function send(from: KeyedAccount, tx: { to: Address; data?: Hex; value?: bigint; gas?: bigint; gasPrice: bigint }, label: string): Promise<Sent> {
  const { epoch, period } = network.profile.posv;
  await waitFor(async () => (blocksToNextCheckpoint(await fullHead(), epoch) > 3 ? true : undefined), {
    timeoutMs: 10 * period * 3000 + 60_000,
    intervalMs: 200,
    what: `the head to be at least 3 blocks before the next checkpoint (${label})`,
  });
  const nonce = await nonceAt(network.fullNode, from.address, "pending");
  const raw = await signTx(from, { type: "legacy", chainId: network.profile.chainId, nonce, gas: tx.gas ?? G, gasPrice: tx.gasPrice, to: tx.to, value: tx.value ?? 0n, data: tx.data });
  const hash = await sendRaw(network.fullNode, raw);
  const receipt = await full.waitForTransactionReceipt({ hash, timeout: 20 * period * 1000 });
  const block = Number(receipt.blockNumber);
  if (rewardWindow(block, epoch)) throw new Error(`setup: ${label} (${hash}) was mined in checkpoint ${block}, which pays a reward`);
  await waitForHeight(network, block + 1);
  lastBlock = Math.max(lastBlock, block + 1);
  const hashes = await Promise.all(network.nodes.filter((n) => !n.stopped).map(async (n) => (await rpc<{ hash: Hex }>(n.rpcUrl, "eth_getBlockByNumber", [numberToHex(block), false])).hash));
  if (new Set(hashes).size !== 1 || hashes[0] !== receipt.blockHash) throw new Error(`${label}: block ${block} hashes differ across nodes (${hashes.join(", ")}), receipt has ${receipt.blockHash}`);
  const fees = await blockFees(archive, network.genesis, block);
  const recipient = await feeRecipientOf(archive, network.genesis, block);
  console.log(`[EXE-4] ${label}: ${hash} in block ${block}, status ${receipt.status}, gas used ${receipt.gasUsed}, sponsored ${fees.txs.find((t) => t.hash === hash)?.sponsored}`);
  return { receipt, block, fees, recipient };
}

describe("execution", () => {
  test("EXE-4 the registry pays a sponsored call's fee from the token's capacity, and only above gasLimit × vrc25GasPrice", async () => {
    const cfg = network.profile.vrc25!;
    const { viction } = network.genesis.config;
    const registry = getAddress(viction.vrc25RegistryContract!);
    const P = BigInt(String(viction.vrc25GasPrice));
    const [t1, t2, t3] = cfg.fungibleTokens!.map((t) => getAddress(t.address)) as [Address, Address, Address];
    const lowCapacityGas = BigInt(cfg.fungibleTokens![2]!.genesisCapacityGas!);
    const I = network.accounts.testAccounts[cfg.issuerAccount]!;
    const F = network.accounts.testAccounts[cfg.holderAccount]!;
    const Sup = network.accounts.testAccounts[2]!;
    const H0 = labelAccount("exe-4 holder");
    const H3 = labelAccount("exe-4 low-capacity holder");
    const R = fresh("recipient");
    const S = fresh("spender");
    const v = parseEther("1");
    const x = parseEther("5");
    const applyValue = parseEther(cfg.applyValue);
    const minCap = parseEther(cfg.registryMinCap);
    const transfer = encodeFunctionData({ abi: fungibleTokenAbi, functionName: "transfer", args: [R, v] });

    const vic = (a: Address, n: number) => archive.getBalance({ address: a, blockNumber: BigInt(n) });
    const cap = (token: Address, n: number) => readCapacity(archive, registry, token, BigInt(n));
    const tok = (token: Address, a: Address, n: number) => readTokenBalance(archive, token, a, BigInt(n));
    const delta = async (read: (n: number) => Promise<bigint>, b: number) => (await read(b)) - (await read(b - 1));
    const feeOf = (s: Sent) => s.fees.txs.find((t) => t.hash === s.receipt.transactionHash)!;
    /** The fee recipient's balance change over block B equals the oracle's total for B. */
    const recipientGains = async (s: Sent) => {
      if (!s.recipient) throw new Error(`block ${s.block} has no fee recipient`);
      return delta((n) => vic(s.recipient!, n), s.block);
    };
    const tokenSide = async (token: Address, sender: Address, b: number) => ({
      sender: await delta((n) => tok(token, sender, n), b),
      recipient: await delta((n) => tok(token, R, n), b),
      issuer: await delta((n) => tok(token, I.address, n), b),
    });

    // Step 1.
    await waitForHeight(network, 2);

    // Step 2 and criterion 1: F (not T2's issuer) cannot register T2; I registers T1.
    const applyT2 = await send(F, { to: registry, data: encodeFunctionData({ abi: zeroGasAbi, functionName: "apply", args: [t2] }), value: applyValue, gasPrice: GWEI }, "F apply(T2)");
    expect(applyT2.receipt.status).toBe("reverted");
    expect(await cap(t2, applyT2.block)).toBe(0n);
    const applyT1 = await send(I, { to: registry, data: encodeFunctionData({ abi: zeroGasAbi, functionName: "apply", args: [t1] }), value: applyValue, gasPrice: GWEI }, "I apply(T1)");
    expect(applyT1.receipt.status).toBe("success");
    const A = applyT1.block;
    expect(await delta((n) => cap(t1, n), A)).toBe(applyValue);
    expect(await delta((n) => vic(registry, n), A)).toBe(applyValue);
    const tokensBefore = await readTokensArray(archive, registry, BigInt(A - 1));
    const tokensAfter = await readTokensArray(archive, registry, BigInt(A));
    expect(tokensAfter).toEqual([...tokensBefore, t1]);

    const minFee1 = await readMinFee(archive, t1, BigInt(A));
    const minFee3 = await readMinFee(archive, t3, BigInt(A));

    // Step 3 and criteria 3-4: sponsored transfer.
    const s3 = await send(H0, { to: t1, data: transfer, gasPrice: 0n }, "H0 transfer(R, v) on T1");
    expect(s3.receipt.status).toBe("success");
    expect([await vic(H0.address, s3.block - 1), await vic(H0.address, s3.block)]).toEqual([0n, 0n]);
    expect([await nonceAt(network.archiveNode, H0.address, s3.block - 1), await nonceAt(network.archiveNode, H0.address, s3.block)]).toEqual([0, 1]);
    expect(feeOf(s3).sponsored).toBe(true);
    expect(feeOf(s3).price).toBe(P);
    expect(await delta((n) => cap(t1, n), s3.block)).toBe(-s3.receipt.gasUsed * P);
    expect(await delta((n) => vic(registry, n), s3.block)).toBe(-s3.receipt.gasUsed * P);
    expect(await recipientGains(s3)).toBe(s3.fees.total);
    expect(await tokenSide(t1, H0.address, s3.block)).toEqual(expectedTransferEffects(minFee1, v));
    const logs = parseEventLogs({ abi: fungibleTokenAbi, logs: s3.receipt.logs.filter((l) => getAddress(l.address) === t1) }).map((l) => `${l.eventName} ${JSON.stringify(l.args, (_, a) => (typeof a === "bigint" ? a.toString() : a))}`);
    const j = (o: object) => JSON.stringify(o, (_, a) => (typeof a === "bigint" ? a.toString() : a));
    expect(logs).toEqual([
      `Transfer ${j({ from: H0.address, to: R, value: v })}`,
      `Transfer ${j({ from: H0.address, to: I.address, value: minFee1 })}`,
      `Fee ${j({ from: H0.address, to: R, issuer: I.address, value: minFee1 })}`,
    ]);

    // Step 4 and criterion 5: a sponsored call that is not a transfer.
    const s4 = await send(H0, { to: t1, data: encodeFunctionData({ abi: fungibleTokenAbi, functionName: "approve", args: [S, x] }), gasPrice: 0n }, "H0 approve(S, x) on T1");
    expect(s4.receipt.status).toBe("success");
    expect(await readAllowance(archive, t1, H0.address, S, BigInt(s4.block))).toBe(x);
    expect(await delta((n) => tok(t1, H0.address, n), s4.block)).toBe(-minFee1);
    expect(await delta((n) => tok(t1, I.address, n), s4.block)).toBe(minFee1);
    expect(await vic(H0.address, s4.block)).toBe(0n);
    expect(feeOf(s4).sponsored).toBe(true);
    expect(await delta((n) => cap(t1, n), s4.block)).toBe(-s4.receipt.gasUsed * P);
    expect(await delta((n) => vic(registry, n), s4.block)).toBe(-s4.receipt.gasUsed * P);
    expect(await recipientGains(s4)).toBe(s4.fees.total);

    // Step 5 and criterion 6: a funded sender's own price is ignored.
    const s5 = await send(F, { to: t1, data: transfer, gasPrice: GWEI }, "F transfer(R, v) on T1 at 1 gwei");
    expect(s5.receipt.status).toBe("success");
    expect(await delta((n) => vic(F.address, n), s5.block)).toBe(0n);
    expect(await delta((n) => cap(t1, n), s5.block)).toBe(-s5.receipt.gasUsed * P);
    expect(await delta((n) => vic(registry, n), s5.block)).toBe(-s5.receipt.gasUsed * P);
    expect(feeOf(s5).fee).toBe(s5.receipt.gasUsed * P);
    expect(await recipientGains(s5)).toBe(s5.fees.total);
    expect(s5.fees.total).toBe(s5.receipt.gasUsed * P);
    // Recorded current behaviour: before London, RPC reports the transaction's own price.
    expect(s5.receipt.effectiveGasPrice).toBe(GWEI);

    // Step 6 and criterion 7: an unregistered token.
    const s6 = await send(F, { to: t2, data: transfer, gasPrice: GWEI }, "F transfer(R, v) on T2 at 1 gwei");
    expect(s6.receipt.status).toBe("success");
    expect(await delta((n) => vic(F.address, n), s6.block)).toBe(-s6.receipt.gasUsed * GWEI);
    expect(feeOf(s6).sponsored).toBe(false);
    expect(await recipientGains(s6)).toBe(s6.fees.total);
    expect(s6.fees.total).toBe(s6.receipt.gasUsed * GWEI);
    expect(await delta((n) => vic(registry, n), s6.block)).toBe(0n);
    expect(await cap(t2, s6.block)).toBe(0n);
    expect(await tokenSide(t2, F.address, s6.block)).toEqual(expectedTransferEffects(await readMinFee(archive, t2, BigInt(s6.block)), v));

    // Step 7 and criterion 8: the capacity boundary on T3.
    // Nothing touched T3 since genesis: its capacity is still exactly K × P.
    expect(await cap(t3, s6.block)).toBe(lowCapacityGas * P);
    const s7a = await send(H3, { to: t3, data: transfer, gas: lowCapacityGas, gasPrice: 0n }, "7a H3 transfer gas K");
    expect(s7a.receipt.status).toBe("success");
    expect(feeOf(s7a).sponsored).toBe(false);
    expect(feeOf(s7a).fee).toBe(0n);
    expect(await delta((n) => cap(t3, n), s7a.block)).toBe(0n);
    expect(await delta((n) => vic(registry, n), s7a.block)).toBe(0n);
    expect(await vic(H3.address, s7a.block)).toBe(0n);
    expect(await recipientGains(s7a)).toBe(s7a.fees.total);
    expect(await tokenSide(t3, H3.address, s7a.block)).toEqual(expectedTransferEffects(minFee3, v));

    const s7b = await send(H3, { to: t3, data: transfer, gas: lowCapacityGas - 1n, gasPrice: 0n }, "7b H3 transfer gas K - 1");
    expect(s7b.receipt.status).toBe("success");
    expect(feeOf(s7b).sponsored).toBe(true);
    expect(await delta((n) => cap(t3, n), s7b.block)).toBe(-s7b.receipt.gasUsed * P);
    expect(await delta((n) => vic(registry, n), s7b.block)).toBe(-s7b.receipt.gasUsed * P);
    expect(await recipientGains(s7b)).toBe(s7b.fees.total);

    const s7c = await send(Sup, { to: registry, data: encodeFunctionData({ abi: zeroGasAbi, functionName: "charge", args: [t3] }), value: minCap, gasPrice: GWEI }, "7c Sup charge(T3)");
    if (s7c.receipt.status !== "success") throw new Error(`setup: Sup's charge(T3) ${s7c.receipt.transactionHash} reverted`);
    expect(await delta((n) => cap(t3, n), s7c.block)).toBe(minCap);
    expect(await delta((n) => vic(registry, n), s7c.block)).toBe(minCap);

    const s7d = await send(H3, { to: t3, data: transfer, gas: lowCapacityGas, gasPrice: 0n }, "7d H3 transfer gas K after charge");
    expect(s7d.receipt.status).toBe("success");
    expect(feeOf(s7d).sponsored).toBe(true);
    expect(await delta((n) => cap(t3, n), s7d.block)).toBe(-s7d.receipt.gasUsed * P);
    expect(await delta((n) => vic(registry, n), s7d.block)).toBe(-s7d.receipt.gasUsed * P);
    expect(await recipientGains(s7d)).toBe(s7d.fees.total);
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
