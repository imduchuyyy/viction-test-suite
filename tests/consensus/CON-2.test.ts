import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { type Address, type Hex, type PublicClient, getAddress, numberToHex, parseEther } from "viem";
import { checkpointOf, nextGapBlock } from "../../src/chain/epoch.ts";
import { attestorIndicesFrom, recoverAttestor, recoverCreator, validatorsFromExtra } from "../../src/chain/header.ts";
import { waitFor } from "../../src/chain/wait.ts";
import { getPosvHeader } from "../../src/client/blocks.ts";
import { publicClientFor, walletClientFor } from "../../src/client/clients.ts";
import { KEEP_NETWORK } from "../../src/config.ts";
import { validatorAbi } from "../../src/contracts/index.ts";
import type { KeyedAccount } from "../../src/genesis/accounts.ts";
import { InvariantMonitor } from "../../src/invariants/index.ts";
import { type Network, startNetwork, waitForHeight } from "../../src/network/network.ts";
import { expectedPairs } from "../../src/oracle/pairs.ts";
import { checkpointContent, expectedCheckpoint } from "../../src/oracle/penalties.ts";
import { turnOf } from "../../src/oracle/turn.ts";
import { expectedNextValidators } from "../../src/oracle/validators.ts";
import { rpc } from "../../src/rpc.ts";

setDefaultTimeout(10 * 60_000);

let network: Network;
let monitor: InvariantMonitor;
let full: PublicClient;
let archive: PublicClient;
let endBlock = 0;

beforeAll(async () => {
  network = await startNetwork("join", { stopOnExit: !KEEP_NETWORK });
  monitor = new InvariantMonitor(network).start();
  full = publicClientFor(network.fullNode, network.profile.chainId);
  archive = publicClientFor(network.archiveNode, network.profile.chainId);
});

afterAll(async () => {
  await monitor?.stop();
  if (!network) return;
  console.log(`[CON-2] node logs:\n${network.nodes.map((n) => `  ${n.name.padEnd(12)} ${n.logPath}`).join("\n")}`);
  if (KEEP_NETWORK) {
    console.log(`[CON-2] KEEP_NETWORK=1: network left running; stop it with \`bun run down\``);
    return;
  }
  await network.stop();
});

async function send(from: KeyedAccount, functionName: "propose" | "vote", candidate: Address, vic: string): Promise<number> {
  const wallet = walletClientFor(network.fullNode, network.profile.chainId, from);
  const hash = await wallet.writeContract({
    account: wallet.account!,
    chain: wallet.chain,
    address: getAddress(network.genesis.config.viction.validatorContract),
    abi: validatorAbi,
    functionName,
    args: [candidate],
    value: parseEther(vic),
  });
  const receipt = await full.waitForTransactionReceipt({ hash, timeout: 60_000 });
  expect(`${functionName} ${candidate} ${receipt.status}`).toBe(`${functionName} ${candidate} success`);
  return Number(receipt.blockNumber);
}

describe("consensus", () => {
  test("CON-2 a new candidate voted above the lowest validator replaces it at the checkpoint after the gap block", async () => {
    const { epoch, gap, period } = network.profile.posv;
    const [t0, t1] = network.accounts.testAccounts;
    const [v0, v1, v2] = network.accounts.validators.map((v) => v.address);
    const d = network.accounts.standby[0]!.address;
    const name = (a: Address) => (a === d ? "D" : `validator-${[v0, v1, v2].indexOf(a)}`);

    // Steps 1-2: every intermediate state ranks the candidates without a tie at the cut.
    await send(t0!, "vote", v0!, "200");
    await send(t0!, "vote", v1!, "100");
    await send(t0!, "propose", d, "50050");
    const l = await send(t1!, "vote", d, "100");

    // Steps 3-4 and criterion 1.
    const g = nextGapBlock(l, epoch, gap);
    const c = g + gap;
    console.log(`[CON-2] last vote in block ${l}; gap block ${g}, checkpoint ${c}`);
    await waitForHeight(network, g);
    const next = await expectedNextValidators(archive, network.genesis, g);
    expect(next.map(name)).toEqual(["validator-0", "D", "validator-1"]);

    // Step 5.
    endBlock = c + 6 * Number(network.genesis.config.viction.validatorMaxCount);
    await waitForHeight(network, endBlock);

    // Criterion 2.
    const hashes = await Promise.all(network.nodes.map(async (n) => (await rpc<{ hash: Hex }>(n.rpcUrl, "eth_getBlockByNumber", [numberToHex(c), false])).hash));
    expect(new Set(hashes).size).toBe(1);
    const checkpoint = await getPosvHeader(full, c);
    const want = await expectedCheckpoint(archive, network.genesis, c);
    expect(checkpointContent(checkpoint)).toEqual({ penalties: [], validators: want.validators });

    // Step 6 and criteria 3-5.
    const validators = validatorsFromExtra(checkpoint.extraData);
    const attestorIndices = attestorIndicesFrom(checkpoint.newAttestors);
    const lines: string[] = [];
    const pairErrors: string[] = [];
    let dInTurn = 0;
    let dAttested = 0;
    const byV2: number[] = [];
    let parentCreator = await recoverCreator(checkpoint);
    for (let k = c + 1; k <= endBlock; k++) {
      const header = await getPosvHeader(full, k);
      const creator = await recoverCreator(header);
      const attestor = await recoverAttestor(header);
      const blockValidators = validatorsFromExtra((await getPosvHeader(full, checkpointOf(k - 1, epoch))).extraData);
      const turn = turnOf(blockValidators, parentCreator, k - 1, creator, epoch, period);
      const assigned = expectedPairs(validators, attestorIndices, k, epoch).get(creator);
      lines.push(`${k}: ${name(creator)} hops ${turn.hops}, attested by ${attestor ? name(attestor) : "none"}`);
      if (attestor !== assigned) pairErrors.push(`block ${k}: created by ${name(creator)}, attested by ${attestor ? name(attestor) : "none"}, assigned ${assigned ? name(assigned) : "none"}`);
      if (creator === d && turn.hops === 0) dInTurn++;
      if (attestor === d) dAttested++;
      if (creator === v2) byV2.push(k);
      parentCreator = creator;
    }
    console.log(`[CON-2] blocks after ${c}:\n  ${lines.join("\n  ")}`);
    expect(dInTurn).toBeGreaterThan(0);
    expect(dAttested).toBeGreaterThan(0);
    expect(pairErrors).toEqual([]);
    expect(byV2).toEqual([]);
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
