import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  type Address,
  type Hex,
  type PublicClient,
  concatHex,
  getAddress,
  keccak256,
  numberToHex,
  pad,
  parseEther,
  stringToHex,
} from "viem";
import { attestorIndicesFrom, penaltiesFrom, recoverAttestor, recoverCreator, validatorsFromExtra } from "../../src/chain/header.ts";
import { getPosvHeader } from "../../src/client/blocks.ts";
import { publicClientFor, walletClientFor } from "../../src/client/clients.ts";
import * as posv from "../../src/client/posv.ts";
import { KEEP_NETWORK } from "../../src/config.ts";
import { blockSignerAbi, validatorAbi } from "../../src/contracts/index.ts";
import { InvariantMonitor } from "../../src/invariants/index.ts";
import { type Network, startNetwork, waitForHeight } from "../../src/network/network.ts";
import { expectedPairs } from "../../src/oracle/pairs.ts";
import { expectedReward } from "../../src/oracle/rewards.ts";
import { expectedBlockSigners } from "../../src/oracle/signers.ts";
import { rpc } from "../../src/rpc.ts";

setDefaultTimeout(5 * 60_000);

let network: Network;
let monitor: InvariantMonitor;
let full: PublicClient;
let archive: PublicClient;
let validators: Address[];

const sorted = (xs: Address[]) => [...xs].sort();

beforeAll(async () => {
  network = await startNetwork("default", { stopOnExit: !KEEP_NETWORK });
  monitor = new InvariantMonitor(network).start();
  full = publicClientFor(network.fullNode, network.profile.chainId);
  archive = publicClientFor(network.archiveNode, network.profile.chainId);
  validators = network.accounts.validators.map((v) => v.address);
});

afterAll(async () => {
  await monitor?.stop();
  if (!network) return;
  console.log(`[smoke] node logs:\n${network.nodes.map((n) => `  ${n.name.padEnd(12)} ${n.logPath}`).join("\n")}`);
  if (KEEP_NETWORK) {
    console.log(`[smoke] KEEP_NETWORK=1: network left running; stop it with \`bun run down\``);
    return;
  }
  await network.stop();
});

