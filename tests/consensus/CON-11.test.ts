import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { type Address, type Hex, type PublicClient, type TransactionReceipt, encodeAbiParameters, getAddress, hexToBigInt, keccak256, numberToHex, pad, parseGwei, stringToHex } from "viem";
import { checkpointOf, isCheckpoint } from "../../src/chain/epoch.ts";
import { type PosvHeader, attestorIndicesFrom, penaltiesFrom, recoverAttestor, recoverCreator, validatorsFromExtra } from "../../src/chain/header.ts";
import { waitFor } from "../../src/chain/wait.ts";
import { getPosvHeader } from "../../src/client/blocks.ts";
import { publicClientFor } from "../../src/client/clients.ts";
import { getReward } from "../../src/client/posv.ts";
import { nonceAt, sendLegacy } from "../../src/client/txs.ts";
import { KEEP_NETWORK } from "../../src/config.ts";
import { blockSignerAbi } from "../../src/contracts/index.ts";
import { InvariantMonitor, saigonFundAt } from "../../src/invariants/index.ts";
import { type Network, startNetwork, waitForHeight } from "../../src/network/network.ts";
import { feeRecipientOf } from "../../src/oracle/fees.ts";
import { eip2028Active, forkActive, intrinsicGas } from "../../src/oracle/gas.ts";
import { expectedPairs, pairOffset } from "../../src/oracle/pairs.ts";
import { expectedReward, totalRewardAt } from "../../src/oracle/rewards.ts";
import { collectSignatures, isSigningTx } from "../../src/oracle/signatures.ts";
import { expectedNextValidators } from "../../src/oracle/validators.ts";
import { RpcError, rpc } from "../../src/rpc.ts";

setDefaultTimeout(20 * 60_000);

/** Traffic: data, gas limit, price, and value of every transaction A sends. */
const TRAFFIC_DATA: Hex = "0xdeadbeef";
const TRAFFIC_GAS = 30_000n;
const TRAFFIC_PRICE = parseGwei("1");
const TRAFFIC_VALUE = 1n;
/** Traffic runs until this many blocks after prometheusBlock (175 on the forks profile). */
const TRAFFIC_AFTER_PROMETHEUS = 5;
const SET_SECRET = "0x34d38600";
const SET_OPENING = "0xe11f5ba2";
const SIGN_EVENT_TOPIC = keccak256(stringToHex("Sign(address,uint256,bytes32)"));
const FORBIDDEN_LOG_LINES = ["BAD BLOCK", "invalid attestor", "penalties mismatch", "validators mismatch", "new attestors mismatch"];

let network: Network;
let monitor: InvariantMonitor;
let archive: PublicClient;
let lastBlock = 0;

const R: Address = getAddress(keccak256(stringToHex("con-11 recipient")).slice(0, 42));

/**
 * The traffic sender: one transaction every period / 2 seconds, on a timer, until the full node's head passes
 * prometheusBlock + TRAFFIC_AFTER_PROMETHEUS. A timer rather than one per head: a validator builds block n + 1 as soon as it imports block n
 * and adds nothing later, and the full node can see n later than that, so a per-head send can miss n + 1.
 */
class Traffic {
  readonly hashes = new Set<Hex>();
  readonly errors: string[] = [];
  firstHead?: number;
  private running = true;
  private loop?: Promise<void>;

  start(): this {
    this.loop = this.run();
    return this;
  }

  async stop(): Promise<void> {
    this.running = false;
    await this.loop;
  }

