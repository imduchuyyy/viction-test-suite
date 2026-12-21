import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { type Address, type Hex, type PublicClient, type TransactionReceipt, getAddress, keccak256, parseGwei, stringToHex } from "viem";
import { rewardWindow } from "../../src/chain/epoch.ts";
import { waitFor } from "../../src/chain/wait.ts";
import { publicClientFor } from "../../src/client/clients.ts";
import * as posv from "../../src/client/posv.ts";
import { nonceAt, sendRaw, signTx } from "../../src/client/txs.ts";
import { KEEP_NETWORK } from "../../src/config.ts";
import type { KeyedAccount } from "../../src/genesis/accounts.ts";
import { InvariantMonitor } from "../../src/invariants/index.ts";
import { type Network, startNetwork, waitForHeight } from "../../src/network/network.ts";
import { collectSignatures } from "../../src/oracle/signatures.ts";
import { expectedBlockSigners } from "../../src/oracle/signers.ts";
import { decodeSignCall, encodeSignCall } from "../../src/oracle/specialTxs.ts";

setDefaultTimeout(10 * 60_000);

/** At the validators' txpool minimum for remote transactions (miner.gasprice, 1 gwei). */
const GAS_PRICE = parseGwei("1");
/** Load transfers per account per burst; one burst after each of the first three sign blocks. */
const PER_BURST = 20;
const BURSTS = 3;

let network: Network;
let monitor: InvariantMonitor;
let archive: PublicClient;
let lastBlock = 0;

const loadRecipient = getAddress(keccak256(stringToHex("exe-1 load recipient")).slice(0, 42));

beforeAll(async () => {
  network = await startNetwork("default", { stopOnExit: !KEEP_NETWORK });
  monitor = new InvariantMonitor(network).start();
  archive = publicClientFor(network.archiveNode, network.profile.chainId);
});

afterAll(async () => {
  await monitor?.stop();
  if (!network) return;
  console.log(`[EXE-1] node logs:\n${network.nodes.map((n) => `  ${n.name.padEnd(12)} ${n.logPath}`).join("\n")}`);
  if (KEEP_NETWORK) {
    console.log(`[EXE-1] KEEP_NETWORK=1: network left running; stop it with \`bun run down\``);
    return;
  }
  await network.stop();
});

async function send(from: KeyedAccount, nonce: number, tx: { to: Address; data?: Hex; gas: bigint; value?: bigint }): Promise<Hex> {
  const raw = await signTx(from, { type: "legacy", chainId: network.profile.chainId, nonce, gasPrice: GAS_PRICE, ...tx });
  return sendRaw(network.fullNode, raw);
}