describe("smoke", () => {
  test("SMK-1 network boots from the generated genesis", async () => {
    for (const node of network.nodes) {
      expect(Number(await rpc<Hex>(node.rpcUrl, "eth_chainId"))).toBe(network.profile.chainId);
      expect((await rpc<{ hash: Hex }>(node.rpcUrl, "eth_getBlockByNumber", ["0x0", false])).hash).toBe(network.genesisHash);
      expect((await rpc<unknown[]>(node.rpcUrl, "admin_peers")).length).toBeGreaterThanOrEqual(network.nodes.length - 1);
    }

    // System contracts hold the state the genesis generator put there.
    const v = network.genesis.config.viction;
    const validatorContract = getAddress(v.validatorContract);
    const cap = parseEther(network.profile.validatorContract.candidateCap);
    const read = (functionName: "getCandidates" | "getCandidateCap" | "getCandidateOwner", args: readonly unknown[] = []) =>
      full.readContract({ address: validatorContract, abi: validatorAbi, functionName, args, blockNumber: 0n } as never);
    expect(sorted(((await read("getCandidates")) as Address[]).map((a) => getAddress(a)))).toEqual(sorted(validators));
    for (const validator of validators) {
      expect(await read("getCandidateCap", [validator])).toBe(cap);
      expect(getAddress((await read("getCandidateOwner", [validator])) as Address)).toBe(network.accounts.owner.address);
    }
    expect(await full.getBalance({ address: validatorContract, blockNumber: 0n })).toBe(cap * BigInt(validators.length));
    const epochNumber = await full.readContract({
      address: getAddress(v.validatorBlockSignContract),
      abi: blockSignerAbi,
      functionName: "epochNumber",
      blockNumber: 0n,
    });
    expect(epochNumber).toBe(BigInt(network.profile.posv.epoch));
  });

  test("SMK-2 blocks are produced by rotating validators at the configured period", async () => {
    // Sample blocks made after startup, when every node is peered, not the first blocks of the chain.
    const first = Number(await full.getBlockNumber()) + 1;
    const last = first + 9;
    await waitForHeight(network, last);
    const headers = await Promise.all(Array.from({ length: last - first + 1 }, (_, i) => getPosvHeader(full, first + i)));
    const creators = await Promise.all(headers.map((h) => recoverCreator(h)));

    expect(sorted([...new Set(creators)])).toEqual(sorted(validators));
    for (let i = 1; i < creators.length; i++) expect(creators[i]).not.toBe(creators[i - 1]);

    const period = network.profile.posv.period;
    for (let i = 1; i < headers.length; i++) {
      expect(headers[i]!.timestamp - headers[i - 1]!.timestamp).toBeGreaterThanOrEqual(period);
    }
    const average = (headers.at(-1)!.timestamp - headers[0]!.timestamp) / (headers.length - 1);
    expect(average).toBeLessThanOrEqual(2 * period);
  });

  test("SMK-3 epoch switch: checkpoint lists validators and attestors, later blocks are attested", async () => {
    const epoch = network.profile.posv.epoch;
    await waitForHeight(network, epoch + 4);

    const checkpointHashes = await Promise.all(
      network.nodes.map(async (node) => (await rpc<{ hash: Hex }>(node.rpcUrl, "eth_getBlockByNumber", [numberToHex(epoch), false])).hash),
    );
    expect(new Set(checkpointHashes).size).toBe(1);

    const checkpoint = await getPosvHeader(full, epoch);
    const checkpointValidators = validatorsFromExtra(checkpoint.extraData);
    expect(sorted(checkpointValidators)).toEqual(sorted(validators));
    const attestorIndices = attestorIndicesFrom(checkpoint.newAttestors);
    expect(attestorIndices.length).toBe(validators.length);
    expect(penaltiesFrom(checkpoint.penalties)).toEqual([]);

    for (let n = epoch + 1; n <= epoch + 3; n++) {
      const header = await getPosvHeader(full, n);
      const creator = await recoverCreator(header);
      const attestor = await recoverAttestor(header);
      expect(attestor).toBeDefined();
      expect(attestor).toBe(expectedPairs(checkpointValidators, attestorIndices, n, epoch).get(creator)!);
    }
  });

  test("SMK-4 rewards at the first rewarded checkpoint match the oracle", async () => {
    const checkpoint = 2 * network.profile.posv.epoch;
    await waitForHeight(network, checkpoint + 1);

    const expected = await expectedReward(archive, network.genesis, checkpoint);
    if (!expected) throw new Error(`no reward expected at ${checkpoint}`);
    expect(sorted([...expected.signers.keys()])).toEqual(sorted(validators));
    expect(expected.stakeholders.size).toBeGreaterThan(0);

    for (const [holder, amount] of expected.stakeholders) {
      const before = await archive.getBalance({ address: holder, blockNumber: BigInt(checkpoint - 1) });
      const after = await archive.getBalance({ address: holder, blockNumber: BigInt(checkpoint) });
      expect(after - before).toBe(amount);
    }
    expect(expected.stakeholders.has(network.accounts.owner.address)).toBe(true);
    expect(expected.stakeholders.has(getAddress(network.genesis.config.viction.rewardFoundationAddress))).toBe(true);

    const got = await posv.getReward(network.fullNode.rpcUrl, "number", { number: checkpoint });
    expect(got.signers).toEqual(Object.fromEntries(expected.signers));
    expect(got.rewards).toEqual(Object.fromEntries([...expected.rewards].map(([v, m]) => [v, Object.fromEntries(m)])));
  });

  test("SMK-5 transfer, contract deploy, call, and logs agree across nodes", async () => {
    const chainId = network.profile.chainId;
    const sender = network.accounts.testAccounts[0]!;
    const wallet = walletClientFor(network.fullNode, chainId, sender);
    const recipient = getAddress(keccak256(stringToHex("smk-5 recipient")).slice(0, 42));
    const value = parseEther("1");

    const transferHash = await wallet.sendTransaction({ account: wallet.account!, chain: wallet.chain, to: recipient, value });
    const transfer = await full.waitForTransactionReceipt({ hash: transferHash, timeout: 60_000 });
    expect(transfer.status).toBe("success");
    await waitForHeight(network, Number(transfer.blockNumber));
    for (const node of network.nodes) {
      const client = publicClientFor(node, chainId);
      expect(await client.getBalance({ address: recipient, blockNumber: transfer.blockNumber })).toBe(value);
    }

    // Runtime: store calldata word 0 at slot 0, emit it as LOG1 topic and data, return it.
    const runtime: Hex = "0x600035806000558060005260206000a160206000f3";
    // Init: CODECOPY the 21-byte runtime (at offset 12) to memory and return it.
    const init = concatHex(["0x6015600c60003960156000f3", runtime]);
    const deployHash = await wallet.sendTransaction({ account: wallet.account!, chain: wallet.chain, data: init });
    const deploy = await full.waitForTransactionReceipt({ hash: deployHash, timeout: 60_000 });
    expect(deploy.status).toBe("success");
    const contract = getAddress(deploy.contractAddress!);
    await waitForHeight(network, Number(deploy.blockNumber));

    const word = pad(stringToHex("viction-test-suite"), { size: 32 });
    expect((await full.call({ to: contract, data: word })).data).toBe(word);

    const callHash = await wallet.sendTransaction({ account: wallet.account!, chain: wallet.chain, to: contract, data: word });
    const call = await full.waitForTransactionReceipt({ hash: callHash, timeout: 60_000 });
    expect(call.status).toBe("success");
    expect(call.logs).toHaveLength(1);
    expect(getAddress(call.logs[0]!.address)).toBe(contract);
    expect(call.logs[0]!.topics).toEqual([word]);
    expect(call.logs[0]!.data).toBe(word);
    await waitForHeight(network, Number(call.blockNumber));

    for (const node of network.nodes) {
      const client = publicClientFor(node, chainId);
      expect(await client.getCode({ address: contract, blockNumber: call.blockNumber })).toBe(runtime);
      expect(await client.getStorageAt({ address: contract, slot: "0x0", blockNumber: call.blockNumber })).toBe(word);
      const receipt = await client.getTransactionReceipt({ hash: callHash });
      expect(receipt.blockHash).toBe(call.blockHash);
      const logs = await client.getLogs({ address: contract, fromBlock: deploy.blockNumber, toBlock: call.blockNumber });
      expect(logs.map((l) => [l.transactionHash, l.topics, l.data])).toEqual([[callHash, [word], word]]);
    }
  });

  test("SMK-6 posv RPC methods agree with each other and with independent oracles", async () => {
    const { epoch } = network.profile.posv;
    const limit = Number(network.genesis.config.viction.consensusLimitTimeFinality);
    // With TIPSigning active, getBlockSigners(37) reports the signers of the next sign block, 40.
    const queried = epoch + 7;
    const signed = epoch + 10;
    await waitForHeight(network, Math.max(2 * epoch + 1, signed + limit + 1));
    const url = network.fullNode.rpcUrl;
    const refsOf = async (n: number): Promise<[posv.Variant, posv.BlockRef][]> => {
      const hash = (await full.getBlock({ blockNumber: BigInt(n) })).hash;
      return [
        ["number", { number: n }],
        ["hash", { hash }],
        ["hashOrNumber", { number: n }],
        ["hashOrNumber", { hash }],
      ];
    };

    expect(sorted(await posv.getValidators(url, 2 * epoch))).toEqual(sorted(validators));
    expect(sorted(await posv.getValidators(url, "latest"))).toEqual(sorted(validators));

    // Validator pairs of a mid-epoch block match the pairs derived from its checkpoint header.
    const pairsBlock = epoch + 15;
    const checkpoint = await getPosvHeader(full, epoch);
    const expectedPairMap = expectedPairs(validatorsFromExtra(checkpoint.extraData), attestorIndicesFrom(checkpoint.newAttestors), pairsBlock, epoch);
    for (const [variant, ref] of await refsOf(pairsBlock)) {
      expect(await posv.getValidatorPairs(url, variant, ref)).toEqual(Object.fromEntries(expectedPairMap));
    }

    const expectedSigners = await expectedBlockSigners(archive, network.genesis, signed);
    expect(expectedSigners.length).toBeGreaterThan(0);
    for (const [variant, ref] of await refsOf(queried)) {
      expect(await posv.getBlockSigners(url, variant, ref)).toEqual(expectedSigners);
      const finality = await posv.getBlockFinality(url, variant, ref);
      expect(Number.isInteger(finality) && finality >= 0 && finality <= 100).toBe(true);
    }
    const finalities = await Promise.all((await refsOf(queried)).map(([variant, ref]) => posv.getBlockFinality(url, variant, ref)));
    expect(new Set(finalities).size).toBe(1);

    const cap = parseEther(network.profile.validatorContract.candidateCap);
    const candidates = await posv.getCandidates(url, "latest");
    expect(candidates.success).toBe(true);
    expect(sorted(Object.keys(candidates.candidates) as Address[])).toEqual(sorted(validators));
    for (const c of Object.values(candidates.candidates)) {
      expect(c.status).toBe("MASTERNODE");
      expect(c.capacity).toBe(cap);
    }

    const ownerBlockHash = (await full.getBlock({ blockNumber: BigInt(2 * epoch) })).hash;
    for (const validator of validators) {
      expect(await posv.getOwnerByCoinbase(url, validator, { number: 2 * epoch })).toBe(network.accounts.owner.address);
      expect(await posv.getOwnerByCoinbase(url, validator, { hash: ownerBlockHash })).toBe(network.accounts.owner.address);
    }
  });

  test("invariants held throughout", () => {
    expect(monitor.checkedUpTo).toBeGreaterThan(2 * network.profile.posv.epoch);
    monitor.assertClean();
  });
});
