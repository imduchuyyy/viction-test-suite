import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { type Address, type Hex, type PublicClient, getAddress, numberToHex } from "viem";
import { isSignBlock } from "../../src/chain/epoch.ts";
import { recoverCreator } from "../../src/chain/header.ts";
import { waitFor } from "../../src/chain/wait.ts";
import { getPosvHeader } from "../../src/client/blocks.ts";
import { publicClientFor } from "../../src/client/clients.ts";
import { nonceAt, poolContent, sendSpecialAtPendingNonce } from "../../src/client/txs.ts";
import { KEEP_NETWORK } from "../../src/config.ts";
import { blockSignerAbi } from "../../src/contracts/index.ts";
import { InvariantMonitor } from "../../src/invariants/index.ts";
import { type Network, type NetworkNode, runningNodes, setMining, startNetwork, waitForHeight } from "../../src/network/network.ts";
import { checkpointContent, expectedCheckpoint } from "../../src/oracle/penalties.ts";
import { expectedReward } from "../../src/oracle/rewards.ts";
import { collectSignatures } from "../../src/oracle/signatures.ts";
import { poisonSignData } from "../../src/oracle/specialTxs.ts";
import { OUT_OF_TURN_WAIT_SECONDS } from "../../src/oracle/turn.ts";
import { rpc } from "../../src/rpc.ts";

setDefaultTimeout(15 * 60_000);

/** Gas limit of the poison transaction. */
const POISON_GAS = 200_000n;

const sorted = (xs: Address[]) => [...xs].sort();

/** One case's network, its monitor, and clients on the full and archive nodes. */
class Case {
  network!: Network;
  monitor!: InvariantMonitor;
  full!: PublicClient;
  archive!: PublicClient;
  /** Highest block the case's assertions read; the invariant test waits for the monitor to pass it. */
  lastBlock = 0;

  constructor(
    readonly tag: string,
    readonly profile: string,
  ) {}

  async start(): Promise<void> {
    this.network = await startNetwork(this.profile, { stopOnExit: !KEEP_NETWORK });
    this.monitor = new InvariantMonitor(this.network).start();
    this.full = publicClientFor(this.network.fullNode, this.network.profile.chainId);
    this.archive = publicClientFor(this.network.archiveNode, this.network.profile.chainId);
  }

  async stop(): Promise<void> {
    await this.monitor?.stop();
    if (!this.network) return;
    console.log(`[${this.tag}] node logs:\n${this.network.nodes.map((n) => `  ${n.name.padEnd(12)} ${n.logPath}`).join("\n")}`);
    if (KEEP_NETWORK) {
      console.log(`[${this.tag}] KEEP_NETWORK=1: network left running; stop it with \`bun run down\``);
      return;
    }
    await this.network.stop();
  }

  fullHead = async () => Number(await rpc<Hex>(this.network.fullNode.rpcUrl, "eth_blockNumber"));

  /** Wait until the full node's head is at least `n`. */
  async waitFullHead(n: number): Promise<number> {
    const head = await this.fullHead();
    return waitFor(
      async () => {
        const h = await this.fullHead();
        return h >= n ? h : undefined;
      },
      { timeoutMs: Math.max(0, n - head) * this.network.profile.posv.period * 3000 + 60_000, intervalMs: 200, what: `the full node to reach block ${n}` },
    );
  }

  /**
   * Steps 1-2: send the poison sign transaction from X to X's node at X's pending nonce N; return N, its
   * hash, and P, the full node's head once it was accepted. Fails as a setup error after block epoch − 1.
   */
  async poison(xNode: NetworkNode): Promise<{ nonce: number; hash: Hex; acceptedAt: number }> {
    const { epoch } = this.network.profile.posv;
    const x = xNode.account!;
    const blockSigner = getAddress(this.network.genesis.config.viction.validatorBlockSignContract);
    const { hash, nonce } = await sendSpecialAtPendingNonce(xNode, this.network.profile.chainId, x, { to: blockSigner, data: poisonSignData(), gas: POISON_GAS });
    const acceptedAt = await this.fullHead();
    if (acceptedAt >= epoch - 1) throw new Error(`setup: the poison was accepted at block ${acceptedAt}, not before block ${epoch - 1}`);
    const pending = (await poolContent(xNode)).pending[x.address]?.[String(nonce)];
    if (pending?.hash !== hash) throw new Error(`setup: ${xNode.name} does not list the poison ${hash} as pending at nonce ${nonce} (has ${pending?.hash})`);
    console.log(`[${this.tag}] poison ${hash} from ${x.address} at nonce ${nonce}, accepted at block ${acceptedAt}`);
    return { nonce, hash, acceptedAt };
  }

