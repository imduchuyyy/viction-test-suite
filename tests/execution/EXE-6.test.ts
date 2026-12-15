import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { type Address, type PublicClient, type TransactionReceipt, getAddress, isAddressEqual, parseEther, zeroAddress } from "viem";
import { waitFor } from "../../src/chain/wait.ts";
import { publicClientFor, walletClientFor } from "../../src/client/clients.ts";
import * as posv from "../../src/client/posv.ts";
import { KEEP_NETWORK } from "../../src/config.ts";
import { validatorAbi } from "../../src/contracts/index.ts";
import type { KeyedAccount } from "../../src/genesis/accounts.ts";
import { InvariantMonitor } from "../../src/invariants/index.ts";
import { type Network, startNetwork, waitForHeight } from "../../src/network/network.ts";
import { expectedReward } from "../../src/oracle/rewards.ts";

setDefaultTimeout(15 * 60_000);

let network: Network;
let monitor: InvariantMonitor;
let full: PublicClient;
let archive: PublicClient;
let validatorContract: Address;
let lastBlock = 0;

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
  console.log(`[EXE-6] node logs:\n${network.nodes.map((n) => `  ${n.name.padEnd(12)} ${n.logPath}`).join("\n")}`);
  if (KEEP_NETWORK) {
    console.log(`[EXE-6] KEEP_NETWORK=1: network left running; stop it with \`bun run down\``);
    return;
  }
  await network.stop();
});

async function send(from: KeyedAccount, functionName: "vote" | "unvote", args: readonly unknown[], value?: bigint): Promise<TransactionReceipt> {
  const wallet = walletClientFor(network.fullNode, network.profile.chainId, from);
  const hash = await wallet.writeContract({ account: wallet.account!, chain: wallet.chain, address: validatorContract, abi: validatorAbi, functionName, args, value } as never);
  const receipt = await full.waitForTransactionReceipt({ hash, timeout: 60_000 });
  expect(`${functionName} ${receipt.status}`).toBe(`${functionName} success`);
  return receipt;
}

/** JSON with object keys sorted at every level and bigints as decimal strings, for order-free comparison. */
function canon(x: unknown): string {
  const sort = (v: unknown): unknown =>
    typeof v === "bigint" ? v.toString() : v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sort((v as Record<string, unknown>)[k])]))
      : v;
  return JSON.stringify(sort(x));
}

/** One change to a voter's cap on a validator, as the test made it. */
interface CapChange {
  validator: Address;
  voter: Address;
  delta: bigint;
  block: number;
}

