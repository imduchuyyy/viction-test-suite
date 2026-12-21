import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { type Address, type Hex, type PublicClient, bytesToHex, decodeFunctionData, getAddress, numberToHex, zeroHash } from "viem";
import { checkpointOf, isRandomizeCommitPhase, isRandomizeRevealPhase } from "../../src/chain/epoch.ts";
import { attestorIndicesFrom, recoverAttestor, recoverCreator } from "../../src/chain/header.ts";
import { waitFor } from "../../src/chain/wait.ts";
import { getPosvHeader } from "../../src/client/blocks.ts";
import { publicClientFor } from "../../src/client/clients.ts";
import { KEEP_NETWORK } from "../../src/config.ts";
import { randomizeAbi } from "../../src/contracts/index.ts";
import { encryptRandomize } from "../../src/contracts/randomize.ts";
import { InvariantMonitor } from "../../src/invariants/index.ts";
import { type Network, runningNodes, startNetwork, waitForHeight } from "../../src/network/network.ts";
import { expectedPairs, pairOffset } from "../../src/oracle/pairs.ts";
import { type ExpectedAttestors, decryptRandomize, expectedAttestors, readRandomize } from "../../src/oracle/randomize.ts";
import { rpc } from "../../src/rpc.ts";

setDefaultTimeout(15 * 60_000);

const ascii = (s: string) => new TextEncoder().encode(s);
const canon = (pairs: Record<string, string> | Map<Address, Address>) =>
  JSON.stringify(Object.entries(pairs instanceof Map ? Object.fromEntries(pairs) : pairs).map(([k, v]) => [getAddress(k), getAddress(v)]).sort());

/** One case's network, its monitor, and clients on the full and archive nodes. */
class Case {
  network!: Network;
  monitor!: InvariantMonitor;
  full!: PublicClient;
  archive!: PublicClient;
  /** Highest block the case's assertions read; the invariant test waits for the monitor to pass it. */
  lastBlock = 0;
  /** Oracle attestors by checkpoint, filled by the case's first test. */
  readonly oracle = new Map<number, ExpectedAttestors>();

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

  /**
   * Checkpoint `c` on every running node: one hash, and NewAttestors equal to the oracle's indices. Records the
   * oracle in `this.oracle` and returns lines for one comparison.
   */
  async checkpoint(c: number): Promise<{ actual: string[]; expected: string[]; oracle: ExpectedAttestors }> {
    const hashes = await Promise.all(
      runningNodes(this.network).map(async (node) => `${node.name} ${(await rpc<{ hash: Hex }>(node.rpcUrl, "eth_getBlockByNumber", [numberToHex(c), false])).hash}`),
    );
    const header = await getPosvHeader(this.full, c);
    const oracle = await expectedAttestors(this.archive, this.network.genesis, c);
    this.oracle.set(c, oracle);
    const reference = hashes[0]!.split(" ")[1];
    console.log(`[${this.tag}] checkpoint ${c}: numbers [${oracle.numbers.join(", ")}], seed ${oracle.seed}, oracle [${oracle.indices}], header [${attestorIndicesFrom(header.newAttestors)}]`);
    return {
      actual: [`${c} attestors ${attestorIndicesFrom(header.newAttestors).join(",")}`, ...hashes.map((h) => `${c} hash ${h}`)],
      expected: [`${c} attestors ${oracle.indices.join(",")}`, ...hashes.map((h) => `${c} hash ${h.split(" ")[0]} ${reference}`)],
      oracle,
    };
  }

  /**
   * Criterion 3: every block `from`..`to` is attested by the oracle's pair of its creator, from the oracle of the
   * checkpoint that governs it. Returns mismatches and the self-attested blocks.
   */
  async attestors(from: number, to: number): Promise<{ mismatches: string[]; selfAttested: number[] }> {
    const { epoch } = this.network.profile.posv;
    const mismatches: string[] = [];
    const selfAttested: number[] = [];
    for (let n = from; n <= to; n++) {
      const oracle = this.oracle.get(checkpointOf(n, epoch));
      if (!oracle) throw new Error(`no oracle for checkpoint ${checkpointOf(n, epoch)}`);
      const header = await getPosvHeader(this.full, n);
      const creator = await recoverCreator(header);
      const attestor = await recoverAttestor(header);
      const want = expectedPairs(oracle.validators, oracle.indices, n, epoch).get(creator);
      if (attestor !== want) mismatches.push(`block ${n}: creator ${creator} attested by ${attestor}, oracle pair ${want}`);
      if (attestor === creator) selfAttested.push(n);
    }
    return { mismatches, selfAttested };
  }