  /** Wait for checkpoint `c` on every running node; return its content and the oracle's, as comparable lines. */
  async checkpointLines(c: number): Promise<{ actual: string[]; expected: string[]; penalties: Address[]; validators: Address[] }> {
    await waitForHeight(this.network, c);
    const hashes = await Promise.all(
      runningNodes(this.network).map(async (node) => `${node.name} ${(await rpc<{ hash: Hex }>(node.rpcUrl, "eth_getBlockByNumber", [numberToHex(c), false])).hash}`),
    );
    const have = checkpointContent(await getPosvHeader(this.full, c));
    const want = await expectedCheckpoint(this.archive, this.network.genesis, c);
    const reference = hashes[0]!.split(" ")[1];
    console.log(`[${this.tag}] checkpoint ${c}: penalties [${have.penalties.join(", ")}], validators [${have.validators.join(", ")}]`);
    return {
      actual: [`${c} penalties ${have.penalties.join(",")}`, `${c} validators ${have.validators.join(",")}`, ...hashes.map((h) => `${c} hash ${h}`)],
      expected: [`${c} penalties ${want.penalties.join(",")}`, `${c} validators ${want.validators.join(",")}`, ...hashes.map((h) => `${c} hash ${h.split(" ")[0]} ${reference}`)],
      penalties: have.penalties,
      validators: have.validators,
    };
  }

  /** Creators of blocks `from`..`to`, from the seals on the full node. */
  async creators(from: number, to: number): Promise<Map<number, Address>> {
    const out = new Map<number, Address>();
    for (let n = from; n <= to; n++) out.set(n, await recoverCreator(await getPosvHeader(this.full, n)));
    return out;
  }

  /** X's transactions mined in blocks `from`..`to` on the archive node, for failure messages. */
  async minedFrom(sender: Address, from: number, to: number): Promise<string[]> {
    const out: string[] = [];
    for (let n = from; n <= to; n++) {
      const block = await this.archive.getBlock({ blockNumber: BigInt(n), includeTransactions: true });
      for (const tx of block.transactions) if (getAddress(tx.from) === sender) out.push(`block ${n} nonce ${tx.nonce} ${tx.hash}`);
    }
    return out;
  }

  async invariantsHeld(): Promise<void> {
    expect(this.lastBlock).toBeGreaterThan(0);
    await waitFor(async () => (this.monitor.checkedUpTo >= this.lastBlock ? true : undefined), {
      timeoutMs: 60_000,
      what: `the invariant monitor to check block ${this.lastBlock} (checked up to ${this.monitor.checkedUpTo})`,
    });
    this.monitor.assertClean();
  }
}

const countIn = (creators: Map<number, Address>, who: Address, from: number, to: number) => [...creators].filter(([n, c]) => n >= from && n <= to && c === who).length;