describe("execution", () => {
  test("EXE-1 special transactions are included first, charged nothing, and starve neither kind", async () => {
    const { epoch, period } = network.profile.posv;
    const { viction } = network.genesis.config;
    const signInterval = viction.validatorSignInterval;
    const blockSigner = getAddress(viction.validatorBlockSignContract);
    const randomizer = getAddress(viction.randomizerContract);
    const end = epoch + signInterval;
    const validators = new Set<Address>(network.accounts.validators.map((v) => v.address));
    const loaders = network.accounts.testAccounts.slice(0, 3);
    const outsider = network.accounts.testAccounts[3]!;
    const blockWait = (blocks: number) => (blocks * period * 2 + 60) * 1000;

    // Step 1: load bursts right after each of the first sign blocks, so the blocks that carry the
    // validators' sign transactions also carry normal transfers.
    await waitForHeight(network, 2, blockWait(2));
    const startNonce = new Map<Address, number>();
    for (const a of loaders) startNonce.set(a.address, await nonceAt(network.fullNode, a.address, 2));
    const loadHashes: Hex[] = [];
    let outsiderHash: Hex | undefined;
    let outsiderNonce = 0;
    const firstSignBlock = signInterval;
    for (let b = 0; b < BURSTS; b++) {
      const signBlock = signInterval * (b + 1);
      await waitForHeight(network, signBlock, blockWait(signInterval + 2));
      for (const a of loaders) {
        for (let i = 0; i < PER_BURST; i++) {
          loadHashes.push(await send(a, startNonce.get(a.address)! + b * PER_BURST + i, { to: loadRecipient, value: 1n, gas: 21_000n }));
        }
      }
      if (b === 0) {
        // Step 2: a non-validator's sign call for the first sign block, at a normal gas price.
        const signed = await archive.getBlock({ blockNumber: BigInt(firstSignBlock) });
        outsiderNonce = await nonceAt(network.fullNode, outsider.address, "pending");
        outsiderHash = await send(outsider, outsiderNonce, { to: blockSigner, data: encodeSignCall(firstSignBlock, signed.hash!), gas: 200_000n });
      }
    }

    // Step 3: every load transfer mined, and every node past `end`.
    await waitFor(
      async () => {
        for (const a of loaders) if ((await nonceAt(network.fullNode, a.address, "latest")) < startNonce.get(a.address)! + BURSTS * PER_BURST) return undefined;
        return true;
      },
      { timeoutMs: blockWait(end), what: "every load transfer to be mined" },
    );
    await waitForHeight(network, end, blockWait(end));
    lastBlock = end;

    // Step 4: blocks 1..end with their receipts, from the archive node.
    type Entry = { tx: { hash: Hex; from: Address; to: Address | null; input: Hex; gasPrice?: bigint; nonce: number }; receipt: TransactionReceipt };
    const blocks: { number: number; gasUsed: bigint; entries: Entry[] }[] = [];
    for (let n = 1; n <= end; n++) {
      const block = await archive.getBlock({ blockNumber: BigInt(n), includeTransactions: true });
      const entries: Entry[] = [];
      for (const tx of block.transactions) entries.push({ tx: { ...tx, from: getAddress(tx.from) }, receipt: await archive.getTransactionReceipt({ hash: tx.hash }) });
      blocks.push({ number: n, gasUsed: block.gasUsed, entries });
    }
    const isValidatorSpecial = (e: Entry) => validators.has(e.tx.from) && e.tx.to !== null && [blockSigner, randomizer].includes(getAddress(e.tx.to));
    const failures: string[] = [];
    const fail = (msg: string) => failures.push(msg);

    // Criterion 1: native block-sign charging.
    const signed = new Set<string>();
    let signTxs = 0;
    for (const { number, entries } of blocks) {
      entries.forEach((e, i) => {
        const call = decodeSignCall(e.tx, blockSigner);
        if (!call || !validators.has(e.tx.from)) return;
        signTxs++;
        signed.add(`${e.tx.from}:${call.number}:${call.hash}`);
        const r = e.receipt;
        const prevCumulative = i === 0 ? 0n : entries[i - 1]!.receipt.cumulativeGasUsed;
        if (r.status !== "success") fail(`block ${number} sign ${e.tx.hash}: status ${r.status}`);
        if (r.gasUsed !== 0n) fail(`block ${number} sign ${e.tx.hash}: gasUsed ${r.gasUsed}, want 0`);
        if (r.cumulativeGasUsed !== prevCumulative) fail(`block ${number} sign ${e.tx.hash}: cumulativeGasUsed ${r.cumulativeGasUsed}, want ${prevCumulative}`);
        const logs = r.logs.map((l) => ({ address: getAddress(l.address), topics: l.topics, data: l.data }));
        if (JSON.stringify(logs) !== JSON.stringify([{ address: blockSigner, topics: [], data: "0x" }])) fail(`block ${number} sign ${e.tx.hash}: logs ${JSON.stringify(logs)}`);
      });
    }
    // Validators send only zero-price special transactions and own no fee-earning account, and no
    // reward is paid before block 2 × epoch, so their balances never change in 0..end; their nonces
    // go up by exactly their transactions in each block.
    if (rewardWindow(end, epoch) || rewardWindow(epoch, epoch)) throw new Error(`setup: a reward is paid in 1..${end}`);
    for (const v of validators) {
      const balance0 = await archive.getBalance({ address: v, blockNumber: 0n });
      let nonce = await nonceAt(network.archiveNode, v, 0);
      for (const { number, entries } of blocks) {
        const balance = await archive.getBalance({ address: v, blockNumber: BigInt(number) });
        if (balance !== balance0) fail(`validator ${v} balance changed by ${balance - balance0} at block ${number}`);
        nonce += entries.filter((e) => e.tx.from === v).length;
        const actual = await nonceAt(network.archiveNode, v, number);
        if (actual !== nonce) fail(`validator ${v} nonce ${actual} at block ${number}, want ${nonce}`);
      }
    }

    // Criterion 2: randomize transactions run in the EVM at a zero price.
    let randomizeTxs = 0;
    for (const { number, entries } of blocks) {
      for (const e of entries) {
        if (e.tx.to === null || getAddress(e.tx.to) !== randomizer || !validators.has(e.tx.from)) continue;
        randomizeTxs++;
        if (e.tx.gasPrice !== 0n) fail(`block ${number} randomize ${e.tx.hash}: gasPrice ${e.tx.gasPrice}`);
        // The shipped contract's windows (block.number % 900 in 800..849 / ≥ 850) never open in this network.
        if (e.receipt.status !== "reverted") fail(`block ${number} randomize ${e.tx.hash}: status ${e.receipt.status}, want reverted (outside the contract's 900-block windows)`);
        if (e.receipt.gasUsed === 0n) fail(`block ${number} randomize ${e.tx.hash}: gasUsed 0`);
      }
    }

    if (randomizeTxs === 0) throw new Error(`setup: no randomize transaction in 1..${end}`);

    // Criterion 3: a block's gasUsed is the sum of its receipts' gasUsed.
    for (const { number, gasUsed, entries } of blocks) {
      const sum = entries.reduce((s, e) => s + e.receipt.gasUsed, 0n);
      if (sum !== gasUsed) fail(`block ${number}: gasUsed ${gasUsed}, receipts sum to ${sum}`);
    }

    // Criterion 4: listed validators' special transactions come before non-validators' normal ones.
    let mixedBlocks = 0;
    for (const { number, entries } of blocks) {
      const special = entries.flatMap((e, i) => (isValidatorSpecial(e) ? [i] : []));
      const normal = entries.flatMap((e, i) => (!validators.has(e.tx.from) && e.tx.hash !== outsiderHash ? [i] : []));
      if (special.length === 0 || normal.length === 0) continue;
      mixedBlocks++;
      if (Math.max(...special) > Math.min(...normal)) fail(`block ${number}: special tx at index ${Math.max(...special)} after a normal tx at index ${Math.min(...normal)}`);
    }
    if (mixedBlocks === 0) throw new Error(`setup: no block in 1..${end} holds both a validator's special transaction and a normal one`);

    // Criterion 5: every validator signed every sign block up to the checkpoint, by block `end`.
    for (let s = signInterval; s <= epoch; s += signInterval) {
      const hash = (await archive.getBlock({ blockNumber: BigInt(s) })).hash!;
      for (const v of validators) if (!signed.has(`${v}:${s}:${hash}`)) fail(`validator ${v} has no mined sign(${s}, ${hash}) in 1..${end}`);
    }

    // Criterion 6: every load transfer is mined.
    for (const a of loaders) {
      const n = await nonceAt(network.archiveNode, a.address, end);
      if (n !== startNonce.get(a.address)! + BURSTS * PER_BURST) fail(`loader ${a.address} nonce ${n} at ${end}, want ${startNonce.get(a.address)! + BURSTS * PER_BURST}`);
    }
    const minedHashes = new Set(blocks.flatMap((b) => b.entries.map((e) => e.tx.hash)));
    const unmined = loadHashes.filter((h) => !minedHashes.has(h));
    if (unmined.length > 0) fail(`${unmined.length} load transfers not mined in 1..${end}`);

    // Criterion 7: a non-validator's sign call is applied natively too: free, nonce + 1, not a signer.
    const outsiderEntry = blocks.flatMap((b) => b.entries.map((e) => ({ number: b.number, e }))).find((x) => x.e.tx.hash === outsiderHash);
    if (!outsiderEntry) {
      fail(`the non-validator sign call ${outsiderHash} is not mined in 1..${end}`);
    } else {
      const { number, e } = outsiderEntry;
      if (e.receipt.status !== "success") fail(`non-validator sign: status ${e.receipt.status}`);
      if (e.receipt.gasUsed !== 0n) fail(`non-validator sign: gasUsed ${e.receipt.gasUsed}, want 0`);
      const others = blocks[number - 1]!.entries.filter((x) => x.tx.from === outsider.address).length;
      if (others !== 1) throw new Error(`setup: the outsider sent ${others} transactions in block ${number}`);
      const nonce = await nonceAt(network.archiveNode, outsider.address, number);
      if (nonce !== outsiderNonce + 1) fail(`non-validator sign: nonce ${nonce} at block ${number}, want ${outsiderNonce + 1}`);
      const before = await archive.getBalance({ address: outsider.address, blockNumber: BigInt(number - 1) });
      const after = await archive.getBalance({ address: outsider.address, blockNumber: BigInt(number) });
      if (after !== before) fail(`non-validator sign: balance changed by ${after - before}, want 0`);
    }
    // The oracle drops non-validators by design (it keeps only the epoch's validators), so its half of the
    // check only means something if the outsider's mined sign targets block firstSignBlock's canonical
    // hash and the oracle's input (the mined sign transactions) contains it. Check that first.
    const firstSignHash = (await archive.getBlock({ blockNumber: BigInt(firstSignBlock) })).hash!;
    const outsiderCall = outsiderEntry ? decodeSignCall(outsiderEntry.e.tx, blockSigner) : undefined;
    if (outsiderEntry && (outsiderCall?.number !== firstSignBlock || outsiderCall.hash.toLowerCase() !== firstSignHash.toLowerCase())) {
      throw new Error(`setup: the outsider's sign call targets ${JSON.stringify(outsiderCall)}, not block ${firstSignBlock} ${firstSignHash}`);
    }
    const { signersByHash } = await collectSignatures(archive, blockSigner, firstSignBlock + 1, end);
    if (outsiderEntry && !(signersByHash.get(firstSignHash) ?? []).includes(outsider.address)) {
      throw new Error(`setup: the mined sign transactions for block ${firstSignBlock} do not include the outsider's`);
    }
    const oracleSigners = await expectedBlockSigners(archive, network.genesis, firstSignBlock);
    // posv_getBlockSigners(n) reports the signers of the next sign block strictly above n, so block
    // firstSignBlock - 1 reports firstSignBlock's signers.
    const rpcSigners = await posv.getBlockSigners(network.fullNode.rpcUrl, "number", { number: firstSignBlock - 1 });
    if (oracleSigners.includes(outsider.address)) fail(`the oracle counts the non-validator as a signer of ${firstSignBlock}`);
    if (rpcSigners.includes(outsider.address)) fail(`posv_getBlockSignersByNumber(${firstSignBlock - 1}) counts the non-validator as a signer of ${firstSignBlock}`);

    console.log(`[EXE-1] blocks 1..${end}: ${signTxs} validator sign txs, ${randomizeTxs} randomize txs, ${mixedBlocks} blocks with both kinds, ${loadHashes.length} load transfers`);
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
