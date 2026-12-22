import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { resolve } from "node:path";
import { type Address, type Hex, type PublicClient, getAddress, keccak256, numberToHex, parseEther, stringToHex, toRlp, zeroAddress } from "viem";
import { checkpointOf } from "../../src/chain/epoch.ts";
import { attestorIndicesFrom, recoverCreator, validatorsFromExtra } from "../../src/chain/header.ts";
import { waitFor } from "../../src/chain/wait.ts";
import { getPosvHeader } from "../../src/client/blocks.ts";
import { publicClientFor } from "../../src/client/clients.ts";
import { KEEP_NETWORK } from "../../src/config.ts";
import { InvariantMonitor } from "../../src/invariants/index.ts";
import { type Network, startNetwork, waitForHeight } from "../../src/network/network.ts";
import { FinalityOracle, signedBlockOf } from "../../src/oracle/finality.ts";
import { expectedPairs, pairOffset } from "../../src/oracle/pairs.ts";
import { expectedReward } from "../../src/oracle/rewards.ts";
import { expectedBlockSigners } from "../../src/oracle/signers.ts";
import { rankNextValidators, rankingMismatch } from "../../src/oracle/validators.ts";
import { RpcError, rpc } from "../../src/rpc.ts";

setDefaultTimeout(15 * 60_000);

let network: Network;
let monitor: InvariantMonitor;
let full: PublicClient;
let archive: PublicClient;
let lastBlock = 0;

beforeAll(async () => {
  network = await startNetwork("default", { stopOnExit: !KEEP_NETWORK });
  monitor = new InvariantMonitor(network).start();
  full = publicClientFor(network.fullNode, network.profile.chainId);
  archive = publicClientFor(network.archiveNode, network.profile.chainId);
});

afterAll(async () => {
  await monitor?.stop();
  if (!network) return;
  console.log(`[RPC-1] node logs:\n${network.nodes.map((n) => `  ${n.name.padEnd(12)} ${n.logPath}`).join("\n")}`);
  if (KEEP_NETWORK) {
    console.log(`[RPC-1] KEEP_NETWORK=1: network left running; stop it with \`bun run down\``);
    return;
  }
  await network.stop();
});

/** JSON with object keys sorted at every level, bigints and big-number strings as decimal strings. */
function canon(x: unknown): string {
  const sort = (v: unknown): unknown =>
    typeof v === "bigint"
      ? v.toString()
      : Array.isArray(v)
        ? v.map(sort)
        : v && typeof v === "object"
          ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sort((v as Record<string, unknown>)[k])]))
          : v;
  return JSON.stringify(sort(x));
}

const addr = (a: string) => getAddress(a);
const big = (v: unknown) => BigInt(String(v));
const lowerSort = (xs: Address[]) => [...xs].sort((a, b) => (a.toLowerCase() < b.toLowerCase() ? -1 : 1));

/** RPC method names of the posv / posvdebug services, read from the vic-geth source of the built commit. */
async function registeredMethods(): Promise<string[]> {
  const { vicGethPath, commit, dirty } = network.build;
  const head = (await Bun.$`git -C ${vicGethPath} rev-parse HEAD`.text()).trim();
  if (head !== commit || dirty) throw new Error(`setup: ${vicGethPath} is at ${head} (dirty ${dirty}), the binaries at ${commit}; cannot list the built methods`);
  const methods: string[] = [];
  const scan = async (file: string, receiver: string, ns: string) => {
    const src = await Bun.file(resolve(vicGethPath, file)).text();
    for (const m of src.matchAll(new RegExp(`^func \\(\\w+ \\*${receiver}\\) ([A-Z]\\w*)\\(`, "gm"))) methods.push(`${ns}_${m[1]![0]!.toLowerCase()}${m[1]!.slice(1)}`);
  };
  await scan("consensus/posv/api.go", "API", "posv");
  await scan("eth/api_posv.go", "PublicPosvAPI", "posv");
  await scan("eth/api_posv.go", "PublicPosvDebugAPI", "posvdebug");
  return methods.sort();
}