  /**
   * Criterion 4: the six pairs methods on the full node, at the checkpoint and one block at each offset of every
   * epoch whose oracle is known. Returns mismatches.
   */
  async pairsMethods(): Promise<string[]> {
    const { epoch } = this.network.profile.posv;
    const url = this.network.fullNode.rpcUrl;
    const mismatches: string[] = [];
    for (const [c, oracle] of this.oracle) {
      const n = oracle.validators.length;
      const cpHash = (await getPosvHeader(this.full, c)).hash;
      for (const b of [c, c + 1, c + n + 1, c + 2 * n + 1]) {
        if (checkpointOf(b, epoch) !== c) continue;
        const hash = (await getPosvHeader(this.full, b)).hash;
        const want = expectedPairs(oracle.validators, oracle.indices, b, epoch);
        const calls: [string, unknown[]][] = [
          ["ByNumber", [numberToHex(b)]],
          ["ByHash", [hash]],
          ["ByHashOrNumber", [{ blockNumber: numberToHex(b) }]],
        ];
        for (const [suffix, params] of calls) {
          const got = await rpc<Record<string, string>>(url, `posv_getValidatorPairs${suffix}`, params);
          if (canon(got) !== canon(want)) mismatches.push(`posv_getValidatorPairs${suffix}(${b}): ${canon(got)}, oracle ${canon(want)}`);
          const dbg = await rpc<{ checkpointNumber: number; checkpointHash: Hex; offset: number; pairs: Record<string, string> }>(url, `posvdebug_getValidatorPairs${suffix}`, params);
          const offset = pairOffset(b, epoch, n);
          if (dbg.checkpointNumber !== c || dbg.checkpointHash !== cpHash || dbg.offset !== offset || canon(dbg.pairs) !== canon(want)) {
            mismatches.push(`posvdebug_getValidatorPairs${suffix}(${b}): ${JSON.stringify(dbg)}, oracle checkpoint ${c} ${cpHash} offset ${offset} pairs ${canon(want)}`);
          }
        }
      }
    }
    return mismatches;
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

describe("consensus: CON-7 planted randomize values", () => {
  const P = new Case("CON-7 planted", "randomize-planted");
  beforeAll(() => P.start());
  afterAll(() => P.stop());

  test("CON-7 planted NewAttestors, block attestors, and the pairs methods follow the planted secrets and openings", async () => {
    const { network } = P;
    const { epoch } = network.profile.posv;
    const validators = network.accounts.validators.map((v) => v.address);

    // The planted values, as the generator encrypts them.
    const planted = new Map<Address, { secrets: Hex[]; opening: Hex }>();
    for (const f of network.profile.randomizeSecrets ?? []) {
      const encrypted = (f.encrypt?.plaintexts ?? []).map((t) => encryptRandomize(ascii(f.encrypt!.key), t, ascii(f.encrypt!.iv)));
      planted.set(validators[f.validator]!, { secrets: [...f.secrets, ...encrypted], opening: f.opening === undefined ? zeroHash : bytesToHex(ascii(f.opening)) });
    }
    expect([...planted.keys()].sort()).toEqual([...validators].sort());
    const stateLines = async (block: number) =>
      Promise.all(validators.map(async (v) => `${block} ${v} ${JSON.stringify(await readRandomize(P.archive, network.genesis, v, block))}`));
    const plantedLines = (block: number) => validators.map((v) => `${block} ${v} ${JSON.stringify(planted.get(v))}`);

    // Step 1 and criterion 1 at block 0.
    expect(await stateLines(0)).toEqual(plantedLines(0));

    // Steps 2-3 and criteria 1-2.
    await waitForHeight(network, 3 * epoch);
    P.lastBlock = 3 * epoch;
    const actual: string[] = [];
    const expected: string[] = [];
    for (const c of [epoch, 2 * epoch]) {
      expect(await stateLines(c - 1)).toEqual(plantedLines(c - 1));
      const lines = await P.checkpoint(c);
      actual.push(...lines.actual);
      expected.push(...lines.expected);
      // The oracle lists validators in checkpoint extraData order; the planted numbers are per genesis validator.
      expect(lines.oracle.validators.map((v, i) => `${v} ${lines.oracle.numbers[i]}`).sort()).toEqual(validators.map((v, i) => `${v} ${[7n, 5n, 0n][i]}`).sort());
      expect(lines.oracle.seed).toBe(12n);
      expect(lines.oracle.indices).toEqual([2, 0, 1]);
    }
    expect(actual).toEqual(expected);

    // Step 4 and criterion 3.
    const { mismatches, selfAttested } = await P.attestors(epoch + 1, 3 * epoch - 1);
    expect(mismatches).toEqual([]);
    console.log(`[CON-7 planted] self-attested blocks: ${selfAttested.join(", ")}`);
    expect(selfAttested.length).toBeGreaterThan(0);

    // Step 5 and criterion 4.
    expect(await P.pairsMethods()).toEqual([]);
  });

  test("CON-7 planted invariants held throughout", () => P.invariantsHeld());
});

describe("consensus: CON-7 commit and reveal with the randomize windows set to the epoch", () => {
  const W = new Case("CON-7 windows", "randomize-windows");
  beforeAll(() => W.start());
  afterAll(() => W.stop());

  /** A randomize transaction mined in the run, with its receipt status and decoded argument. */
  interface RandomizeTx {
    block: number;
    sender: Address;
    nonce: number;
    hash: Hex;
    fn: string;
    status: "success" | "reverted";
    /** setSecret's array or setOpening's word, for comparison with the contract state. */
    arg: string;
  }
  let randomizeTxs: RandomizeTx[] = [];
  const checkpoints: number[] = [];

  test("CON-7 windows 2a NewAttestors follow the committed and revealed values, and blocks are attested by their pairs", async () => {
    const { network } = W;
    const { epoch } = network.profile.posv;
    const randomizer = getAddress(network.genesis.config.viction.randomizerContract);
    const last = 5 * epoch - 1;

    // Step 1.
    await waitForHeight(network, 5 * epoch);
    W.lastBlock = 5 * epoch;

    // Step 2: randomize transactions and their receipts, from the archive node.
    randomizeTxs = [];
    for (let n = 1; n <= last; n++) {
      const block = await W.archive.getBlock({ blockNumber: BigInt(n), includeTransactions: true });
      for (const tx of block.transactions) {
        if (!tx.to || getAddress(tx.to) !== randomizer) continue;
        const receipt = await W.archive.getTransactionReceipt({ hash: tx.hash });
        let fn = "unknown";
        let arg = "";
        try {
          const call = decodeFunctionData({ abi: randomizeAbi, data: tx.input });
          fn = call.functionName;
          arg = JSON.stringify(call.args?.[0]);
        } catch {
          // Not a randomize call: reported by test 2b as an unexpected transaction.
        }
        randomizeTxs.push({ block: n, sender: getAddress(tx.from), nonce: tx.nonce, hash: tx.hash, fn, status: receipt.status, arg });
      }
    }

    // Criterion 1.
    const actual: string[] = [];
    const expected: string[] = [];
    for (let c = epoch; c <= 4 * epoch; c += epoch) {
      checkpoints.push(c);
      const lines = await W.checkpoint(c);
      actual.push(...lines.actual);
      expected.push(...lines.expected);
    }
    // Criterion 4 (recorded): the permutations.
    console.log(`[CON-7 windows] permutations: ${checkpoints.map((c) => `${c}: [${W.oracle.get(c)!.indices}]`).join("; ")}`);
    // The pairs of blocks 121 … 149 come from checkpoint 120's NewAttestors, already in the oracle map.

    // Criterion 3 (coverage): one epoch where every listed validator's number came from this epoch's
    // successful setSecret and setOpening, and decrypts to an integer in [0, epoch).
    const gaps: string[] = [];
    let covered = 0;
    for (const c of checkpoints) {
      const oracle = W.oracle.get(c)!;
      const missing: string[] = [];
      oracle.validators.forEach((v, i) => {
        const mine = randomizeTxs.filter((t) => t.sender === v && t.status === "success" && t.block > c - epoch && t.block < c);
        const secret = mine.find((t) => t.fn === "setSecret" && t.arg === JSON.stringify(oracle.secrets[i]));
        const opening = mine.find((t) => t.fn === "setOpening" && t.arg === JSON.stringify(oracle.openings[i]));
        const number = decryptRandomize(oracle.secrets[i]!, oracle.openings[i]!);
        if (!secret || !opening || number < 0n || number >= BigInt(epoch)) {
          missing.push(`${v} (setSecret ${secret ? "ok" : "missing"}, setOpening ${opening ? "ok" : "missing"}, number ${number})`);
        }
      });
      if (missing.length === 0) covered++;
      else gaps.push(`epoch ending at ${c}: ${missing.join("; ")}`);
    }
    if (covered === 0) throw new Error(`setup: no epoch exercised commit and reveal for every validator:\n  ${gaps.join("\n  ")}`);
    console.log(`[CON-7 windows] ${covered} of ${checkpoints.length} epochs fully committed and revealed${gaps.length ? `; others:\n  ${gaps.join("\n  ")}` : ""}`);

    expect(actual).toEqual(expected);

    // Criterion 2: planted criteria 3 and 4 for blocks 31 … 149.
    const { mismatches, selfAttested } = await W.attestors(epoch + 1, last);
    expect(mismatches).toEqual([]);
    expect(selfAttested.length).toBeGreaterThan(0);
    expect(await W.pairsMethods()).toEqual([]);
  });

  test("CON-7 windows 2b every validator commits and reveals exactly once per epoch, in its phase", async () => {
    const { network } = W;
    const { epoch } = network.profile.posv;
    const { viction } = network.genesis.config;
    const commit = Number(viction.randomizerCommitNthBlock);
    const reveal = Number(viction.randomizerRevealNthBlock);
    const finale = Number(viction.randomizerFinaleNthBlock);
    if (checkpoints.length === 0) throw new Error("test 2a did not collect the run's randomize transactions");

    const failures: string[] = [];
    const describeTxs = (txs: RandomizeTx[]) => txs.map((t) => `${t.fn} nonce ${t.nonce} block ${t.block} ${t.status}`).join(", ") || "none";
    for (const c of checkpoints) {
      const listed = c - epoch === 0 ? network.accounts.validators.map((v) => v.address) : W.oracle.get(c - epoch)!.validators;
      const inEpoch = randomizeTxs.filter((t) => t.block > c - epoch && t.block < c);
      // Criterion 6 (no randomize transaction reverts) also covers one mined in checkpoint c itself.
      for (const t of randomizeTxs.filter((x) => x.block > c - epoch && x.block <= c)) if (t.status !== "success") failures.push(`epoch ending at ${c}: ${t.sender} ${t.fn} nonce ${t.nonce} in block ${t.block} reverted`);
      for (const v of listed) {
        const mine = inEpoch.filter((t) => t.sender === v);
        const okSecret = mine.filter((t) => t.fn === "setSecret" && t.status === "success" && isRandomizeCommitPhase(t.block, epoch, commit, reveal));
        const okOpening = mine.filter((t) => t.fn === "setOpening" && t.status === "success" && isRandomizeRevealPhase(t.block, epoch, reveal, finale));
        if (okSecret.length !== 1 || okOpening.length !== 1) failures.push(`epoch ending at ${c}: ${v} has ${okSecret.length} setSecret and ${okOpening.length} setOpening in phase; its randomize transactions: ${describeTxs(mine)}`);
      }
    }
    expect(failures).toEqual([]);
  });

  test("CON-7 windows invariants held throughout", () => W.invariantsHeld());
});