describe("execution", () => {
  test("EXE-6 voters share the voter percent of each validator's reward by cap, over several checkpoints", async () => {
    const { epoch, gap, period } = network.profile.posv;
    const { viction } = network.genesis.config;
    const [v0, v1] = network.accounts.validators.map((v) => v.address) as [Address, Address];
    const owner = network.accounts.owner.address;
    const [voterA, voterB] = network.accounts.testAccounts as [KeyedAccount, KeyedAccount];
    const candidateCap = parseEther(network.profile.validatorContract.candidateCap);
    const checkpoints = [2 * epoch, 3 * epoch, 4 * epoch];
    const blockWait = (blocks: number) => (blocks * period * 2 + 60) * 1000;

    // The owner holds each genesis candidate's cap as a voter from block 0.
    const changes: CapChange[] = network.accounts.validators.map((v) => ({ validator: v.address, voter: owner, delta: candidateCap, block: 0 }));
    const record = (validator: Address, voter: Address, delta: bigint, r: TransactionReceipt) =>
      changes.push({ validator, voter, delta, block: Number(r.blockNumber) });

    // Step 1: the votes, all mined before the first gap block.
    await waitForHeight(network, 2, blockWait(2));
    const [a0, b0] = await Promise.all([send(voterA, "vote", [v0], parseEther("1000")), send(voterB, "vote", [v0], parseEther("3000"))]);
    const a1 = await send(voterA, "vote", [v1], parseEther("500"));
    record(v0, voterA.address, parseEther("1000"), a0);
    record(v0, voterB.address, parseEther("3000"), b0);
    record(v1, voterA.address, parseEther("500"), a1);
    const lastVote = Math.max(...[a0, b0, a1].map((r) => Number(r.blockNumber)));
    if (lastVote >= epoch - gap) throw new Error(`setup: the last vote was mined in block ${lastVote}, not before gap block ${epoch - gap}`);

    // Step 2: a partial unvote between checkpoints 60 and 90, mined in 61..85.
    await waitForHeight(network, checkpoints[0]! + 1, blockWait(checkpoints[0]!));
    const u = await send(voterB, "unvote", [v0, parseEther("1000")]);
    record(v0, voterB.address, -parseEther("1000"), u);
    const unvoteBlock = Number(u.blockNumber);
    if (unvoteBlock <= checkpoints[0]! || unvoteBlock > checkpoints[1]! - gap) {
      throw new Error(`setup: the unvote was mined in block ${unvoteBlock}, outside ${checkpoints[0]! + 1}..${checkpoints[1]! - gap}`);
    }
    console.log(`[EXE-6] votes in ${a0.blockNumber}, ${b0.blockNumber}, ${a1.blockNumber}; unvote in ${unvoteBlock}`);

    // Step 3.
    const last = checkpoints[2]! + 1;
    await waitForHeight(network, last, blockWait(last - checkpoints[0]!));
    lastBlock = last;

    /** Caps per validator and voter at block `at`, from the test's own changes. */
    const capsAt = (validator: Address, at: number) => {
      const caps = new Map<Address, bigint>();
      for (const c of changes) if (isAddressEqual(c.validator, validator) && c.block <= at) caps.set(c.voter, (caps.get(c.voter) ?? 0n) + c.delta);
      return caps;
    };
    const failures: string[] = [];
    const fail = (msg: string) => failures.push(msg);

    for (const n of checkpoints) {
      const stateBlock = n - 1;
      // Criterion 1: the contract's voter caps equal the caps the test's votes and unvotes give.
      for (const v of [v0, v1]) {
        for (const [voter, cap] of capsAt(v, stateBlock)) {
          const onChain = (await archive.readContract({ address: validatorContract, abi: validatorAbi, functionName: "getVoterCap", args: [v, voter], blockNumber: BigInt(stateBlock) } as never)) as bigint;
          if (onChain !== cap) fail(`checkpoint ${n}: getVoterCap(${v}, ${voter}) at ${stateBlock} is ${onChain}, the test's votes give ${cap}`);
        }
      }

      const oracle = await expectedReward(archive, network.genesis, n);
      if (!oracle || oracle.stakeholders.size === 0) throw new Error(`setup: the oracle credits nobody at checkpoint ${n}`);

      // Criterion 2: balance changes at the checkpoint equal the oracle's amounts.
      for (const [holder, amount] of oracle.stakeholders) {
        const delta = (await archive.getBalance({ address: holder, blockNumber: BigInt(n) })) - (await archive.getBalance({ address: holder, blockNumber: BigInt(n - 1) }));
        if (delta !== amount) fail(`checkpoint ${n}: ${holder} received ${delta}, oracle ${amount}`);
      }

      // Criteria 3 and 4: recompute each validator's split from the test's caps.
      for (const [validator, { reward }] of oracle.signers) {
        const voterTotal = (reward * BigInt(viction.rewardVoterPercent)) / 100n;
        const caps = capsAt(validator, stateBlock);
        const totalCap = [...caps.values()].reduce((a, b) => a + b, 0n);
        const expected = new Map<Address, bigint>();
        const credit = (a: Address, x: bigint) => expected.set(a, (expected.get(a) ?? 0n) + x);
        credit(owner, (reward * BigInt(viction.rewardValidatorPercent)) / 100n);
        let voterSum = 0n;
        for (const [voter, cap] of caps) {
          const share = (voterTotal * cap) / totalCap;
          voterSum += share;
          credit(voter, share);
        }
        const foundation = getAddress(viction.rewardFoundationAddress);
        if (!isAddressEqual(foundation, zeroAddress)) credit(foundation, (reward * BigInt(viction.rewardFoundationPercent)) / 100n);
        if (voterSum > voterTotal || voterTotal - voterSum > BigInt(caps.size)) fail(`checkpoint ${n} ${validator}: voters get ${voterSum} of ${voterTotal}`);
        const actual = oracle.rewards.get(validator) ?? new Map();
        for (const holder of new Set([...expected.keys(), ...actual.keys()])) {
          if ((expected.get(holder) ?? 0n) !== (actual.get(holder) ?? 0n)) {
            fail(`checkpoint ${n} ${validator} -> ${holder}: oracle ${actual.get(holder) ?? 0n}, from the test's caps ${expected.get(holder) ?? 0n}`);
          }
        }
      }
      // Criterion 4: voter B votes only for validator-0, so its balance change at N is its share of
      // validator-0's voter percent, from a cap of 3,000 VIC at 60 and 2,000 VIC after the unvote.
      const bCap = n === checkpoints[0] ? parseEther("3000") : parseEther("2000");
      const v0Entry = oracle.signers.get(v0);
      if (!v0Entry) throw new Error(`setup: validator-0 earned nothing at checkpoint ${n}`);
      const v0Caps = capsAt(v0, stateBlock);
      const v0Total = [...v0Caps.values()].reduce((x, y) => x + y, 0n);
      const wantB = ((v0Entry.reward * BigInt(viction.rewardVoterPercent)) / 100n * bCap) / v0Total;
      const deltaB = (await archive.getBalance({ address: voterB.address, blockNumber: BigInt(n) })) - (await archive.getBalance({ address: voterB.address, blockNumber: BigInt(n - 1) }));
      if (deltaB !== wantB) fail(`checkpoint ${n}: voter B received ${deltaB}, its share from a ${bCap} cap is ${wantB}`);

      // Criterion 5: posv_getReward* equals the oracle, by number and by hash.
      const hash = (await full.getBlock({ blockNumber: BigInt(n) })).hash!;
      for (const [variant, ref] of [["number", { number: n }], ["hash", { hash }], ["hashOrNumber", { number: n }], ["hashOrNumber", { hash }]] as const) {
        const got = await posv.getReward(network.fullNode.rpcUrl, variant, ref);
        const sig = Object.fromEntries([...oracle.signers].map(([v, s]) => [v, { sign: s.sign, reward: s.reward }]));
        const rew = Object.fromEntries([...oracle.rewards].map(([v, m]) => [v, Object.fromEntries(m)]));
        if (canon(got.signers) !== canon(sig)) fail(`checkpoint ${n} getReward ${variant} ${JSON.stringify(ref)}: signers ${canon(got.signers)}, oracle ${canon(sig)}`);
        if (canon(got.rewards) !== canon(rew)) fail(`checkpoint ${n} getReward ${variant} ${JSON.stringify(ref)}: rewards ${canon(got.rewards)}, oracle ${canon(rew)}`);
      }
      console.log(`[EXE-6] checkpoint ${n}: total ${oracle.totalReward}, ${oracle.stakeholders.size} stakeholders`);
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
