import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { type Address, type Hex, type PublicClient, encodeFunctionData, getAddress, keccak256, parseEther, parseGwei, stringToHex } from "viem";
import { isCheckpoint } from "../../src/chain/epoch.ts";
import { recoverCreator } from "../../src/chain/header.ts";
import { waitFor } from "../../src/chain/wait.ts";
import { getPosvHeader } from "../../src/client/blocks.ts";
import { publicClientFor } from "../../src/client/clients.ts";
import { inPool, nonceAt, poolContent, sendRaw, signTx } from "../../src/client/txs.ts";
import { KEEP_NETWORK } from "../../src/config.ts";
import { LOG_RUNTIME, initCodeFor } from "../../src/contracts/fixtures.ts";
import { fungibleTokenAbi, zeroGasAbi } from "../../src/contracts/index.ts";
import { type KeyedAccount, labelAccount } from "../../src/genesis/accounts.ts";
import { InvariantMonitor } from "../../src/invariants/index.ts";
import { type Network, type NetworkNode, runningNodes, startNetwork, waitForHeight } from "../../src/network/network.ts";
import { feeRecipientOf } from "../../src/oracle/fees.ts";
import { blockFees, readCapacity, readMinFee, readTokenBalance, zeroPriceExempt } from "../../src/oracle/vrc25.ts";
import { RpcError, rpc } from "../../src/rpc.ts";

setDefaultTimeout(15 * 60_000);

/** Gas limit of every test transaction. */
const G = 200_000n;
const INSUFFICIENT_FUNDS = "insufficient funds for gas * price + value";

let network: Network;
let monitor: InvariantMonitor;
let full: PublicClient;
let archive: PublicClient;
let lastBlock = 0;

const fresh = (label: string): Address => getAddress(keccak256(stringToHex(`exe-5 ${label}`)).slice(0, 42));

beforeAll(async () => {
  network = await startNetwork("vrc25-fees", { stopOnExit: !KEEP_NETWORK });
  monitor = new InvariantMonitor(network).start();
  full = publicClientFor(network.fullNode, network.profile.chainId);
  archive = publicClientFor(network.archiveNode, network.profile.chainId);
});

afterAll(async () => {
  await monitor?.stop();
  if (!network) return;
  console.log(`[EXE-5] node logs:\n${network.nodes.map((n) => `  ${n.name.padEnd(12)} ${n.logPath}`).join("\n")}`);
  if (KEEP_NETWORK) {
    console.log(`[EXE-5] KEEP_NETWORK=1: network left running; stop it with \`bun run down\``);
    return;
  }
  await network.stop();
});

const head = async (node: NetworkNode) => Number(await rpc<Hex>(node.rpcUrl, "eth_blockNumber"));

