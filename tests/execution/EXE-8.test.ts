import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { type Hex, type PublicClient, getAddress, numberToHex, parseEther } from "viem";
import { waitFor } from "../../src/chain/wait.ts";
import { publicClientFor, walletClientFor } from "../../src/client/clients.ts";
import { KEEP_NETWORK } from "../../src/config.ts";
import { vrc25FixtureAbi, zeroGasAbi } from "../../src/contracts/index.ts";
import { InvariantMonitor } from "../../src/invariants/index.ts";
import { type Network, startNetwork, waitForHeight } from "../../src/network/network.ts";
import { expectedTokenFee, readVrc25State } from "../../src/oracle/vrc25.ts";
import { rpc } from "../../src/rpc.ts";

setDefaultTimeout(5 * 60_000);

/** Gas limit of the failing call; it is set explicitly because gas estimation fails on a revert. */
const FAILING_CALL_GAS = 100_000n;

let network: Network;
let monitor: InvariantMonitor;
let full: PublicClient;
let archive: PublicClient;
let failedBlock = 0;

/** The last `invalid merkle root` lines each node logged while importing a block. */
async function badRootLines(): Promise<string> {
  const out: string[] = [];
  for (const node of network.nodes) {
    const text = await Bun.file(node.logPath)
      .text()
      .catch(() => "");
    const lines = text.split("\n").filter((l) => l.includes("invalid merkle root"));
    if (lines.length > 0) out.push(`${node.name} (${lines.length} lines, last 2):\n  ${lines.slice(-2).join("\n  ")}`);
  }
  return out.length > 0 ? out.join("\n") : "no node logged an invalid merkle root";
}

beforeAll(async () => {
  network = await startNetwork("vrc25", { stopOnExit: !KEEP_NETWORK });
  monitor = new InvariantMonitor(network).start();
  full = publicClientFor(network.fullNode, network.profile.chainId);
  archive = publicClientFor(network.archiveNode, network.profile.chainId);
});

afterAll(async () => {
  await monitor?.stop();
  if (!network) return;
  console.log(`[EXE-8] node logs:\n${network.nodes.map((n) => `  ${n.name.padEnd(12)} ${n.logPath}`).join("\n")}`);
  if (KEEP_NETWORK) {
    console.log(`[EXE-8] KEEP_NETWORK=1: network left running; stop it with \`bun run down\``);
    return;
  }
  await network.stop();
});

describe("execution", () => {
  test("EXE-8 a failed sponsored VRC25 transaction is mined and charged the token fee on every node", async () => {
    const cfg = network.profile.vrc25!;
    const registry = getAddress(network.genesis.config.viction.vrc25RegistryContract!);
    const token = getAddress(cfg.token);
    const issuer = network.accounts.testAccounts[cfg.issuerAccount]!;
    const holder = network.accounts.testAccounts[cfg.holderAccount]!;
    const { period } = network.profile.posv;

    // Step 1: the chain is moving.
    await waitForHeight(network, 2);

    // Step 2: the issuer registers the token with the registry, funding its capacity.
    const issuerWallet = walletClientFor(network.fullNode, network.profile.chainId, issuer);
    const applyHash = await issuerWallet.writeContract({
      account: issuerWallet.account!,
      chain: issuerWallet.chain,
      address: registry,
      abi: zeroGasAbi,
      functionName: "apply",
      args: [token],
      value: parseEther(cfg.applyValue),
    });
    const applied = await full.waitForTransactionReceipt({ hash: applyHash, timeout: 60_000 });
    expect(applied.status).toBe("success");
    const capacity = await full.readContract({ address: registry, abi: zeroGasAbi, functionName: "getTokenCapacity", args: [token], blockNumber: applied.blockNumber });
    expect(capacity).toBeGreaterThan(0n);
    console.log(`[EXE-8] token ${token} registered in block ${applied.blockNumber}, capacity ${capacity}`);

    // Step 3: the holder calls the token; the fixture reverts every call but issuer().
    const holderWallet = walletClientFor(network.fullNode, network.profile.chainId, holder);
    const failHash = await holderWallet.writeContract({
      account: holderWallet.account!,
      chain: holderWallet.chain,
      address: token,
      abi: vrc25FixtureAbi,
      functionName: "transfer",
      args: [issuer.address, 1n],
      gas: FAILING_CALL_GAS,
    });

    // Step 4: mined on the full node, then every node past its block. With the bug, every node but
    // the creator rejects each block that carries it, so it never reaches the full node.
    const receiptWaitMs = 30 * period * 1000;
    let failed;
    try {
      failed = await full.waitForTransactionReceipt({ hash: failHash, timeout: receiptWaitMs });
    } catch (err) {
      throw new Error(`failing VRC25 call ${failHash} not mined on the full node within ${receiptWaitMs}ms (${(err as Error).message})\nbad-root rejections in node logs:\n${await badRootLines()}`);
    }
    failedBlock = Number(failed.blockNumber);
    console.log(`[EXE-8] failing call ${failHash} mined in block ${failedBlock}, status ${failed.status}, gas used ${failed.gasUsed}`);
    await waitForHeight(network, failedBlock + 1);

    // Criterion 1: same block everywhere, and the call failed.
    const hashes = await Promise.all(
      network.nodes.map(async (node) => (await rpc<{ hash: Hex }>(node.rpcUrl, "eth_getBlockByNumber", [numberToHex(failedBlock), false])).hash),
    );
    expect(new Set(hashes).size).toBe(1);
    expect(hashes[0]).toBe(failed.blockHash);
    expect(failed.status).toBe("reverted");

    // Step 5: state before and after, from raw storage on the archive node.
    const b = BigInt(failedBlock);
    const before = await readVrc25State(archive, registry, token, holder.address, b - 1n);
    const after = await readVrc25State(archive, registry, token, holder.address, b);
    const holderVic = (n: bigint) => archive.getBalance({ address: holder.address, blockNumber: n });
    const fee = expectedTokenFee(before);
    console.log(`[EXE-8] before ${JSON.stringify(before, (_, v) => (typeof v === "bigint" ? v.toString() : v))}; expected token fee ${fee}`);

    // Criterion 2: the sponsored path ran: the holder paid no VIC and the token's capacity dropped.
    expect(await holderVic(b)).toBe(await holderVic(b - 1n));
    expect(after.capacity).toBeLessThan(before.capacity);

    // Criterion 3: the token fee moved from the holder to the issuer.
    expect(fee).toBeGreaterThan(0n);
    expect(after.holderBalance).toBe(before.holderBalance - fee);
    expect(after.issuerBalance).toBe(before.issuerBalance + fee);
  });

  test("invariants held throughout", async () => {
    expect(failedBlock).toBeGreaterThan(0);
    await waitFor(async () => (monitor.checkedUpTo >= failedBlock ? true : undefined), {
      timeoutMs: 60_000,
      what: `the invariant monitor to check block ${failedBlock} (checked up to ${monitor.checkedUpTo})`,
    });
    monitor.assertClean();
  });
});
