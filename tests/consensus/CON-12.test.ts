import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { type Address, type Hex, type PublicClient, getAddress, numberToHex } from "viem";
import { nextGapBlock } from "../../src/chain/epoch.ts";
import { penaltiesFrom, validatorsFromExtra } from "../../src/chain/header.ts";
import { getPosvHeader } from "../../src/client/blocks.ts";
import { publicClientFor, walletClientFor } from "../../src/client/clients.ts";
import { KEEP_NETWORK } from "../../src/config.ts";
import { validatorAbi } from "../../src/contracts/index.ts";
import { InvariantMonitor } from "../../src/invariants/index.ts";
import { type Network, startNetwork, waitForHeight } from "../../src/network/network.ts";
import { expectedNextValidators } from "../../src/oracle/validators.ts";
import { rpc } from "../../src/rpc.ts";

setDefaultTimeout(5 * 60_000);

let network: Network;
let monitor: InvariantMonitor;
let full: PublicClient;
let gapBlock = 0;

const sorted = (xs: Address[]) => [...xs].sort();

/** The last `validators mismatch` lines each node logged while verifying a checkpoint. */
async function validatorMismatchLines(): Promise<string> {
  const out: string[] = [];
  for (const node of network.nodes) {
    const text = await Bun.file(node.logPath)
      .text()
      .catch(() => "");
    const lines = text.split("\n").filter((l) => l.includes("validators mismatch"));
    if (lines.length > 0) out.push(`${node.name} (${lines.length} lines, last 2):\n  ${lines.slice(-2).join("\n  ")}`);
  }
  return out.length > 0 ? out.join("\n") : "no node logged a validators mismatch";
}

beforeAll(async () => {
  network = await startNetwork("default", { stopOnExit: !KEEP_NETWORK });
  monitor = new InvariantMonitor(network).start();
  full = publicClientFor(network.fullNode, network.profile.chainId);
});

afterAll(async () => {
  await monitor?.stop();
  if (!network) return;
  console.log(`[CON-12] node logs:\n${network.nodes.map((n) => `  ${n.name.padEnd(12)} ${n.logPath}`).join("\n")}`);
  if (KEEP_NETWORK) {
    console.log(`[CON-12] KEEP_NETWORK=1: network left running; stop it with \`bun run down\``);
    return;
  }
  await network.stop();
});

describe("consensus", () => {
  test("CON-12 checkpoint after a resign lists the next epoch's validators and is accepted by every node", async () => {
    const { epoch, gap } = network.profile.posv;
    const owner = network.accounts.owner;
    const resigned = network.accounts.validators[2]!.address;
    const wallet = walletClientFor(network.fullNode, network.profile.chainId, owner);

    const hash = await wallet.writeContract({
      account: wallet.account!,
      chain: wallet.chain,
      address: getAddress(network.genesis.config.viction.validatorContract),
      abi: validatorAbi,
      functionName: "resign",
      args: [resigned],
    });
    const receipt = await full.waitForTransactionReceipt({ hash, timeout: 60_000 });
    expect(receipt.status).toBe("success");

    gapBlock = nextGapBlock(Number(receipt.blockNumber), epoch, gap);
    const checkpoint = gapBlock + gap;
    console.log(`[CON-12] resign mined in block ${receipt.blockNumber}; gap block ${gapBlock}, checkpoint ${checkpoint}`);

    await waitForHeight(network, gapBlock);
    const expected = await expectedNextValidators(full, network.genesis, gapBlock);
    expect(expected).not.toContain(resigned);
    expect(expected.length).toBe(network.accounts.validators.length - 1);

    try {
      await waitForHeight(network, checkpoint);
    } catch (err) {
      throw new Error(`${(err as Error).message}\nvalidator-list rejections in node logs:\n${await validatorMismatchLines()}`);
    }

    const checkpointHashes = await Promise.all(
      network.nodes.map(async (node) => (await rpc<{ hash: Hex }>(node.rpcUrl, "eth_getBlockByNumber", [numberToHex(checkpoint), false])).hash),
    );
    expect(new Set(checkpointHashes).size).toBe(1);

    const header = await getPosvHeader(full, checkpoint);
    expect(penaltiesFrom(header.penalties)).toEqual([]);
    expect(sorted(validatorsFromExtra(header.extraData))).toEqual(sorted(expected));
  });

  test("invariants held throughout", () => {
    expect(gapBlock).toBeGreaterThan(0);
    expect(monitor.checkedUpTo).toBeGreaterThanOrEqual(gapBlock);
    monitor.assertClean();
  });
});
