import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { type Address, type Hex, type PublicClient, type TransactionReceipt, encodeFunctionData, getAddress, numberToHex, parseEther } from "viem";
import { nextGapBlock } from "../../src/chain/epoch.ts";
import { recoverCreator } from "../../src/chain/header.ts";
import { waitFor } from "../../src/chain/wait.ts";
import { getPosvHeader } from "../../src/client/blocks.ts";
import { publicClientFor, walletClientFor } from "../../src/client/clients.ts";
import { KEEP_NETWORK } from "../../src/config.ts";
import { validatorAbi } from "../../src/contracts/index.ts";
import type { KeyedAccount } from "../../src/genesis/accounts.ts";
import { InvariantMonitor } from "../../src/invariants/index.ts";
import { type Network, startNetwork, waitForHeight } from "../../src/network/network.ts";
import { feesCreditedTo } from "../../src/oracle/fees.ts";
import { checkpointContent, expectedCheckpoint } from "../../src/oracle/penalties.ts";
import { rpc } from "../../src/rpc.ts";

setDefaultTimeout(10 * 60_000);

let network: Network;
let monitor: InvariantMonitor;
let full: PublicClient;
let archive: PublicClient;
let validatorContract: Address;
let endBlock = 0;

beforeAll(async () => {
  network = await startNetwork("default", { stopOnExit: !KEEP_NETWORK });
  monitor = new InvariantMonitor(network).start();
  full = publicClientFor(network.fullNode, network.profile.chainId);
  archive = publicClientFor(network.archiveNode, network.profile.chainId);
  validatorContract = getAddress(network.genesis.config.viction.validatorContract);
});

afterAll(async () => {
  await monitor?.stop();
  if (!network) return;
  console.log(`[CON-3] node logs:\n${network.nodes.map((n) => `  ${n.name.padEnd(12)} ${n.logPath}`).join("\n")}`);
  if (KEEP_NETWORK) {
    console.log(`[CON-3] KEEP_NETWORK=1: network left running; stop it with \`bun run down\``);
    return;
  }
  await network.stop();
});

type Write = "vote" | "unvote" | "resign" | "withdraw";

async function send(from: KeyedAccount, functionName: Write, args: readonly unknown[], value?: bigint): Promise<TransactionReceipt> {
  const wallet = walletClientFor(network.fullNode, network.profile.chainId, from);
  const hash = await wallet.writeContract({
    account: wallet.account!,
    chain: wallet.chain,
    address: validatorContract,
    abi: validatorAbi,
    functionName,
    args,
    value,
  } as never);
  const receipt = await full.waitForTransactionReceipt({ hash, timeout: 60_000 });
  expect(`${functionName} ${receipt.status}`).toBe(`${functionName} success`);
  // Reads go to the archive node, which may import the block a moment after the full node.
  await waitForHeight(network, Number(receipt.blockNumber));
  return receipt;
}

function read<T>(functionName: string, args: readonly unknown[], opts: { account?: Address; blockNumber?: bigint } = {}): Promise<T> {
  return archive.readContract({ address: validatorContract, abi: validatorAbi, functionName, args, ...opts } as never) as Promise<T>;
}

/** Whether `withdraw(w, index)` from `from` succeeds when simulated at block `at`. */
async function withdrawSucceedsAt(from: Address, w: number, index: number, at: number): Promise<boolean> {
  const data = encodeFunctionData({ abi: validatorAbi, functionName: "withdraw", args: [BigInt(w), BigInt(index)] });
  try {
    await archive.call({ account: from, to: validatorContract, data, blockNumber: BigInt(at) });
    return true;
  } catch {
    return false;
  }
}

interface Withdrawal {
  who: string;
  from: KeyedAccount;
  w: number;
  cap: bigint;
}