describe("rpc", () => {
  test("RPC-1 every posv_* and posvdebug_* method returns oracle values and the specified errors", async () => {
    const { epoch, period } = network.profile.posv;
    const { viction } = network.genesis.config;
    const signInterval = viction.validatorSignInterval;
    const url = network.fullNode.rpcUrl;
    const target = 3 * epoch + signInterval;
    const blockWait = (blocks: number) => (blocks * period * 2 + 60) * 1000;
    const genesisValidators = network.accounts.validators.map((v) => v.address);
    const owner = network.accounts.owner.address;
    const failures: string[] = [];
    const fail = (msg: string) => failures.push(msg);
    const covered = new Set<string>();
    const call = <T>(method: string, params: unknown[], at = url) => {
      covered.add(method);
      return rpc<T>(at, method, params);
    };

    // Step 1.
    await waitForHeight(network, target, blockWait(target));
    const head = Number(await full.getBlockNumber());
    lastBlock = head;
    const hashOf = async (n: number) => (await full.getBlock({ blockNumber: BigInt(n) })).hash!;
    /** Epoch posv_getCandidates("latest") reports at head h: the last checkpoint at or below h, plus one unless h is that checkpoint. */
    const latestEpochOf = (h: number) => Math.floor(h / epoch) + (h % epoch > 0 ? 1 : 0);
    const checkpointList = async (n: number) => validatorsFromExtra((await getPosvHeader(full, checkpointOf(n, epoch))).extraData);

    /** Every parameter form of a ByNumber / ByHash / ByHashOrNumber family for block n. */
    const forms = async (base: string, n: number): Promise<[string, unknown[]][]> => {
      const hex = numberToHex(n);
      const hash = await hashOf(n);
      return [
        [`${base}ByNumber`, [hex]],
        [`${base}ByNumber`, [String(n)]],
        [`${base}ByNumber`, [n]],
        [`${base}ByHash`, [hash]],
        [`${base}ByHashOrNumber`, [{ blockNumber: hex }]],
        [`${base}ByHashOrNumber`, [{ blockHash: hash }]],
        [`${base}ByHashOrNumber`, [hex]],
        [`${base}ByHashOrNumber`, [hash]],
        [`${base}ByHashOrNumber`, [String(n)]],
      ];
    };
    /** Call every form; criterion 10: all forms agree. Returns the first result. */
    const agreeing = async <T>(base: string, n: number, at = url): Promise<T> => {
      const results: [string, unknown][] = [];
      for (const [method, params] of await forms(base, n)) results.push([`${method}(${JSON.stringify(params)})`, await call<T>(method, params, at)]);
      const first = canon(results[0]![1]);
      for (const [what, r] of results) if (canon(r) !== first) fail(`${what} differs from ${results[0]![0]}: ${canon(r)} vs ${first}`);
      return results[0]![1] as T;
    };

    // Criterion 1: signers and snapshots.
    for (const n of [epoch - 1, epoch, 2 * epoch - 1]) {
      const want = lowerSort(await checkpointList(n));
      const hash = await hashOf(n);
      for (const [method, params] of [["posv_getSigners", [numberToHex(n)]], ["posv_getSignersAtHash", [hash]]] as const) {
        const got = (await call<string[]>(method, [...params])).map(addr);
        if (canon(got) !== canon(want)) fail(`${method} ${n}: ${canon(got)}, want ${canon(want)}`);
      }
      for (const [method, params] of [["posv_getSnapshot", [numberToHex(n)]], ["posv_getSnapshotAtHash", [hash]]] as const) {
        const snap = await call<{ number: number; hash: Hex; signers: Record<string, unknown>; signersNext: Record<string, unknown>; recents: Record<string, string> }>(method, [...params]);
        if (snap.number !== n || snap.hash !== hash) fail(`${method} ${n}: number ${snap.number} hash ${snap.hash}`);
        if (canon(lowerSort(Object.keys(snap.signers).map(addr))) !== canon(want)) fail(`${method} ${n}: signers ${Object.keys(snap.signers)}`);
        if (n % epoch === epoch - 1) {
          // Past the gap block, signersNext is the list the next checkpoint carries.
          const next = lowerSort(validatorsFromExtra((await getPosvHeader(full, n + 1)).extraData));
          if (canon(lowerSort(Object.keys(snap.signersNext).map(addr))) !== canon(next)) fail(`${method} ${n}: signersNext ${Object.keys(snap.signersNext)}, checkpoint ${n + 1} lists ${next}`);
        }
        for (const [num, signer] of Object.entries(snap.recents)) {
          const creator = await recoverCreator(await getPosvHeader(full, Number(num)));
          if (addr(signer) !== creator) fail(`${method} ${n}: recents[${num}] ${signer}, creator ${creator}`);
        }
      }
    }
    const latestSigners = (await call<string[]>("posv_getSigners", ["latest"])).map(addr);
    if (canon(lowerSort(latestSigners)) !== canon(lowerSort(genesisValidators))) fail(`posv_getSigners(latest): ${latestSigners}`);
    // At latest: the snapshot names a real block and agrees with the by-hash methods at that block.
    const latestSnap = await call<{ number: number; hash: Hex; signers: Record<string, unknown> }>("posv_getSnapshot", []);
    if (latestSnap.number < head) fail(`posv_getSnapshot(): number ${latestSnap.number} below head ${head}`);
    if (latestSnap.hash !== (await hashOf(latestSnap.number))) fail(`posv_getSnapshot(): hash ${latestSnap.hash} is not block ${latestSnap.number}'s`);
    if (canon(lowerSort(Object.keys(latestSnap.signers).map(addr))) !== canon(lowerSort(genesisValidators))) fail(`posv_getSnapshot(): signers ${Object.keys(latestSnap.signers)}`);
    const atHashSnap = await call<{ number: number; signers: Record<string, unknown> }>("posv_getSnapshotAtHash", [latestSnap.hash]);
    if (atHashSnap.number !== latestSnap.number || canon(Object.keys(atHashSnap.signers).sort()) !== canon(Object.keys(latestSnap.signers).sort())) fail(`posv_getSnapshotAtHash(latest snapshot's hash) differs`);
    const atHashSigners = (await call<string[]>("posv_getSignersAtHash", [latestSnap.hash])).map(addr);
    if (canon(lowerSort(atHashSigners)) !== canon(lowerSort(genesisValidators))) fail(`posv_getSignersAtHash(latest snapshot's hash): ${atHashSigners}`);

    // Criterion 2: getSigner by number, hash, block RLP, header RLP.
    for (const n of [1, epoch, epoch + 1]) {
      const header = await getPosvHeader(full, n);
      const creator = await recoverCreator(header);
      const blockRlp = await rpc<Hex>(url, "debug_getBlockRlp", [n]);
      for (const p of [numberToHex(n), header.hash, `0x${blockRlp.replace(/^0x/, "")}`, toRlp(header.items)]) {
        try {
          const got = addr(await call<string>("posv_getSigner", [p]));
          if (got !== creator) fail(`posv_getSigner(${p.slice(0, 20)}…) at ${n}: ${got}, creator ${creator}`);
        } catch (err) {
          fail(`posv_getSigner(${p.slice(0, 20)}…) at ${n}: ${err}`);
        }
      }
    }
    // Decided 2026-12-14: "latest" must give the head's creator (vic-geth looks it up as uint64(-1)).
    {
      const h1 = Number(await full.getBlockNumber());
      let got: Address | undefined;
      try {
        got = addr(await call<string>("posv_getSigner", ["latest"]));
      } catch (err) {
        fail(`posv_getSigner("latest"): ${err} (want the head's creator)`);
      }
      const h2 = Number(await full.getBlockNumber());
      if (got) {
        const creators = await Promise.all(Array.from({ length: h2 - h1 + 1 }, (_, i) => getPosvHeader(full, h1 + i).then(recoverCreator)));
        if (!creators.includes(got)) fail(`posv_getSigner("latest"): ${got}, not the creator of any head in ${h1}..${h2}`);
      }
    }
    // Decided 2026-12-14: no argument or null must not take the node down; the message is not asserted.
    for (const params of [[], [null]]) {
      try {
        const r = await call<unknown>("posv_getSigner", params);
        console.log(`[RPC-1] posv_getSigner(${JSON.stringify(params)}) returned ${JSON.stringify(r)}`);
      } catch (err) {
        console.log(`[RPC-1] posv_getSigner(${JSON.stringify(params)}) failed: ${err}`);
      }
      await rpc<Hex>(url, "eth_blockNumber");
    }

    // Criterion 3: block signers.
    for (const n of [epoch + 1, epoch + signInterval, 2 * epoch]) {
      const signed = signedBlockOf(n, signInterval, head);
      const want = await expectedBlockSigners(archive, network.genesis, signed);
      const got = (await agreeing<string[]>("posv_getBlockSigners", n)).map(addr);
      if (canon(got) !== canon(want)) fail(`getBlockSigners ${n} (signed ${signed}): ${canon(got)}, oracle ${canon(want)}`);
      const dbg = await agreeing<{ number: number; hash: Hex; epoch: number; epochSize: number; signedBlockNumber: number; signedBlockHash: Hex; validators: string[]; signers: string[] }>(
        "posvdebug_getBlockSigners",
        n,
      );
      const wantDbg = { number: n, hash: await hashOf(n), epoch: Math.floor(n / epoch), epochSize: epoch, signedBlockNumber: signed, signedBlockHash: await hashOf(signed), validators: await checkpointList(signed), signers: want };
      const gotDbg = { ...dbg, validators: dbg.validators.map(addr), signers: dbg.signers.map(addr) };
      if (canon(gotDbg) !== canon(wantDbg)) fail(`posvdebug_getBlockSigners ${n}: ${canon(gotDbg)}, want ${canon(wantDbg)}`);
    }

    // Criterion 4: finality.
    const finality = new FinalityOracle(full, network.genesis, head);
    for (const n of [0, epoch + 1, 2 * epoch]) {
      const want = await finality.finality(n);
      const got = await agreeing<number>("posv_getBlockFinality", n);
      if (got !== want.finality) fail(`getBlockFinality ${n}: ${got}, oracle ${want.finality}`);
      const dbg = await agreeing<{ number: number; epoch: number; epochSize: number; finality: number; signerFinality: number }>("posvdebug_getBlockFinality", n);
      if (dbg.number !== n || dbg.epoch !== Math.floor(n / epoch) || dbg.epochSize !== epoch || dbg.finality !== want.finality || dbg.signerFinality !== want.signerFinality) {
        fail(`posvdebug_getBlockFinality ${n}: ${canon(dbg)}, oracle finality ${want.finality} signer ${want.signerFinality}`);
      }
    }

    // Criterion 5: on the full node and on the archive node, which serves the historical state.
    for (const at of [url, network.archiveNode.rpcUrl]) {
      const node = at === url ? "full" : "archive";
      const normReward = (r: { rewards: Record<string, Record<string, unknown>> | null; signers: Record<string, { sign: number; reward: unknown }> | null }) => ({
        rewards: r.rewards && Object.fromEntries(Object.entries(r.rewards).map(([v, m]) => [addr(v), Object.fromEntries(Object.entries(m).map(([h, x]) => [addr(h), big(x)]))])),
        signers: r.signers && Object.fromEntries(Object.entries(r.signers).map(([v, s]) => [addr(v), { sign: s.sign, reward: big(s.reward) }])),
      });
      for (const n of [2 * epoch, 3 * epoch]) {
        const oracle = await expectedReward(archive, network.genesis, n);
        if (!oracle) throw new Error(`setup: no reward at ${n}`);
        const want = {
          rewards: Object.fromEntries([...oracle.rewards].map(([v, m]) => [v, Object.fromEntries(m)])),
          signers: Object.fromEntries([...oracle.signers].map(([v, s]) => [v, { sign: s.sign, reward: s.reward }])),
        };
        const got = normReward(await agreeing("posv_getReward", n, at));
        if (canon(got) !== canon(want)) fail(`${node} getReward ${n}: ${canon(got)}, oracle ${canon(want)}`);
        const dbg = await agreeing<{ number: number; reward: Parameters<typeof normReward>[0]; stakeholderRewards: Record<string, unknown> }>("posvdebug_getReward", n, at);
        const holders = Object.fromEntries(Object.entries(dbg.stakeholderRewards ?? {}).map(([h, x]) => [addr(h), big(x)]));
        if (dbg.number !== n || canon(normReward(dbg.reward)) !== canon(want) || canon(holders) !== canon(Object.fromEntries(oracle.stakeholders))) fail(`${node} posvdebug_getReward ${n}: ${canon(dbg)}`);
      }
      const firstReward = await agreeing<{ rewards: unknown; signers: unknown }>("posv_getReward", epoch, at);
      if (firstReward.rewards !== null || firstReward.signers !== null) fail(`${node} getReward ${epoch} (first checkpoint): ${canon(firstReward)}, want null rewards and signers`);
    }
    // Criterion 6: validator pairs.
    for (const n of [epoch + 15, 2 * epoch, 2 * epoch + 15]) {
      const cp = checkpointOf(n, epoch);
      const cpHeader = await getPosvHeader(full, cp);
      const validators = validatorsFromExtra(cpHeader.extraData);
      const want = Object.fromEntries(expectedPairs(validators, attestorIndicesFrom(cpHeader.newAttestors), n, epoch));
      const raw = await agreeing<Record<string, string>>("posv_getValidatorPairs", n);
      const got = Object.fromEntries(Object.entries(raw).map(([k, v]) => [addr(k), addr(v)]));
      if (canon(got) !== canon(want)) fail(`getValidatorPairs ${n}: ${canon(got)}, oracle ${canon(want)}`);
      const dbg = await agreeing<{ checkpointNumber: number; checkpointHash: Hex; offset: number; pairs: Record<string, string> }>("posvdebug_getValidatorPairs", n);
      const offset = pairOffset(n, epoch, validators.length);
      const dbgPairs = Object.fromEntries(Object.entries(dbg.pairs).map(([k, v]) => [addr(k), addr(v)]));
      if (dbg.checkpointNumber !== cp || dbg.checkpointHash !== cpHeader.hash || dbg.offset !== offset || canon(dbgPairs) !== canon(want)) fail(`posvdebug_getValidatorPairs ${n}: ${canon(dbg)}`);
    }

    // Criteria 7-9: on the full node and on the archive node, which serves the historical state.
    for (const at of [url, network.archiveNode.rpcUrl]) {
      const node = at === url ? "full" : "archive";
      // Criterion 7: getValidators, from validator-contract state ranked by cap; order among equal caps
      // is not asserted (decided behaviour: vic-geth and legacy reorder ties, and the election depends on it).
      for (const n of [0, 2 * epoch]) {
        const ranking = await rankNextValidators(archive, network.genesis, n);
        const want = ranking.map((r) => r.candidate);
        for (const form of [numberToHex(n), String(n), n]) {
          const got = (await call<string[]>("posv_getValidators", [form], at)).map(addr);
          const mismatch = rankingMismatch(got, ranking);
          if (mismatch) fail(`${node} posv_getValidators(${JSON.stringify(form)}): ${mismatch}; got ${canon(got)}, oracle ${canon(want)}`);
        }
        const dbg = await call<{ number: number; sortType: string; validatorLimit: number; validators: { address: string }[] }>("posvdebug_getValidators", [numberToHex(n)], at);
        const dbgMismatch = rankingMismatch(dbg.validators.map((v) => addr(v.address)), ranking);
        if (dbg.number !== n || dbg.sortType !== "stable" || dbg.validatorLimit !== Number(viction.validatorMaxCount) || dbgMismatch) {
          fail(`${node} posvdebug_getValidators ${n}: ${dbgMismatch ?? ""} ${canon(dbg)}`);
        }
      }
      const latestValidators = (await call<string[]>("posv_getValidators", ["latest"], at)).map(addr);
      if (canon(lowerSort(latestValidators)) !== canon(lowerSort(genesisValidators))) fail(`${node} posv_getValidators(latest): ${latestValidators}`);
  
      // Criterion 8: getCandidates.
      const cap = parseEther(network.profile.validatorContract.candidateCap);
      for (const e of [2, 3, "latest"] as const) {
        const h1 = Number(await full.getBlockNumber());
        const r = await call<{ success: boolean; epoch: number; candidates: Record<string, { status: string; capacity: unknown }> }>("posv_getCandidates", [e], at);
        const h2 = Number(await full.getBlockNumber());
        const wantEpochs = e === "latest" ? [latestEpochOf(h1), latestEpochOf(h2)] : [e];
        if (!r.success || !wantEpochs.includes(r.epoch)) fail(`${node} posv_getCandidates(${e}): success ${r.success} epoch ${r.epoch}, want ${wantEpochs}`);
        const keys = Object.keys(r.candidates).map(addr);
        if (canon(lowerSort(keys)) !== canon(lowerSort(genesisValidators))) fail(`${node} posv_getCandidates(${e}): candidates ${keys}`);
        for (const [k, c] of Object.entries(r.candidates)) if (c.status !== "MASTERNODE" || big(c.capacity) !== cap) fail(`${node} posv_getCandidates(${e}) ${k}: ${c.status} ${c.capacity}`);
      }
  
      // Criterion 9: getOwnerByCoinbase.
      const ownerBlock = 2 * epoch;
      const outsider = network.accounts.testAccounts[0]!.address;
      for (const ref of [{ blockNumber: numberToHex(ownerBlock) }, { blockHash: await hashOf(ownerBlock) }]) {
        for (const v of genesisValidators) {
          const got = addr(await call<string>("posv_getOwnerByCoinbase", [v, ref], at));
          if (got !== owner) fail(`${node} posv_getOwnerByCoinbase(${v}, ${JSON.stringify(ref)}): ${got}, want ${owner}`);
        }
        const none = addr(await call<string>("posv_getOwnerByCoinbase", [outsider, ref], at));
        if (none !== zeroAddress) fail(`${node} posv_getOwnerByCoinbase(test account): ${none}, want the zero address`);
      }
    }
    // Error cases.
    const expectError = async (method: string, params: unknown[], text: string, code?: number) => {
      try {
        const r = await call<unknown>(method, params);
        fail(`${method}(${JSON.stringify(params)}): returned ${canon(r)}, want an error containing "${text}"`);
      } catch (err) {
        if (!(err instanceof RpcError)) throw err;
        if (!err.message.includes(text) || (code !== undefined && err.code !== code)) fail(`${method}(${JSON.stringify(params)}): "${err.message}" (code ${err.code}), want "${text}"${code ? ` (code ${code})` : ""}`);
      }
    };
    const ARG = -32602;
    const METHOD = -32000;
    const families = ["posv_getBlockSigners", "posv_getBlockFinality", "posv_getReward", "posv_getValidatorPairs", "posvdebug_getBlockSigners", "posvdebug_getBlockFinality", "posvdebug_getReward", "posvdebug_getValidatorPairs"];
    const notFound = "header at block number or hash is not found";
    const unknownHash = keccak256(stringToHex("rpc-1 unknown hash"));
    const future = head + 1000;

    for (const base of ["posv_getReward", "posvdebug_getReward"]) {
      for (const [method, params] of await forms(base, 2 * epoch + 1)) await expectError(method, params, "header is not a checkpoint block", METHOD);
      await expectError(`${base}ByNumber`, ["0x0"], "epoch reward is not available at the genesis block", METHOD);
    }
    for (const base of ["posv_getValidatorPairs", "posvdebug_getValidatorPairs"]) await expectError(`${base}ByNumber`, ["0x0"], "invalid attestor list", METHOD);
    for (const base of families) {
      await expectError(`${base}ByNumber`, [numberToHex(future)], notFound, METHOD);
      await expectError(`${base}ByHashOrNumber`, [{ blockNumber: numberToHex(future) }], notFound, METHOD);
      await expectError(`${base}ByHash`, [unknownHash], notFound, METHOD);
      await expectError(`${base}ByHashOrNumber`, [{ blockHash: unknownHash }], notFound, METHOD);
      for (const bad of ["0x1234", "zz", 12]) await expectError(`${base}ByHash`, [bad], "invalid argument 0", ARG);
      for (const bad of ["0xzz", "abc"]) await expectError(`${base}ByNumber`, [bad], "invalid argument 0: invalid number", ARG);
      await expectError(`${base}ByNumber`, ["0x8000000000000000"], "larger than int64", ARG);
      await expectError(`${base}ByHashOrNumber`, [{ blockHash: await hashOf(1), blockNumber: "0x1" }], "cannot specify both BlockHash and BlockNumber", ARG);
    }
    for (const method of ["posv_getValidators", "posvdebug_getValidators"]) {
      await expectError(method, [numberToHex(future)], `block #${future} not found`, METHOD);
      for (const bad of ["0xzz", "abc"]) await expectError(method, [bad], "invalid argument 0: invalid number", ARG);
      await expectError(method, ["0x8000000000000000"], "larger than int64", ARG);
    }
    await expectError("posv_getSnapshot", [numberToHex(future)], "unknown block", METHOD);
    await expectError("posv_getSigners", [numberToHex(future)], "unknown block", METHOD);
    await expectError("posv_getSnapshotAtHash", [unknownHash], "unknown block", METHOD);
    await expectError("posv_getSignersAtHash", [unknownHash], "unknown block", METHOD);
    await expectError("posv_getSigner", [unknownHash], "header is nil", METHOD);
    await expectError("posv_getOwnerByCoinbase", [genesisValidators[0], { blockHash: unknownHash }], notFound, METHOD);
    const futureEpoch = latestEpochOf(Number(await full.getBlockNumber())) + 10;
    await expectError("posv_getCandidates", [futureEpoch], `checkpoint header #${(futureEpoch - 1) * epoch} not found`, METHOD);
    await expectError("posv_getCandidates", ["0xzz"], "invalid number", ARG);
    await expectError("posv_getCandidates", ["abc"], "invalid number", ARG);
    await expectError("posv_getCandidates", ["0x8000000000000000"], "epoch number larger than int64", ARG);
    // getSigner: hex or RLP that is not usable; vic-geth #188 crashed the node on invalid hex.
    await expectError("posv_getSigner", ["zz"], "invalid argument 0", ARG);
    await expectError("posv_getSigner", ["0xzz"], "invalid argument 0", ARG);
    await expectError("posv_getSigner", [`0x${"a".repeat(33)}`], "invalid argument 0", ARG);
    await expectError("posv_getSigner", [`0x${"ff".repeat(20)}`], "rlp", METHOD);
    await expectError("posv_getOwnerByCoinbase", [genesisValidators[0]], "missing value for required argument 1", ARG);
    await expectError("posv_getRewardByNumber", [numberToHex(2 * epoch), "0x1"], "too many arguments", ARG);

    // No input above took a node down, and the chain still advances.
    const before = Number(await full.getBlockNumber());
    for (const node of network.nodes) await rpc<Hex>(node.rpcUrl, "eth_blockNumber");
    await waitForHeight(network, before + 2, blockWait(2));
    lastBlock = before + 2;

    // Coverage: every method the built vic-geth registers was called.
    const registered = await registeredMethods();
    const uncovered = registered.filter((m) => !covered.has(m));
    const unknown = [...covered].filter((m) => !registered.includes(m));
    if (uncovered.length) fail(`methods not covered: ${uncovered.join(", ")}`);
    if (unknown.length) fail(`methods called but not registered in the source: ${unknown.join(", ")}`);
    const modules = await rpc<Record<string, string>>(url, "rpc_modules");
    for (const ns of ["posv", "posvdebug"]) if (!(ns in modules)) fail(`rpc_modules does not list ${ns}`);

    console.log(`[RPC-1] head ${head}; ${covered.size} of ${registered.length} registered methods covered`);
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
