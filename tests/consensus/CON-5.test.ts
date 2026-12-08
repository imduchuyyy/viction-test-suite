import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { type Address, type Hex, type PublicClient, numberToHex } from "viem";
import { checkpointOf } from "../../src/chain/epoch.ts";
import { recoverCreator, validatorsFromExtra } from "../../src/chain/header.ts";
import { waitFor } from "../../src/chain/wait.ts";
import { getPosvHeader } from "../../src/client/blocks.ts";
import { publicClientFor } from "../../src/client/clients.ts";
import { KEEP_NETWORK } from "../../src/config.ts";
import { InvariantMonitor } from "../../src/invariants/index.ts";
import { type Network, type NetworkNode, runningNodes, setMining, startNetwork, stopNode, waitForHeight } from "../../src/network/network.ts";
import { type ExpectedCheckpoint, checkpointContent, expectedCheckpoint } from "../../src/oracle/penalties.ts";
import { turnOf } from "../../src/oracle/turn.ts";
import { rpc } from "../../src/rpc.ts";

setDefaultTimeout(15 * 60_000);

/** One network for one case of the scenario. */
class Run {
  network!: Network;
  monitor!: InvariantMonitor;
  full!: PublicClient;
  archive!: PublicClient;
  lastBlock = 0;
  readonly actual: string[] = [];
  readonly expected: string[] = [];
  readonly oracle = new Map<number, ExpectedCheckpoint>();
  readonly content = new Map<number, { penalties: Address[]; validators: Address[] }>();

  constructor(readonly label: string) {}

  async start(): Promise<void> {
    this.network = await startNetwork("default", { stopOnExit: !KEEP_NETWORK });
    this.monitor = new InvariantMonitor(this.network).start();
    this.full = publicClientFor(this.network.fullNode, this.network.profile.chainId);
    this.archive = publicClientFor(this.network.archiveNode, this.network.profile.chainId);
  }

  async stop(): Promise<void> {
    await this.monitor?.stop();
    if (!this.network) return;
    console.log(`[CON-5 ${this.label}] node logs:\n${this.network.nodes.map((n) => `  ${n.name.padEnd(12)} ${n.logPath}`).join("\n")}`);
    if (KEEP_NETWORK) {
      console.log(`[CON-5 ${this.label}] KEEP_NETWORK=1: network left running; stop it with \`bun run down\``);
      return;
    }
    await this.network.stop();
  }

  get x(): NetworkNode {
    return this.network.validators[1]!;
  }

  fullHead = async () => Number(await rpc<Hex>(this.network.fullNode.rpcUrl, "eth_blockNumber"));

  async waitForFullNode(n: number): Promise<void> {
    const head = await this.fullHead();
    await waitFor(async () => ((await this.fullHead()) >= n ? true : undefined), {
      timeoutMs: Math.max(0, n - head + 1) * this.network.profile.posv.period * 3000 + 60_000,
      intervalMs: 200,
      what: `the full node to reach block ${n}`,
    });
  }

  /** Steps 1: stop X's miner before the first checkpoint. */
  async stopXMining(): Promise<void> {
    const { epoch, gap } = this.network.profile.posv;
    await this.waitForFullNode(epoch - gap);
    await setMining(this.x, false);
    const at = await this.fullHead();
    if (at >= epoch) throw new Error(`setup: ${this.x.name}'s miner stopped at block ${at}, not before checkpoint ${epoch}`);
    console.log(`[CON-5 ${this.label}] ${this.x.name} (${this.x.account!.address}) stopped mining at block ${at}`);
  }

  /** Wait for checkpoint `c` and record its content, hashes, and the oracle's expectation. */
  async checkpoint(c: number): Promise<void> {
    await waitForHeight(this.network, c);
    const nodes = runningNodes(this.network);
    const hashes = await Promise.all(nodes.map(async (n) => (await rpc<{ hash: Hex }>(n.rpcUrl, "eth_getBlockByNumber", [numberToHex(c), false])).hash));
    const have = checkpointContent(await getPosvHeader(this.full, c));
    const want = await expectedCheckpoint(this.archive, this.network.genesis, c);
    this.oracle.set(c, want);
    this.content.set(c, have);
    console.log(`[CON-5 ${this.label}] checkpoint ${c}: penalties [${have.penalties.join(", ")}], validators [${have.validators.join(", ")}]`);
    this.actual.push(`${c} penalties ${have.penalties.join(",")}`, `${c} validators ${have.validators.join(",")}`);
    this.expected.push(`${c} penalties ${want.penalties.join(",")}`, `${c} validators ${want.validators.join(",")}`);
    nodes.forEach((n, i) => {
      this.actual.push(`${c} hash on ${n.name} ${hashes[i]}`);
      this.expected.push(`${c} hash on ${n.name} ${hashes[0]}`);
    });
    this.lastBlock = Math.max(this.lastBlock, c);
  }