  private async run(): Promise<void> {
    const A = network.accounts.testAccounts[0]!;
    const intervalMs = (network.profile.posv.period * 1000) / 2;
    let nonce = await nonceAt(network.fullNode, A.address, "pending");
    let head = Number(await rpc<Hex>(network.fullNode.rpcUrl, "eth_blockNumber"));
    this.firstHead = head;
    let nextAt = Date.now();
    const until = Number(network.genesis.config.prometheusBlock) + TRAFFIC_AFTER_PROMETHEUS;
    if (!Number.isFinite(until)) throw new Error("setup: the forks profile has no prometheusBlock");
    while (this.running && head <= until) {
      try {
        this.hashes.add(await sendLegacy(network.fullNode, network.profile.chainId, A, { to: R, value: TRAFFIC_VALUE, data: TRAFFIC_DATA, gas: TRAFFIC_GAS, gasPrice: TRAFFIC_PRICE, nonce }));
        nonce++;
      } catch (err) {
        this.errors.push(`head ${head}: ${err instanceof Error ? err.message : err}`);
        nonce = await nonceAt(network.fullNode, A.address, "pending");
      }
      nextAt += intervalMs;
      await waitFor(async () => (!this.running || Date.now() >= nextAt ? true : undefined), {
        timeoutMs: intervalMs + 60_000,
        intervalMs: 20,
        what: "the next traffic send time",
      });
      head = Number(await rpc<Hex>(network.fullNode.rpcUrl, "eth_blockNumber"));
    }
  }
}

let traffic: Traffic;

beforeAll(async () => {
  network = await startNetwork("forks", { stopOnExit: !KEEP_NETWORK });
  monitor = new InvariantMonitor(network).start();
  archive = publicClientFor(network.archiveNode, network.profile.chainId);
  traffic = new Traffic().start();
});

afterAll(async () => {
  await traffic?.stop().catch(() => undefined);
  await monitor?.stop();
  if (!network) return;
  console.log(`[CON-11] node logs:\n${network.nodes.map((n) => `  ${n.name.padEnd(12)} ${n.logPath}`).join("\n")}`);
  if (KEEP_NETWORK) {
    console.log(`[CON-11] KEEP_NETWORK=1: network left running; stop it with \`bun run down\``);
    return;
  }
  await network.stop();
});

interface MinedTx {
  hash: Hex;
  from: Address;
  to: Address | null;
  input: Hex;
  gas: bigint;
  gasPrice: bigint;
  value: bigint;
  receipt: TransactionReceipt;
}

const canon = (value: unknown): string =>
  JSON.stringify(value, (_, v) => {
    if (typeof v === "bigint") return v.toString();
    if (v instanceof Map) return Object.fromEntries([...v.entries()].map(([k, x]) => [String(k), x]).sort(([a], [b]) => String(a).localeCompare(String(b))));
    if (v && typeof v === "object" && !Array.isArray(v)) return Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b)));
    return v;
  });