describe("execution", () => {
  test("EXE-5 validators admit and mine zero-price calls to a token with capacity, and nothing else at price 0", async () => {
    const cfg = network.profile.vrc25!;
    const { viction } = network.genesis.config;
    const { period } = network.profile.posv;
    const chainId = network.profile.chainId;
    const registry = getAddress(viction.vrc25RegistryContract!);
    const P = BigInt(String(viction.vrc25GasPrice));
    const [t1, t2] = cfg.fungibleTokens!.map((t) => getAddress(t.address)) as [Address, Address];
    const I = network.accounts.testAccounts[cfg.issuerAccount]!;
    const Fb = network.accounts.testAccounts[3]!;
    const key = (label: string) => labelAccount(`exe-5 ${label}`);
    const [Ha, Hb, Hc, Hd, He, Hf, Hg, Hh] = ["sponsored", "to-account", "unregistered", "short", "empty", "create", "priced", "local"].map(key) as [KeyedAccount, KeyedAccount, KeyedAccount, KeyedAccount, KeyedAccount, KeyedAccount, KeyedAccount, KeyedAccount];
    const R = fresh("recipient");
    const v = parseEther("1");
    const transfer = encodeFunctionData({ abi: fungibleTokenAbi, functionName: "transfer", args: [R, v] });
    const validatorsAndArchive = [...network.validators, network.archiveNode];

    const sign = (from: KeyedAccount, tx: { to?: Address; data?: Hex; value?: bigint; gasPrice: bigint; nonce: number }) =>
      signTx(from, { type: "legacy", chainId, nonce: tx.nonce, gas: G, gasPrice: tx.gasPrice, to: tx.to, value: tx.value ?? 0n, data: tx.data });

    // Step 1: register T1 and wait until every node has passed the registration block.
    await waitForHeight(network, 2);
    const applyRaw = await sign(I, {
      to: registry,
      data: encodeFunctionData({ abi: zeroGasAbi, functionName: "apply", args: [t1] }),
      value: parseEther(cfg.applyValue),
      gasPrice: parseGwei("1"),
      nonce: await nonceAt(network.fullNode, I.address, "pending"),
    });
    const applied = await full.waitForTransactionReceipt({ hash: await sendRaw(network.fullNode, applyRaw), timeout: 20 * period * 1000 });
    if (applied.status !== "success") throw new Error(`setup: I's apply(T1) ${applied.transactionHash} reverted`);
    await waitForHeight(network, Number(applied.blockNumber) + 1);
    console.log(`[EXE-5] T1 registered in block ${applied.blockNumber}`);

    // Step 2 and criterion 1: a holder with no VIC can only send price 0 and value 0.
    const refused: string[] = [];
    const refusedHashes: Hex[] = [];
    const hgNonce = await nonceAt(network.fullNode, Hg.address, "pending");
    for (const [label, tx] of [
      ["1 gwei", { to: t1, data: transfer, gasPrice: parseGwei("1"), nonce: hgNonce }],
      ["vrc25GasPrice", { to: t1, data: transfer, gasPrice: P, nonce: hgNonce }],
      ["price 0, value 1 wei", { to: t1, data: transfer, gasPrice: 0n, value: 1n, nonce: hgNonce }],
    ] as const) {
      const raw = await sign(Hg, tx);
      refusedHashes.push(keccak256(raw));
      try {
        await sendRaw(network.fullNode, raw);
        refused.push(`${label}: accepted`);
      } catch (err) {
        refused.push(`${label}: ${err instanceof RpcError && err.message.includes(INSUFFICIENT_FUNDS) ? "insufficient funds" : String(err)}`);
      }
    }
    expect(refused).toEqual(["1 gwei: insufficient funds", "vrc25GasPrice: insufficient funds", "price 0, value 1 wei: insufficient funds"]);
    for (const node of runningNodes(network)) for (const h of refusedHashes) expect(`${node.name} ${await rpc(node.rpcUrl, "eth_getTransactionByHash", [h])}`).toBe(`${node.name} null`);

    // Steps 3-4: the intent of each case, from raw storage at the head, before sending it.
    const at = BigInt(await head(network.archiveNode));
    const intent = async (from: KeyedAccount, to: Address | null, data: Hex) => {
      const capacity = to ? await readCapacity(archive, registry, to, at) : 0n;
      const balance = to ? await readTokenBalance(archive, to, from.address, at) : 0n;
      const minFee = to ? await readMinFee(archive, to, at) : 0n;
      return zeroPriceExempt({ gasPrice: 0n, to, data, sender: from.address }, capacity, balance, minFee);
    };
    const cases: { label: string; from: KeyedAccount; to: Address | null; data: Hex }[] = [
      { label: "a Hb value-0 transfer to an account", from: Hb, to: fresh("a"), data: "0x" },
      { label: "b Fb value-0 transfer to an account", from: Fb, to: fresh("b"), data: "0x" },
      { label: "c Hc transfer on unregistered T2", from: Hc, to: t2, data: transfer },
      { label: "d Hd transfer with minFee + v - 1", from: Hd, to: t1, data: transfer },
      { label: "e He transfer with no T1", from: He, to: t1, data: transfer },
      { label: "f Hf contract creation", from: Hf, to: null, data: initCodeFor(LOG_RUNTIME) },
    ];
    for (const c of cases) if (await intent(c.from, c.to, c.data)) throw new Error(`setup: case ${c.label} would be exempt from the price check`);
    if (!(await intent(Ha, t1, transfer))) throw new Error("setup: the control (Ha transfer on T1) would not be exempt");

    // Step 3: refused by the validators, all at price 0 through the full node.
    const startNonce = new Map<Address, number>();
    const caseHashes: Hex[] = [];
    for (const c of cases) {
      const nonce = await nonceAt(network.fullNode, c.from.address, "pending");
      startNonce.set(c.from.address, nonce);
      caseHashes.push(await sendRaw(network.fullNode, await sign(c.from, { to: c.to ?? undefined, data: c.data, gasPrice: 0n, nonce })));
    }
    const fullPending = await poolContent(network.fullNode);
    const pendingHashes = new Set(Object.values(fullPending.pending).flatMap((byNonce) => Object.values(byNonce).map((t) => t.hash)));
    expect(cases.map((c, i) => `${c.label} ${pendingHashes.has(caseHashes[i]!)}`)).toEqual(cases.map((c) => `${c.label} true`));

    // Step 4 and criterion 2: the control, through the full node.
    const control = await full.waitForTransactionReceipt({
      hash: await sendRaw(network.fullNode, await sign(Ha, { to: t1, data: transfer, gasPrice: 0n, nonce: await nonceAt(network.fullNode, Ha.address, "pending") })),
      timeout: 20 * period * 1000,
    });
    const controlBlock = Number(control.blockNumber);
    console.log(`[EXE-5] control ${control.transactionHash} in block ${controlBlock}, status ${control.status}`);
    expect(control.status).toBe("success");
    const checkAt = controlBlock + 5;
    await waitForHeight(network, checkAt);
    lastBlock = checkAt;
    expect(await archive.getBalance({ address: Ha.address, blockNumber: control.blockNumber })).toBe(0n);

    // Criterion 3, at block control + 5.
    const leaks: string[] = [];
    for (const [i, c] of cases.entries()) {
      const h = caseHashes[i]!;
      for (const node of runningNodes(network)) {
        if (await rpc(node.rpcUrl, "eth_getTransactionReceipt", [h])) leaks.push(`${c.label}: receipt on ${node.name}`);
        const nonce = await nonceAt(node, c.from.address, checkAt);
        if (nonce !== startNonce.get(c.from.address)) leaks.push(`${c.label}: nonce ${nonce} on ${node.name} at ${checkAt}`);
      }
      for (const node of validatorsAndArchive) if (await inPool(node, h)) leaks.push(`${c.label}: in ${node.name}'s txpool`);
    }
    const stillPending = await poolContent(network.fullNode);
    const stillHashes = new Set(Object.values(stillPending.pending).flatMap((byNonce) => Object.values(byNonce).map((t) => t.hash)));
    for (const [i, c] of cases.entries()) if (!stillHashes.has(caseHashes[i]!)) leaks.push(`${c.label}: no longer pending on the full node`);
    expect(leaks).toEqual([]);

    // Step 5 and criterion 4: the local path, straight to validator-0.
    const v0 = network.validators[0]!;
    const sentAt = await head(v0);
    const localHash = await sendRaw(v0, await sign(Hh, { to: fresh("local recipient"), gasPrice: 0n, nonce: await nonceAt(v0, Hh.address, "pending") }));
    // Until it is mined, poll the other validators' pools: validator-0 broadcasts it, and they must refuse it.
    const othersHolding = new Set<string>();
    const local = await waitFor(
      async () => {
        for (const node of network.validators.slice(1)) if (await inPool(node, localHash)) othersHolding.add(node.name);
        const receipt = await rpc<unknown>(v0.rpcUrl, "eth_getTransactionReceipt", [localHash]);
        return receipt ? publicClientFor(v0, chainId).getTransactionReceipt({ hash: localHash }) : undefined;
      },
      { timeoutMs: network.validators.length * 3 * period * 3000 + 60_000, intervalMs: 200, what: `the local transaction ${localHash} to be mined` },
    );
    const localBlock = Number(local.blockNumber);
    await waitForHeight(network, localBlock + 1);
    lastBlock = Math.max(lastBlock, localBlock + 1);
    expect(local.status).toBe("success");
    expect(localBlock - sentAt).toBeLessThanOrEqual(network.validators.length * 3);
    expect(await recoverCreator(await getPosvHeader(archive, localBlock))).toBe(v0.account!.address);
    expect([...othersHolding]).toEqual([]);
    expect(await archive.getBalance({ address: Hh.address, blockNumber: local.blockNumber })).toBe(0n);
    const localFees = await blockFees(archive, network.genesis, localBlock);
    expect(localFees.txs.find((t) => t.hash === localHash)!.fee).toBe(0n);
    const recipient = await feeRecipientOf(archive, network.genesis, localBlock);
    if (!recipient) throw new Error(`block ${localBlock} has no fee recipient`);
    const gained = (await archive.getBalance({ address: recipient, blockNumber: local.blockNumber })) - (await archive.getBalance({ address: recipient, blockNumber: local.blockNumber - 1n }));
    if (isCheckpoint(localBlock, network.profile.posv.epoch)) throw new Error(`setup: the local transaction was mined in checkpoint ${localBlock}`);
    expect(gained).toBe(localFees.total);

    // Criterion 5: zero-price transactions use block gas like any other.
    for (const [label, receipt] of [["control", control], ["local", local]] as const) {
      const block = await archive.getBlock({ blockNumber: receipt.blockNumber, includeTransactions: true });
      let sum = 0n;
      let included = false;
      for (const tx of block.transactions) {
        const r = await archive.getTransactionReceipt({ hash: tx.hash });
        sum += r.gasUsed;
        if (tx.hash === receipt.transactionHash) included = r.gasUsed > 0n;
      }
      expect(`${label} block ${block.number} gasUsed ${block.gasUsed}`).toBe(`${label} block ${block.number} gasUsed ${sum}`);
      expect(included).toBe(true);
    }
  });

  test("invariants held throughout", async () => {
    expect(lastBlock).toBeGreaterThan(0);
    await waitFor(async () => (monitor.checkedUpTo >= lastBlock ? true : undefined), {
      timeoutMs: 60_000,
      what: `the invariant monitor to check block ${lastBlock} (checked up to ${monitor.checkedUpTo})`,
    });
    monitor.assertClean();
  });
});