describe("consensus: CON-6 case A (TIPSigning)", () => {
  const A = new Case("CON-6 A", "default");
  beforeAll(() => A.start());
  afterAll(() => A.stop());

  test("CON-6 A a validator that keeps creating blocks but sends no block-sign transaction is not penalized under TIPSigning", async () => {
    const { network } = A;
    const { epoch } = network.profile.posv;
    const minBlocks = Number(network.genesis.config.viction.validatorMinBlockPerEpochCount);
    const xNode = network.validators[1]!;
    const x = xNode.account!.address;

    // Steps 1-2.
    const poison = await A.poison(xNode);

    // Step 3 and criterion 2.
    const actual: string[] = [];
    const expected: string[] = [];
    for (const c of [2 * epoch, 3 * epoch]) {
      const lines = await A.checkpointLines(c);
      actual.push(...lines.actual);
      expected.push(...lines.expected);
      expect(lines.penalties).toEqual([]);
      expect(lines.validators).toContain(x);
    }
    expect(actual).toEqual(expected);

    // Step 4 and criterion 1.
    await waitForHeight(network, 3 * epoch + 1);
    A.lastBlock = 3 * epoch + 1;
    const nonceAt90 = await nonceAt(network.archiveNode, x, 3 * epoch);
    if (nonceAt90 > poison.nonce) console.log(`[CON-6 A] X's transactions mined from block ${poison.acceptedAt}:\n  ${(await A.minedFrom(x, poison.acceptedAt, 3 * epoch)).join("\n  ")}`);
    expect(nonceAt90).toBeLessThanOrEqual(poison.nonce);
    expect((await poolContent(xNode)).pending[x]?.[String(poison.nonce)]?.hash).toBe(poison.hash);
    const creators = await A.creators(epoch + 1, 3 * epoch - 1);
    expect(countIn(creators, x, epoch + 1, 2 * epoch - 1)).toBeGreaterThanOrEqual(minBlocks);
    expect(countIn(creators, x, 2 * epoch + 1, 3 * epoch - 1)).toBeGreaterThanOrEqual(minBlocks);

    // Criterion 3: the reward at 90 leaves X out.
    const checkpoint = 3 * epoch;
    const reward = await expectedReward(A.archive, network.genesis, checkpoint);
    if (!reward) throw new Error(`no reward expected at ${checkpoint}`);
    expect(sorted([...reward.signers.keys()])).toEqual(sorted(network.accounts.validators.map((v) => v.address).filter((v) => v !== x)));
    expect(reward.rewards.has(x)).toBe(false);
    expect(reward.stakeholders.size).toBeGreaterThan(0);
    for (const [holder, amount] of reward.stakeholders) {
      const before = await A.archive.getBalance({ address: holder, blockNumber: BigInt(checkpoint - 1) });
      const after = await A.archive.getBalance({ address: holder, blockNumber: BigInt(checkpoint) });
      expect(`${holder} ${after - before}`).toBe(`${holder} ${amount}`);
    }
  });

  test("CON-6 A invariants held throughout", () => A.invariantsHeld());
});

