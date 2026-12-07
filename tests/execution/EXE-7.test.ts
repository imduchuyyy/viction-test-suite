import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { Address, PublicClient } from "viem";
import { waitFor } from "../../src/chain/wait.ts";
import { publicClientFor } from "../../src/client/clients.ts";
import { KEEP_NETWORK } from "../../src/config.ts";
import { InvariantMonitor } from "../../src/invariants/index.ts";
import { type Network, startNetwork, waitForHeight } from "../../src/network/network.ts";
import { type SpecialTxInclusion, collectSpecialTxs, specialTxContracts } from "../../src/oracle/specialTxs.ts";

setDefaultTimeout(10 * 60_000);

let network: Network;
let monitor: InvariantMonitor;
let full: PublicClient;

beforeAll(async () => {
  network = await startNetwork("default", { stopOnExit: !KEEP_NETWORK });
  monitor = new InvariantMonitor(network).start();
  full = publicClientFor(network.fullNode, network.profile.chainId);
});

afterAll(async () => {
  await monitor?.stop();
  if (!network) return;
  console.log(`[EXE-7] node logs:\n${network.nodes.map((n) => `  ${n.name.padEnd(12)} ${n.logPath}`).join("\n")}`);
  if (KEEP_NETWORK) {
    console.log(`[EXE-7] KEEP_NETWORK=1: network left running; stop it with \`bun run down\``);
    return;
  }
  await network.stop();
});

describe("execution", () => {
  test("EXE-7 zero-fee special transactions are mined by validators other than their sender", async () => {
    const { epoch, period } = network.profile.posv;

    // Step 1: every node past the first checkpoint. All validators run, so every block is in turn;
    // the slack covers startup and one checkpoint wait.
    await waitForHeight(network, epoch, (epoch * period * 2 + 30) * 1000);

    // Step 2: every special transaction in blocks 1..epoch, with its sender and the block's creator.
    const txs = await collectSpecialTxs(full, specialTxContracts(network.genesis), 1, epoch);
    const name = new Map<Address, string>(network.validators.map((v) => [v.account!.address, v.name]));
    const label = (a: Address) => name.get(a) ?? a;
    const table = txs.map((t: SpecialTxInclusion) => `  block ${t.block}: creator ${label(t.creator)}, sender ${label(t.sender)}, to ${t.to}, gasPrice ${t.gasPrice}`).join("\n");
    const minedByOther = txs.filter((t) => t.sender !== t.creator);
    console.log(`[EXE-7] special txs in blocks 1..${epoch}: ${txs.length}; mined by a validator other than the sender: ${minedByOther.length}\n${table}`);

    // Criterion 1 (coverage): every validator sent at least one special transaction in the window,
    // and all of them carry a zero gas price, the case Pending(true) caps for non-local senders.
    expect([...new Set(txs.map((t) => label(t.sender)))].sort()).toEqual(network.validators.map((v) => v.name).sort());
    expect(txs.filter((t) => t.gasPrice !== 0n).map((t) => t.hash)).toEqual([]);

    // Criterion 2: at least one of them was mined by a validator that did not send it.
    if (minedByOther.length === 0) {
      throw new Error(`all ${txs.length} special txs in blocks 1..${epoch} were mined by their own sender:\n${table}`);
    }
  });

  test("invariants held throughout", async () => {
    // The monitor checks a block only once every node is a few blocks past it, so let it reach the
    // last block the scenario read.
    const { epoch } = network.profile.posv;
    await waitFor(async () => (monitor.checkedUpTo >= epoch ? true : undefined), {
      timeoutMs: 60_000,
      what: `the invariant monitor to check block ${epoch} (checked up to ${monitor.checkedUpTo})`,
    });
    monitor.assertClean();
  });
});
