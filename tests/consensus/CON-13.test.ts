import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { type Address, type Hex, type PublicClient, getAddress, numberToHex } from "viem";
import { blocksToNextCheckpoint, nextGapBlock } from "../../src/chain/epoch.ts";
import { waitFor } from "../../src/chain/wait.ts";
import { attestorIndicesFrom, validatorsFromExtra } from "../../src/chain/header.ts";
import { getPosvHeader } from "../../src/client/blocks.ts";
import { publicClientFor } from "../../src/client/clients.ts";
import { KEEP_NETWORK } from "../../src/config.ts";
import { randomizeAbi } from "../../src/contracts/index.ts";
import { InvariantMonitor } from "../../src/invariants/index.ts";
import { type Network, startNetwork, waitForHeight } from "../../src/network/network.ts";
import { expectedNextValidators } from "../../src/oracle/validators.ts";
import { rpc } from "../../src/rpc.ts";

setDefaultTimeout(5 * 60_000);

const PROFILE = "randomize-short-secret";

let network: Network;
let monitor: InvariantMonitor;
let archive: PublicClient;
let checkpoint = 0;

const sorted = (xs: Address[]) => [...xs].sort();

/** Log lines that show a node failing to build or verify a checkpoint's attestors, last 2 per node. */
async function attestorFailureLines(): Promise<string> {
  const patterns = ["ciphertext too short", "Failed to prepare header", "cannot get local new attestors"];
  const out: string[] = [];
  for (const node of network.nodes) {
    const text = await Bun.file(node.logPath)
      .text()
      .catch(() => "");
    const lines = text.split("\n").filter((l) => patterns.some((p) => l.includes(p)));
    if (lines.length > 0) out.push(`${node.name} (${lines.length} lines, last 2):\n  ${lines.slice(-2).join("\n  ")}`);
  }
  return out.length > 0 ? out.join("\n") : "no node logged an attestor failure";
}

beforeAll(async () => {
  network = await startNetwork(PROFILE, { stopOnExit: !KEEP_NETWORK });
  monitor = new InvariantMonitor(network).start();
  archive = publicClientFor(network.archiveNode, network.profile.chainId);
});

afterAll(async () => {
  await monitor?.stop();
  if (!network) return;
  console.log(`[CON-13] node logs:\n${network.nodes.map((n) => `  ${n.name.padEnd(12)} ${n.logPath}`).join("\n")}`);
  if (KEEP_NETWORK) {
    console.log(`[CON-13] KEEP_NETWORK=1: network left running; stop it with \`bun run down\``);
    return;
  }
  await network.stop();
});

describe("consensus", () => {
  test("CON-13 a validator's randomize secret shorter than an AES block does not stop the chain at the checkpoint", async () => {
    const { epoch, gap } = network.profile.posv;
    const fixture = network.profile.randomizeSecrets?.[0];
    if (!fixture) throw new Error(`profile ${PROFILE} seeds no randomize secret`);
    const attacker = network.accounts.validators[fixture.validator]!.address;
    const randomize = getAddress(network.genesis.config.viction.randomizerContract);
    const secretAt = (block: number) =>
      archive.readContract({ address: randomize, abi: randomizeAbi, functionName: "getSecret", args: [attacker], blockNumber: BigInt(block) });

    checkpoint = blocksToNextCheckpoint(0, epoch);
    const gapBlock = nextGapBlock(0, epoch, gap);
    console.log(`[CON-13] ${attacker} holds secret ${fixture.secrets.join(",")}; gap block ${gapBlock}, checkpoint ${checkpoint}`);

    // The contract's own getter reads the seeded storage, so the slot layout is right.
    expect(await secretAt(0)).toEqual(fixture.secrets);

    await waitForHeight(network, checkpoint - 1);
    // Still in state when the checkpoint is built: honest setSecret calls revert before block 800.
    expect(await secretAt(checkpoint - 1)).toEqual(fixture.secrets);
    const expected = await expectedNextValidators(archive, network.genesis, gapBlock);
    expect(expected).toContain(attacker);

    try {
      await waitForHeight(network, checkpoint + 1);
    } catch (err) {
      throw new Error(`${(err as Error).message}\nattestor failures in node logs:\n${await attestorFailureLines()}`);
    }

    const checkpointHashes = await Promise.all(
      network.nodes.map(async (node) => (await rpc<{ hash: Hex }>(node.rpcUrl, "eth_getBlockByNumber", [numberToHex(checkpoint), false])).hash),
    );
    expect(new Set(checkpointHashes).size).toBe(1);

    const header = await getPosvHeader(archive, checkpoint);
    const listed = validatorsFromExtra(header.extraData);
    expect(sorted(listed)).toEqual(sorted(expected));
    // GetAttestorsFromRandomize shuffles 0..n-1 by swap-and-pop, so the attestors are a permutation of it.
    const attestors = attestorIndicesFrom(header.newAttestors).sort((a, b) => a - b);
    expect(attestors).toEqual(listed.map((_, i) => i));
  });

  test("invariants held throughout", async () => {
    expect(checkpoint).toBeGreaterThan(0);
    // The monitor checks a block only once every node is a few blocks past it, so let it reach the
    // checkpoint.
    await waitFor(async () => (monitor.checkedUpTo >= checkpoint ? true : undefined), {
      timeoutMs: 60_000,
      what: `the invariant monitor to check block ${checkpoint} (checked up to ${monitor.checkedUpTo})`,
    });
    monitor.assertClean();
  });
});