describe("consensus", () => {
  test("CON-3 unvoted and resigned caps stay locked until the withdraw delay, and a resigned validator leaves at the next checkpoint", async () => {
    const { epoch, gap } = network.profile.posv;
    const vc = network.profile.validatorContract;
    const voter = network.accounts.testAccounts[0]!;
    const owner = network.accounts.owner;
    const v0 = network.accounts.validators[0]!.address;
    const r = network.accounts.validators[2]!.address;
    const voteCap = 2n * parseEther(vc.minVoterCap);
    const candidateCap = parseEther(vc.candidateCap);

    // Step 1 and criterion 1 (vote).
    const vote = await send(voter, "vote", [v0], voteCap);
    expect(await read<bigint>("getVoterCap", [v0, voter.address], { blockNumber: vote.blockNumber })).toBe(voteCap);
    expect(await read<bigint>("getCandidateCap", [v0], { blockNumber: vote.blockNumber })).toBe(candidateCap + voteCap);

    // Step 2.
    const [unvote, resign] = await Promise.all([send(voter, "unvote", [v0, voteCap]), send(owner, "resign", [r])]);
    const u = Number(unvote.blockNumber);
    const s = Number(resign.blockNumber);
    const g = nextGapBlock(s, epoch, gap);
    const c = g + gap;
    console.log(`[CON-3] vote in ${vote.blockNumber}, unvote in ${u}, resign in ${s}; gap block ${g}, checkpoint ${c}`);

    // Criteria 1 (unvote) and 2.
    expect(await read<bigint>("getVoterCap", [v0, voter.address], { blockNumber: unvote.blockNumber })).toBe(0n);
    expect(await read<bigint>("getCandidateCap", [v0], { blockNumber: unvote.blockNumber })).toBe(candidateCap);
    expect(await read<boolean>("isCandidate", [r], { blockNumber: resign.blockNumber })).toBe(false);
    const withdrawals: Withdrawal[] = [
      { who: "voter", from: voter, w: u + vc.voterWithdrawDelay, cap: voteCap },
      { who: "owner", from: owner, w: s + vc.candidateWithdrawDelay, cap: candidateCap },
    ];

    for (const wd of withdrawals) {
      // Step 4 and criteria 2-3.
      await waitForHeight(network, wd.w + 1);
      const listedAt = BigInt(wd.w - 1);
      const blocks = (await read<bigint[]>("getWithdrawBlockNumbers", [], { account: wd.from.address, blockNumber: listedAt })).map(Number);
      expect(blocks).toContain(wd.w);
      const index = blocks.indexOf(wd.w);
      expect(await read<bigint>("getWithdrawCap", [BigInt(wd.w)], { account: wd.from.address, blockNumber: listedAt })).toBe(wd.cap);
      expect(`${wd.who} at ${wd.w - 1}: ${await withdrawSucceedsAt(wd.from.address, wd.w, index, wd.w - 1)}`).toBe(`${wd.who} at ${wd.w - 1}: false`);
      expect(`${wd.who} at ${wd.w}: ${await withdrawSucceedsAt(wd.from.address, wd.w, index, wd.w)}`).toBe(`${wd.who} at ${wd.w}: true`);

      // Step 5 and criterion 4.
      const receipt = await send(wd.from, "withdraw", [BigInt(wd.w), BigInt(index)]);
      const after = await archive.getBalance({ address: wd.from.address, blockNumber: receipt.blockNumber });
      const before = await archive.getBalance({ address: wd.from.address, blockNumber: receipt.blockNumber - 1n });
      // Fees go to the owner of the block's creator, which the owner of every genesis validator is.
      const credited = await feesCreditedTo(archive, network.genesis, Number(receipt.blockNumber), wd.from.address);
      expect(after - before).toBe(wd.cap - receipt.gasUsed * receipt.effectiveGasPrice + credited);
      expect(await read<bigint>("getWithdrawCap", [BigInt(wd.w)], { account: wd.from.address, blockNumber: receipt.blockNumber })).toBe(0n);
      console.log(`[CON-3] ${wd.who} withdrew ${wd.cap} at withdraw block ${wd.w} in block ${receipt.blockNumber}`);
    }

    // Step 6 and criteria 5-6.
    endBlock = c + 3 * network.validators.length;
    await waitForHeight(network, endBlock);
    const hashes = await Promise.all(network.nodes.map(async (n) => (await rpc<{ hash: Hex }>(n.rpcUrl, "eth_getBlockByNumber", [numberToHex(c), false])).hash));
    expect(new Set(hashes).size).toBe(1);
    const have = checkpointContent(await getPosvHeader(full, c));
    const want = await expectedCheckpoint(archive, network.genesis, c);
    expect(have).toEqual({ penalties: want.penalties, validators: want.validators });
    expect(have.penalties).toEqual([]);
    expect(have.validators).not.toContain(r);

    const byR: number[] = [];
    for (let k = s + 1; k <= endBlock; k++) if ((await recoverCreator(await getPosvHeader(full, k))) === r) byR.push(k);
    console.log(`[CON-3] blocks by ${r} after the resign: ${byR.join(", ")}`);
    expect(byR.filter((k) => k <= c).length).toBeGreaterThan(0);
    expect(byR.filter((k) => k > c)).toEqual([]);
  });

  test("invariants held throughout", async () => {
    expect(endBlock).toBeGreaterThan(0);
    await waitFor(async () => (monitor.checkedUpTo >= endBlock ? true : undefined), {
      timeoutMs: 60_000,
      what: `the invariant monitor to check block ${endBlock} (checked up to ${monitor.checkedUpTo})`,
    });
    monitor.assertClean();
  });
});