describe("consensus: CON-6 case B (pre-TIPSigning)", () => {
  const B = new Case("CON-6 B", "pre-tipsigning");
  beforeAll(() => B.start());
  afterAll(() => B.stop());

  test("CON-6 B before TIPSigning a validator with no block-sign transaction is penalized and one that creates no block is not", async () => {
    const { network } = B;
    const { epoch, gap } = network.profile.posv;
    const { viction } = network.genesis.config;
    const signInterval = viction.validatorSignInterval;
    const blockSigner = getAddress(viction.validatorBlockSignContract);
    const xNode = network.validators[1]!;
    const yNode = network.validators[2]!;
    const x = xNode.account!.address;
    const y = yNode.account!.address;
    const third = network.validators[0]!.account!.address;

    // Steps 1-2.
    const poison = await B.poison(xNode);

    // Step 3: Y stops creating blocks before checkpoint 30 and stays online.
    await B.waitFullHead(epoch - gap);
    await setMining(yNode, false);
    const stoppedAt = await B.fullHead();
    if (stoppedAt >= epoch) throw new Error(`setup: ${yNode.name}'s miner stopped at block ${stoppedAt}, not before checkpoint ${epoch}`);
    console.log(`[CON-6 B] ${yNode.name} (${y}) stopped mining at block ${stoppedAt}`);

    // Step 4: Y mines again before checkpoint 60. X is penalized at 60 and is not in 60's list, so its own
    // block 60 has no attestor; with Y still stopped, validator-0 could be the only creator of 60, two hops
    // and 40 s away. After 60 only Y and validator-0 are listed, and validator-0 cannot create alone.
    // With Y not mining, every third block waits one out-of-turn hop, so allow one hop per block.
    const head = await B.fullHead();
    await waitForHeight(network, 2 * epoch - 1, Math.max(0, 2 * epoch - 1 - head) * (network.profile.posv.period + OUT_OF_TURN_WAIT_SECONDS) * 1000 + 60_000);
    await setMining(yNode, true);
    const restartedAt = await B.fullHead();
    if (restartedAt >= 2 * epoch) throw new Error(`setup: ${yNode.name}'s miner started at block ${restartedAt}, not before checkpoint ${2 * epoch}`);
    console.log(`[CON-6 B] ${yNode.name} mining again at block ${restartedAt}`);

    // Step 5 and criteria 2-4.
    const actual: string[] = [];
    const expected: string[] = [];
    const content = new Map<number, { penalties: Address[]; validators: Address[] }>();
    for (const c of [2 * epoch, 3 * epoch]) {
      const lines = await B.checkpointLines(c);
      actual.push(...lines.actual);
      expected.push(...lines.expected);
      content.set(c, lines);
    }
    B.lastBlock = 3 * epoch;

    // Step 6 and criterion 1 (preconditions).
    const nonceAt89 = await nonceAt(network.archiveNode, x, 3 * epoch - 1);
    if (nonceAt89 > poison.nonce) console.log(`[CON-6 B] X's transactions mined from block ${poison.acceptedAt}:\n  ${(await B.minedFrom(x, poison.acceptedAt, 3 * epoch - 1)).join("\n  ")}`);
    expect(nonceAt89).toBeLessThanOrEqual(poison.nonce);
    const creators = await B.creators(epoch + 1, 2 * epoch - 1);
    expect(countIn(creators, x, epoch + 1, 2 * epoch - 1)).toBeGreaterThanOrEqual(1);
    expect(countIn(creators, y, epoch + 1, 2 * epoch - 1)).toBe(0);

    const window = await collectSignatures(B.archive, blockSigner, epoch, 2 * epoch - 1);
    const signBlocks: number[] = [];
    for (let s = epoch; s <= 2 * epoch - gap; s++) if (isSignBlock(s, signInterval)) signBlocks.push(s);
    const signersOf = (s: number) => window.signersByHash.get(window.hashes.get(s)!) ?? [];
    for (const v of [y, third]) {
      const signed = signBlocks.filter((s) => signersOf(s).includes(v));
      if (signed.length === 0) throw new Error(`setup: ${v} has no successful sign for a sign block in ${epoch}…${2 * epoch - gap} included by ${2 * epoch - 1}`);
    }

    expect(actual).toEqual(expected);
    // Criterion 3: X penalized for not signing although it created blocks; Y kept although it created none.
    expect(content.get(2 * epoch)!.penalties).toEqual([x]);
    expect(content.get(2 * epoch)!.validators).toContain(y);
    expect(content.get(2 * epoch)!.validators).not.toContain(x);
    // Criterion 4: X's penalty at 60 still applies at 90.
    expect(content.get(3 * epoch)!.penalties).toEqual([]);
    expect(content.get(3 * epoch)!.validators).toContain(y);
    expect(content.get(3 * epoch)!.validators).not.toContain(x);

    // Criterion 5: receipts agree with the block signer contract's storage, which vic-geth reads.
    const fromReceipts: string[] = [];
    const fromContract: string[] = [];
    for (const s of signBlocks) {
      const hash = window.hashes.get(s)!;
      const stored = (await B.archive.readContract({ address: blockSigner, abi: blockSignerAbi, functionName: "getSigners", args: [hash], blockNumber: BigInt(2 * epoch - 1) })).map((a) =>
        getAddress(a),
      );
      fromReceipts.push(`${s} ${sorted(signersOf(s)).join(",")}`);
      fromContract.push(`${s} ${sorted(stored).join(",")}`);
      expect(stored).not.toContain(x);
      expect(signersOf(s)).not.toContain(x);
    }
    expect(fromContract).toEqual(fromReceipts);
  });

  test("CON-6 B invariants held throughout", () => B.invariantsHeld());
});