describe("consensus", () => {
  test("CON-11 every Viction fork switches its rule at its own block, mid-epoch", async () => {
    const { posv, chainId } = network.profile;
    const { viction } = network.genesis.config;
    const { epoch, gap } = posv;
    const cfg = network.genesis.config;
    const fork = (name: string) => {
      const n = cfg[name];
      if (typeof n !== "number") throw new Error(`setup: the forks profile has no ${name}`);
      return n;
    };
    const TIP2019 = fork("tip2019Block");
    const TIPSIGNING = fork("tipSigningBlock");
    const TIPRANDOMIZE = fork("tipRandomizeBlock");
    const TIPGASPRICE = fork("tipGasPriceBlock");
    const ISTANBUL = fork("istanbulBlock");
    const SAIGON = fork("saigonBlock");
    const ATLAS = fork("atlasBlock");
    const ATLAS_REFRESH = fork("atlasRefreshBlock");
    const PROMETHEUS = fork("prometheusBlock");
    const signInterval = viction.validatorSignInterval;
    const blockSigner = getAddress(viction.validatorBlockSignContract);
    const randomizer = getAddress(viction.randomizerContract);
    const N = network.validators.length;
    const A = network.accounts.testAccounts[0]!.address;
    const owner = network.accounts.owner.address;
    const validators = network.accounts.validators.map((v) => v.address);
    const END = 6 * epoch + signInterval;

    const fails: string[] = [];
    const fail = (m: string) => fails.push(m);

    // Steps 1-2.
    await waitForHeight(network, END, (END + 10) * posv.period * 1000 * 3);
    await traffic.stop();
    lastBlock = END;
    console.log(`[CON-11] traffic from head ${traffic.firstHead}: ${traffic.hashes.size} sent, ${traffic.errors.length} send errors`);
    if (traffic.errors.length > 0) console.log(`[CON-11] traffic send errors:\n  ${traffic.errors.join("\n  ")}`);

    // Step 3: every block 0..END from the archive node, with receipts and headers.
    const headers = new Map<number, PosvHeader>();
    const txsByBlock = new Map<number, MinedTx[]>();
    for (let n = 0; n <= END; n++) {
      headers.set(n, await getPosvHeader(archive, n));
      const block = await archive.getBlock({ blockNumber: BigInt(n), includeTransactions: true });
      const mined: MinedTx[] = [];
      for (const tx of block.transactions) {
        const receipt = await archive.getTransactionReceipt({ hash: tx.hash });
        mined.push({ hash: tx.hash, from: getAddress(tx.from), to: tx.to ? getAddress(tx.to) : null, input: tx.input, gas: tx.gas, gasPrice: tx.gasPrice ?? 0n, value: tx.value, receipt });
      }
      txsByBlock.set(n, mined);
    }
    const hashOf = (n: number) => headers.get(n)!.hash;
    const isTraffic = (t: MinedTx) => t.from === A && t.to === R;
    const trafficIn = (n: number) => txsByBlock.get(n)!.filter(isTraffic);
    const vic = (a: Address, n: number) => archive.getBalance({ address: a, blockNumber: BigInt(n) });
    const delta = async (a: Address, n: number) => (await vic(a, n)) - (await vic(a, n - 1));
    const setup = (blocks: number[], what: string) => {
      const empty = blocks.filter((n) => trafficIn(n).length === 0);
      if (empty.length > 0) throw new Error(`setup: blocks ${empty.join(", ")} hold no traffic transaction (${what})`);
    };
    setup([TIPGASPRICE, TIPGASPRICE + 1], "criterion 5");
    setup([ATLAS - 1, ATLAS, ATLAS_REFRESH - 1, ATLAS_REFRESH], "criterion 8");

    // Criterion 1: checkpoints, rewards, logs.
    const genesisAttestors = attestorIndicesFrom(headers.get(epoch)!.newAttestors);
    for (let c = epoch; c <= 6 * epoch; c += epoch) {
      const h = headers.get(c)!;
      const listed = validatorsFromExtra(h.extraData);
      const want = await expectedNextValidators(archive, network.genesis, c - gap);
      if (canon([...listed].sort()) !== canon([...want].sort())) fail(`criterion 1: checkpoint ${c} lists ${listed}, oracle ${want}`);
      const penalties = penaltiesFrom(h.penalties);
      if (penalties.length > 0) fail(`criterion 1/3: checkpoint ${c} penalizes ${penalties}`);
      const indices = attestorIndicesFrom(h.newAttestors);
      if (canon([...indices].sort((a, b) => a - b)) !== canon([...Array(N).keys()])) fail(`criterion 1: checkpoint ${c} NewAttestors ${indices} is not a permutation of 0..${N - 1}`);
      // Criterion 4: unchanged attestors.
      if (canon(indices) !== canon(genesisAttestors)) fail(`criterion 4: checkpoint ${c} NewAttestors ${indices}, checkpoint ${epoch} has ${genesisAttestors}`);
    }
    const oracleRewards = new Map<number, Awaited<ReturnType<typeof expectedReward>>>();
    for (let c = 2 * epoch; c <= 6 * epoch; c += epoch) {
      const want = await expectedReward(archive, network.genesis, c);
      oracleRewards.set(c, want);
      if (!want) {
        fail(`criterion 1: the oracle has no reward at checkpoint ${c}`);
        continue;
      }
      const got = await getReward(network.archiveNode.rpcUrl, "number", { number: c });
      if (canon(got.signers) !== canon(want.signers)) fail(`criterion 1: posv_getRewardByNumber(${c}).signers ${canon(got.signers)}, oracle ${canon(want.signers)}`);
      if (canon(got.rewards) !== canon(want.rewards)) fail(`criterion 1: posv_getRewardByNumber(${c}).rewards ${canon(got.rewards)}, oracle ${canon(want.rewards)}`);
    }
    for (const node of network.nodes) {
      const log = await Bun.file(node.logPath).text();
      for (const line of FORBIDDEN_LOG_LINES) if (log.includes(line)) fail(`criterion 1: ${node.name} logged "${line}"`);
    }

    // Criterion 2: TIP2019.
    const { signersByHash, entries } = await collectSignatures(archive, blockSigner, 1, END);
    for (let n = 1; n < TIP2019; n++) if (!(signersByHash.get(hashOf(n))?.length)) fail(`criterion 2: block ${n} (before TIP2019) has no successful sign transaction`);
    const signTxs: (MinedTx & { block: number; signedNumber: number })[] = [];
    for (const [n, txs] of txsByBlock) for (const t of txs) if (isSigningTx(t, blockSigner)) signTxs.push({ ...t, block: n, signedNumber: Number(hexToBigInt(`0x${t.input.slice(10, 74)}`)) });
    for (const t of signTxs) if (t.signedNumber >= TIP2019 && t.signedNumber % signInterval !== 0) fail(`criterion 2: ${t.hash} in block ${t.block} signs block ${t.signedNumber}`);
    const reward60 = oracleRewards.get(2 * epoch);
    if (!reward60 || ![...reward60.signers.values()].some((s) => s.sign > epoch / signInterval)) {
      fail(`criterion 2: the oracle counts no more than ${epoch / signInterval} signatures for any validator at checkpoint ${2 * epoch}: ${canon(reward60?.signers)}`);
    }

    // Criterion 3: TIPSigning.
    const genesisCode = network.genesis.alloc[blockSigner]?.code;
    const slot2 = (n: number) => archive.getStorageAt({ address: blockSigner, slot: numberToHex(2, { size: 32 }), blockNumber: BigInt(n) });
    const codeAt = async (n: number) => (await archive.getCode({ address: blockSigner, blockNumber: BigInt(n) })) ?? "0x";
    if ((await codeAt(TIPSIGNING - 1)) !== genesisCode) fail(`criterion 3: block signer code at ${TIPSIGNING - 1} is not the genesis code`);
    if (hexToBigInt((await slot2(TIPSIGNING - 1)) ?? "0x0") !== BigInt(epoch)) fail(`criterion 3: block signer slot 2 at ${TIPSIGNING - 1} is ${await slot2(TIPSIGNING - 1)}`);
    const after = { code: await codeAt(TIPSIGNING), slot2: hexToBigInt((await slot2(TIPSIGNING)) ?? "0x0"), balance: await vic(blockSigner, TIPSIGNING), nonce: await archive.getTransactionCount({ address: blockSigner, blockNumber: BigInt(TIPSIGNING) }) };
    if (canon(after) !== canon({ code: "0x", slot2: 0n, balance: 0n, nonce: 0 })) fail(`criterion 3: block signer at ${TIPSIGNING}: ${canon(after)}`);
    let before = 0;
    let since = 0;
    for (const t of signTxs) {
      const logs = t.receipt.logs.filter((l) => getAddress(l.address) === blockSigner);
      if (t.block < TIPSIGNING) {
        if (t.receipt.status !== "success") continue;
        before++;
        const data = encodeAbiParameters([{ type: "address" }, { type: "uint256" }, { type: "bytes32" }], [t.from, BigInt(t.signedNumber), `0x${t.input.slice(-64)}`]);
        if (t.receipt.gasUsed === 0n || logs.length !== 1 || logs[0]!.topics.length !== 1 || logs[0]!.topics[0] !== SIGN_EVENT_TOPIC || logs[0]!.data !== data) {
          fail(`criterion 3: sign ${t.hash} in block ${t.block} (before TIPSigning): gasUsed ${t.receipt.gasUsed}, logs ${canon(logs.map((l) => ({ topics: l.topics, data: l.data })))}`);
        }
      } else {
        since++;
        if (t.receipt.status !== "success" || t.receipt.gasUsed !== 0n || logs.length !== 1 || logs[0]!.topics.length !== 0 || logs[0]!.data !== "0x") {
          fail(`criterion 3: sign ${t.hash} in block ${t.block} (from TIPSigning): status ${t.receipt.status}, gasUsed ${t.receipt.gasUsed}, logs ${canon(logs.map((l) => ({ topics: l.topics, data: l.data })))}`);
        }
      }
    }
    if (before === 0 || since === 0) fail(`criterion 3: coverage: ${before} successful sign transactions before TIPSigning, ${since} from it on`);
    for (let b = epoch + 1; b <= 2 * epoch; b++) {
      if (b >= TIP2019 && b % signInterval !== 0) continue;
      const want = entries.filter((e) => e.includedIn < TIPSIGNING && e.signed === hashOf(b)).map((e) => e.signer);
      const got = await archive.readContract({ address: blockSigner, abi: blockSignerAbi, functionName: "getSigners", args: [hashOf(b)], blockNumber: BigInt(TIPSIGNING - 1) });
      if (canon(got.map((x) => getAddress(x))) !== canon(want)) fail(`criterion 3: getSigners(hash(${b})) at ${TIPSIGNING - 1} is ${got}, sign transactions give ${want}`);
    }

    // Criterion 4: TIPRandomize.
    const randomizeTxs = [...txsByBlock].flatMap(([n, txs]) => txs.filter((t) => t.to === randomizer).map((t) => ({ ...t, block: n })));
    for (const t of randomizeTxs) {
      if (t.block < TIPRANDOMIZE) fail(`criterion 4: randomize transaction ${t.hash} in block ${t.block}, before TIPRandomize`);
      else if (t.gasPrice !== 0n || t.receipt.status !== "reverted") fail(`criterion 4: randomize transaction ${t.hash} in block ${t.block}: price ${t.gasPrice}, status ${t.receipt.status}`);
    }
    for (let e = 3; e <= 6; e++) {
      for (const v of validators) {
        const mine = randomizeTxs.filter((t) => t.from === v && t.block > (e - 1) * epoch && t.block <= e * epoch);
        for (const selector of [SET_SECRET, SET_OPENING]) if (!mine.some((t) => t.input.startsWith(selector))) fail(`criterion 4: ${v} sent no ${selector} in epoch ${e}`);
      }
    }
    let differBefore = 0;
    let differAfter = 0;
    for (let n = epoch + 1; n <= END; n++) {
      const cp = headers.get(checkpointOf(n, epoch))!;
      const list = validatorsFromExtra(cp.extraData);
      const indices = attestorIndicesFrom(cp.newAttestors);
      const header = headers.get(n)!;
      const creator = await recoverCreator(header);
      const active = forkActive(TIPRANDOMIZE, n);
      const want = expectedPairs(list, indices, n, epoch, active).get(creator);
      const got = await recoverAttestor(header);
      if (got !== want) fail(`criterion 4: block ${n} (creator ${creator}) attested by ${got}, oracle ${want} (TIPRandomize ${active})`);
      if (n > 2 * epoch && n <= 3 * epoch && expectedPairs(list, indices, n, epoch, false).get(creator) !== expectedPairs(list, indices, n, epoch, true).get(creator)) {
        if (active) differAfter++;
        else differBefore++;
      }
    }
    if (differBefore === 0 || differAfter === 0) fail(`criterion 4: in blocks ${2 * epoch + 1}-${3 * epoch}, ${differBefore} blocks before and ${differAfter} from TIPRandomize where the two offset rules differ`);
    for (const n of [TIPRANDOMIZE - 1, TIPRANDOMIZE]) {
      const dbg = await rpc<{ offset: number }>(network.archiveNode.rpcUrl, "posvdebug_getValidatorPairsByNumber", [numberToHex(n)]);
      const want = pairOffset(n, epoch, N, forkActive(TIPRANDOMIZE, n));
      if (dbg.offset !== want) fail(`criterion 4: posvdebug_getValidatorPairsByNumber(${n}).offset ${dbg.offset}, oracle ${want}`);
    }

    // Criterion 5: TIPGasPrice.
    for (let n = TIPGASPRICE - 10; n <= TIPGASPRICE + 10; n++) {
      if (isCheckpoint(n, epoch) || trafficIn(n).length === 0) continue;
      const creator = await recoverCreator(headers.get(n)!);
      const fees = txsByBlock.get(n)!.reduce((s, t) => s + t.receipt.gasUsed * t.gasPrice, 0n);
      const recipient = await feeRecipientOf(archive, network.genesis, n);
      const wantRecipient = n <= TIPGASPRICE ? creator : owner;
      if (recipient !== wantRecipient) fail(`criterion 5: block ${n} fee recipient oracle ${recipient}, rule ${wantRecipient}`);
      const got = { creator: await delta(creator, n), owner: await delta(owner, n), others: await Promise.all(validators.filter((v) => v !== creator).map((v) => delta(v, n))) };
      const want = { creator: n <= TIPGASPRICE ? fees : 0n, owner: n <= TIPGASPRICE ? 0n : fees, others: validators.filter((v) => v !== creator).map(() => 0n) };
      if (canon(got) !== canon(want)) fail(`criterion 5: block ${n} balance changes ${canon(got)}, expected ${canon(want)}`);
    }

    // Criterion 6: Constantinople, Petersburg, Istanbul.
    const probe = async (data: Hex, n: number) => {
      try {
        return await rpc<Hex>(network.archiveNode.rpcUrl, "eth_call", [{ data, gas: numberToHex(100_000) }, numberToHex(n)]);
      } catch (err) {
        if (err instanceof RpcError) return `error: ${err.message}`;
        throw err;
      }
    };
    for (const [label, code, want] of [
      ["SHL", "0x600160011b60005260206000f3", pad("0x02", { size: 32 })],
      ["CHAINID", "0x4660005260206000f3", numberToHex(chainId, { size: 32 })],
    ] as const) {
      const pre = await probe(code, ISTANBUL - 1);
      const post = await probe(code, ISTANBUL);
      if (!pre.startsWith("error:") || !pre.includes("invalid opcode")) fail(`criterion 6: ${label} at ${ISTANBUL - 1} returned ${pre}`);
      if (post !== want) fail(`criterion 6: ${label} at ${ISTANBUL} returned ${post}, want ${want}`);
    }

    // Criteria 6 and 9: traffic gas.
    let preProm = 0;
    let postProm = 0;
    for (const [n, txs] of txsByBlock) {
      for (const t of txs.filter(isTraffic)) {
        const want = intrinsicGas(TRAFFIC_DATA, false, eip2028Active(network.genesis, n));
        if (t.receipt.gasUsed !== want) fail(`criterion 6/9: traffic ${t.hash} in block ${n} used ${t.receipt.gasUsed} gas, oracle ${want}`);
        if (n < PROMETHEUS) preProm++;
        else postProm++;
      }
    }
    if (eip2028Active(network.genesis, PROMETHEUS - 1) || !eip2028Active(network.genesis, PROMETHEUS)) fail(`criterion 9: eip2028Active does not switch at ${PROMETHEUS}`);
    if (preProm === 0 || postProm === 0) fail(`criterion 9: ${preProm} traffic transactions before Prometheus, ${postProm} from it on`);
    for (const n of [PROMETHEUS - 1, PROMETHEUS]) {
      const got = hexToBigInt(await rpc<Hex>(network.archiveNode.rpcUrl, "eth_estimateGas", [{ from: A, to: R, value: numberToHex(TRAFFIC_VALUE), data: TRAFFIC_DATA }, numberToHex(n)]));
      const want = intrinsicGas(TRAFFIC_DATA, false, eip2028Active(network.genesis, n));
      if (got !== want) fail(`criterion 9: eth_estimateGas at ${n} is ${got}, oracle ${want}`);
    }

    // Criterion 7: Saigon.
    const fundAddress = viction.saigonFundAddress as Address | undefined;
    if (!fundAddress || viction.saigonFundAmount === undefined) fail("criterion 7: the chain config has no saigonFundAddress or saigonFundAmount");
    else {
      for (const n of [SAIGON - 1, SAIGON, SAIGON + 1]) {
        const got = await delta(getAddress(fundAddress), n);
        const want = n === SAIGON ? BigInt(String(viction.saigonFundAmount)) : 0n;
        if (got !== want || saigonFundAt(network.genesis, n) !== want) fail(`criterion 7: saigon fund address changed by ${got} at ${n}, want ${want} (oracle ${saigonFundAt(network.genesis, n)})`);
      }
    }
    const base = BigInt(viction.rewardPerEpoch);
    const saigonExtra = BigInt(String(viction.saigonRewardPerEpoch ?? 0));
    for (const [c, want] of [[4 * epoch, base], [5 * epoch, base + saigonExtra], [6 * epoch, base + saigonExtra]] as const) {
      if (totalRewardAt(network.genesis, c) !== want) fail(`criterion 7: oracle total reward at ${c} is ${totalRewardAt(network.genesis, c)}, want ${want}`);
    }

    // Criterion 8: Atlas and AtlasRefresh.
    type DebugValidators = { sortType: string; sortedCandidates: { address: string }[]; validators: { address: string }[] };
    const dbgBefore = await rpc<DebugValidators>(network.archiveNode.rpcUrl, "posvdebug_getValidators", [numberToHex(ATLAS - 1)]);
    const dbgAt = await rpc<DebugValidators>(network.archiveNode.rpcUrl, "posvdebug_getValidators", [numberToHex(ATLAS)]);
    if (dbgBefore.sortType !== "legacy" || dbgAt.sortType !== "stable") fail(`criterion 8: sortType ${dbgBefore.sortType} at ${ATLAS - 1}, ${dbgAt.sortType} at ${ATLAS}`);
    const lists = (d: DebugValidators) => canon({ sorted: d.sortedCandidates.map((c) => getAddress(c.address)), validators: d.validators.map((v) => getAddress(v.address)) });
    if (lists(dbgBefore) !== lists(dbgAt)) fail(`criterion 8: posvdebug_getValidators lists differ: ${lists(dbgBefore)} vs ${lists(dbgAt)}`);
    for (let n = ATLAS - 10; n <= ATLAS_REFRESH + 10; n++) {
      const mine = trafficIn(n);
      if (mine.length === 0) continue;
      const noRefund = n >= ATLAS && n < ATLAS_REFRESH;
      const wantA = -mine.reduce((s, t) => s + t.value + (noRefund ? t.gas : t.receipt.gasUsed) * t.gasPrice, 0n);
      const gotA = await delta(A, n);
      if (gotA !== wantA) fail(`criterion 8: A changed by ${gotA} at block ${n}, want ${wantA} (no-refund ${noRefund})`);
      const recipient = await feeRecipientOf(archive, network.genesis, n);
      const fees = txsByBlock.get(n)!.reduce((s, t) => s + t.receipt.gasUsed * t.gasPrice, 0n);
      const rewardTo = isCheckpoint(n, epoch) && recipient ? (oracleRewards.get(n)?.stakeholders.get(recipient) ?? 0n) : 0n;
      const gotRecipient = recipient ? await delta(recipient, n) : undefined;
      if (gotRecipient !== fees + rewardTo) fail(`criterion 8: fee recipient ${recipient} changed by ${gotRecipient} at block ${n}, want ${fees + rewardTo}`);
    }
    const supplyAt = async (n: number) => {
      const dump = await rpc<{ accounts: Record<string, { balance: string }> }>(network.archiveNode.rpcUrl, "debug_dumpBlock", [numberToHex(n)]);
      return Object.values(dump.accounts).reduce((s, a) => s + BigInt(a.balance), 0n);
    };
    let burnedTotal = 0n;
    for (let n = ATLAS; n < ATLAS_REFRESH; n++) {
      const burned = txsByBlock.get(n)!.filter((t) => t.gasPrice > 0n).reduce((s, t) => s + (t.gas - t.receipt.gasUsed) * t.gasPrice, 0n);
      burnedTotal += burned;
      const reward = isCheckpoint(n, epoch) ? [...(oracleRewards.get(n)?.stakeholders.values() ?? [])].reduce((s, x) => s + x, 0n) : 0n;
      const got = (await supplyAt(n)) - (await supplyAt(n - 1));
      if (got !== reward + saigonFundAt(network.genesis, n) - burned) fail(`criterion 8: supply changed by ${got} at block ${n}, want reward ${reward} - burned ${burned}`);
    }
    if (burnedTotal === 0n) fail(`criterion 8: no gas burned in blocks ${ATLAS}-${ATLAS_REFRESH - 1}`);

    expect(fails).toEqual([]);
  });

  test("invariants held throughout", async () => {
    expect(lastBlock).toBeGreaterThan(0);
    await waitFor(async () => (monitor.checkedUpTo >= lastBlock ? true : undefined), {
      timeoutMs: 120_000,
      what: `the invariant monitor to check block ${lastBlock} (checked up to ${monitor.checkedUpTo})`,
    });
    monitor.assertClean();
  });
});