  async assertInvariants(): Promise<void> {
    expect(this.lastBlock).toBeGreaterThan(0);
    await waitFor(async () => (this.monitor.checkedUpTo >= this.lastBlock ? true : undefined), {
      timeoutMs: 60_000,
      what: `the invariant monitor to check block ${this.lastBlock} (checked up to ${this.monitor.checkedUpTo})`,
    });
    this.monitor.assertClean();
  }
}

/** The checkpoint where the validator penalized at the first possible checkpoint comes back or is penalized again. */
function comebackCheckpoint(network: Network): { penalized: number; comeback: number } {
  const { epoch } = network.profile.posv;
  const penalized = 2 * epoch;
  return { penalized, comeback: penalized + (Number(network.genesis.config.viction.penaltyEpochCount) + 1) * epoch };
}

describe("consensus: comeback after signing", () => {
  const run = new Run("keeps signing");
  beforeAll(() => run.start());
  afterAll(() => run.stop());

  test("CON-5 a penalized validator that keeps signing comes back penaltyEpochCount + 1 epochs after its penalty", async () => {
    const { network } = run;
    const { epoch, period } = network.profile.posv;
    const comebackBlocks = Number(network.genesis.config.viction.penaltyComebackBlockCount);
    const { penalized, comeback } = comebackCheckpoint(network);
    const x = run.x.account!.address;

    await run.stopXMining();
    for (let c = penalized; c < comeback; c += epoch) await run.checkpoint(c);
    // Step 3: X may create blocks again once it is listed; its miner is idle until then.
    await run.waitForFullNode(comeback - 2 * comebackBlocks);
    await setMining(run.x, true);
    console.log(`[CON-5 ${run.label}] ${run.x.name} mining again at block ${await run.fullHead()}`);
    await run.checkpoint(comeback);

    // Criteria 1-3.
    expect(run.actual).toEqual(run.expected);
    expect(run.content.get(penalized)!.penalties).toEqual([x]);
    const inputs = run.oracle.get(comeback)!.inputs!;
    expect(inputs.comebackPenalties).toEqual([x]);
    expect(inputs.comebackSigners.has(x)).toBe(true);
    expect(run.content.get(comeback)!.penalties).toEqual([]);
    expect(run.content.get(comeback)!.validators).toContain(x);

    // Step 5: X creates an in-turn block after it is listed again.
    const end = comeback + 3 * network.validators.length;
    await waitForHeight(network, end);
    run.lastBlock = end;
    const inTurn: number[] = [];
    for (let k = comeback + 1; k <= end; k++) {
      if ((await recoverCreator(await getPosvHeader(run.full, k))) !== x) continue;
      const validators = validatorsFromExtra((await getPosvHeader(run.full, checkpointOf(k - 1, epoch))).extraData);
      const parentCreator = await recoverCreator(await getPosvHeader(run.full, k - 1));
      if (turnOf(validators, parentCreator, k - 1, x, epoch, period).hops === 0) inTurn.push(k);
    }
    console.log(`[CON-5 ${run.label}] ${run.x.name} in-turn blocks after ${comeback}: ${inTurn.join(", ")}`);
    expect(inTurn.length).toBeGreaterThan(0);
  });

  test("invariants held throughout", () => run.assertInvariants());
});

describe("consensus: no comeback without signing", () => {
  const run = new Run("stops signing");
  beforeAll(() => run.start());
  afterAll(() => run.stop());

  test("CON-5 a penalized validator that stops signing is penalized again penaltyEpochCount + 1 epochs after its penalty", async () => {
    const { network } = run;
    const { epoch } = network.profile.posv;
    const { penalized, comeback } = comebackCheckpoint(network);
    const x = run.x.account!.address;

    await run.stopXMining();
    await run.checkpoint(penalized);
    // Step 3: X is no longer listed, so no block needs its attestation.
    await stopNode(run.x);
    console.log(`[CON-5 ${run.label}] ${run.x.name} stopped at block ${await run.fullHead()}`);
    for (let c = penalized + epoch; c <= comeback; c += epoch) await run.checkpoint(c);

    // Criteria 1, 2, and 4.
    expect(run.actual).toEqual(run.expected);
    expect(run.content.get(penalized)!.penalties).toEqual([x]);
    expect(run.content.get(comeback)!.penalties).toEqual([x]);
    expect(run.content.get(comeback)!.validators).not.toContain(x);
  });

  test("invariants held throughout", () => run.assertInvariants());
});
