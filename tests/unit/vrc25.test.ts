import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Address, type Hex, encodeFunctionData, getAddress, hexToBigInt, parseEther, zeroAddress } from "viem";
import { readBuildInfo } from "../../src/build/index.ts";
import { fungibleTokenAbi, zeroGasAbi } from "../../src/contracts/index.ts";
import { VRC25_SLOTS, ZERO_GAS_SLOTS, arraySlot, mappingSlot, slotKey, vrc25FixtureCode } from "../../src/contracts/vrc25.ts";
import { EVM_BIN } from "../../src/config.ts";
import { deriveAccounts, labelAccount } from "../../src/genesis/accounts.ts";
import { generateGenesis, resolveHolder } from "../../src/genesis/index.ts";
import { initDatadir } from "../../src/geth.ts";
import { type FeeModelTx, type Vrc25State, expectedTokenFee, expectedTransferEffects, isSponsored, modelBlockFees, zeroPriceExempt } from "../../src/oracle/vrc25.ts";
import { loadProfile } from "../../src/profile.ts";

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "vts-vrc25-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe("vrc25 storage layout", () => {
  test("mappingSlot matches the slot vic-geth's ZeroGas contract writes for tokensState[token]", () => {
    // Written by ZeroGas.bin's apply(0x...0c0de5), run in vic-geth's evm.
    expect(mappingSlot(getAddress("0x00000000000000000000000000000000000c0de5"), ZERO_GAS_SLOTS.tokensState)).toBe(
      "0x792ec084dae4e043a6f4956ba9d014bf2fd284d76b4c382841e557402d50992c",
    );
  });
});

describe("expectedTokenFee", () => {
  const state = (s: Partial<Vrc25State>): Vrc25State => ({ issuer: getAddress("0x1111111111111111111111111111111111111111"), minFee: 10n, holderBalance: 100n, issuerBalance: 0n, capacity: 1n, ...s });
  test("minFee when the holder can pay it", () => expect(expectedTokenFee(state({}))).toBe(10n));
  test("capped at the holder's balance", () => expect(expectedTokenFee(state({ holderBalance: 4n }))).toBe(4n));
  test("nothing without an issuer", () => expect(expectedTokenFee(state({ issuer: zeroAddress }))).toBe(0n));
  test("nothing from an empty balance", () => expect(expectedTokenFee(state({ holderBalance: 0n }))).toBe(0n));
});

// Needs the binaries from `bun run build`.
describe("vrc25 genesis", async () => {
  await readBuildInfo();
  const profile = await loadProfile("vrc25");
  const cfg = profile.vrc25!;
  const accounts = deriveAccounts(profile.validators);
  const issuer = accounts.testAccounts[cfg.issuerAccount]!.address;
  const holder = accounts.testAccounts[cfg.holderAccount]!.address;

  test("holds the registry with its minCap and the fixture token with issuer, minFee, and holder balance", () =>
    withTempDir(async (dir) => {
      const genesis = await generateGenesis(profile, accounts, dir);
      const registry = genesis.alloc[getAddress(genesis.config.viction.vrc25RegistryContract!)];
      expect(registry?.code?.length).toBeGreaterThan(2);
      expect(hexToBigInt(registry!.storage![slotKey(ZERO_GAS_SLOTS.minCap)]!)).toBe(parseEther(cfg.registryMinCap));

      const token = genesis.alloc[getAddress(cfg.token)];
      expect(token?.code).toBe(vrc25FixtureCode());
      expect(getAddress(`0x${token!.storage![slotKey(VRC25_SLOTS.issuer)]!.slice(26)}`)).toBe(issuer);
      expect(hexToBigInt(token!.storage![slotKey(VRC25_SLOTS.minFee)]!)).toBe(parseEther(cfg.minFee));
      expect(hexToBigInt(token!.storage![mappingSlot(holder, VRC25_SLOTS.balances)]!)).toBe(parseEther(cfg.holderBalance));
    }));

  test("the registry accepts apply(token) from the issuer and rejects it from anyone else", () =>
    withTempDir(async (dir) => {
      const genesis = await generateGenesis(profile, accounts, dir);
      const prestate = join(dir, "genesis.json");
      await Bun.write(prestate, JSON.stringify(genesis));
      const input = encodeFunctionData({ abi: zeroGasAbi, functionName: "apply", args: [getAddress(cfg.token)] }).slice(2);
      const applyFrom = async (sender: Address) => {
        const proc = Bun.spawn(
          [EVM_BIN, "--prestate", prestate, "--sender", sender, "--receiver", genesis.config.viction.vrc25RegistryContract!, "--value", parseEther(cfg.applyValue).toString(), "--input", input, "--gas", "1000000", "run"],
          { stdout: "pipe", stderr: "pipe" },
        );
        await proc.exited;
        return (await new Response(proc.stdout).text()) + (await new Response(proc.stderr).text());
      };
      expect(await applyFrom(issuer)).not.toContain("error");
      expect(await applyFrom(holder)).toContain("execution reverted");
    }));

  test("geth accepts the genesis", () =>
    withTempDir(async (dir) => {
      const genesisPath = join(dir, "genesis.json");
      await Bun.write(genesisPath, JSON.stringify(await generateGenesis(profile, accounts, dir)));
      expect(await initDatadir(join(dir, "data"), genesisPath)).toMatch(/^0x[0-9a-f]{64}$/);
    }), 60_000);
});

describe("VRC25 sponsorship and fees (Atlas)", () => {
  const P = 250_000_000n;
  const registry: Address = "0x8c0faeb5C6bEd2129b8674F262Fd45c4e9468bee";
  const token: Address = "0x0000000000000000000000000000000000000c26";
  const sender: Address = "0x00000000000000000000000000000000000000bb";
  const other: Address = "0x00000000000000000000000000000000000000cc";

  test("a call is sponsored only when capacity is strictly above gasLimit × vrc25GasPrice", () => {
    expect(isSponsored(100_000n * P, 100_000n, P)).toBe(false);
    expect(isSponsored(100_000n * P, 99_999n, P)).toBe(true);
    expect(isSponsored(100_000n * P + 1n, 100_000n, P)).toBe(true);
    expect(isSponsored(0n, 0n, P)).toBe(false);
  });

  const tx = (over: Partial<FeeModelTx>): FeeModelTx => ({
    hash: `0x${"11".repeat(32)}`,
    from: sender,
    to: token,
    gas: 100_000n,
    gasPrice: 0n,
    gasUsed: 50_000n,
    value: 0n,
    input: "0x",
    success: true,
    ...over,
  });

  test("two sponsored calls drain capacity in order; the second falls back to its own price; an apply refills", () => {
    const fees = modelBlockFees({
      registry,
      vrc25GasPrice: P,
      noRefund: false,
      capacityBefore: (t) => (t === token ? 160_000n * P : 0n),
      txs: [
        tx({ gasUsed: 70_000n }), // 160k × P > 100k × P: sponsored, capacity 90k × P after
        tx({ gasPrice: 7n }), // 90k × P ≤ 100k × P: not sponsored, the sender pays its own price
        tx({ to: registry, gasPrice: 1n, gasUsed: 40_000n, value: 10n ** 19n, input: encodeFunctionData({ abi: zeroGasAbi, functionName: "apply", args: [token] }) }),
        tx({ gasUsed: 30_000n }), // refilled: sponsored again
        tx({ to: registry, gasPrice: 1n, value: 5n, success: false, input: encodeFunctionData({ abi: zeroGasAbi, functionName: "charge", args: [token] }) }),
      ],
    });
    expect(fees.txs.map((t) => [t.sponsored, t.price, t.fee, t.senderCost])).toEqual([
      [true, P, 70_000n * P, 0n],
      [false, 7n, 50_000n * 7n, 50_000n * 7n],
      [false, 1n, 40_000n, 40_000n],
      [true, P, 30_000n * P, 0n],
      [false, 1n, 50_000n, 50_000n],
    ]);
    expect(fees.txs[0]!.payer).toBe(getAddress(registry));
    expect(fees.capacityDelta.get(token)).toBe(-100_000n * P + 10n ** 19n);
    expect(fees.registryDelta).toBe(-100_000n * P + 10n ** 19n);
    expect(fees.total).toBe(100_000n * P + 50_000n * 7n + 40_000n + 50_000n);
  });

  test("in the Atlas no-refund window an unsponsored sender pays its whole gas limit", () => {
    const fees = modelBlockFees({ registry, vrc25GasPrice: P, noRefund: true, capacityBefore: () => 0n, txs: [tx({ to: other, gasPrice: 3n })] });
    expect(fees.txs[0]!.senderCost).toBe(100_000n * 3n);
    expect(fees.txs[0]!.fee).toBe(50_000n * 3n);
  });

  // Cases of vic-geth's TestValidateSponsoredTxTransferValue and TestTxPoolPosvRemoteZeroGasTx: minFee 10, value 5.
  const transfer = encodeFunctionData({ abi: fungibleTokenAbi, functionName: "transfer", args: ["0x0000000000000000000000000000000000000001", 5n] });
  const transferFrom = (from: Address) => encodeFunctionData({ abi: fungibleTokenAbi, functionName: "transferFrom", args: [from, "0x0000000000000000000000000000000000000001", 5n] });
  const exempt = (data: Hex, balance: bigint, over: { gasPrice?: bigint; to?: Address | null; capacity?: bigint; minFee?: bigint } = {}) =>
    zeroPriceExempt({ gasPrice: over.gasPrice ?? 0n, to: over.to === undefined ? token : over.to, data, sender }, over.capacity ?? 10n ** 18n, balance, over.minFee ?? 10n);

  test("zero-price admission follows ValidateSponsoredTx", () => {
    expect(exempt(transfer, 15n)).toBe(true);
    expect(exempt(transfer, 14n)).toBe(false);
    expect(exempt(transferFrom(sender), 15n)).toBe(true);
    expect(exempt(transferFrom(sender), 14n)).toBe(false);
    expect(exempt(transferFrom(other), 10n)).toBe(true); // value not taken from the sender
    expect(exempt(`${transfer}ff`, 14n)).toBe(false);
    expect(exempt(`${transferFrom(sender)}ff`, 14n)).toBe(false);
    // Any other call needs minFee; a zero balance is refused when minFee > 0, accepted when it is 0.
    expect(exempt(encodeFunctionData({ abi: fungibleTokenAbi, functionName: "approve", args: [other, 100n] }), 10n)).toBe(true);
    expect(exempt(transfer, 0n)).toBe(false);
    expect(exempt(transfer, 0n, { minFee: 0n })).toBe(true);
  });

  test("zero-price admission needs price 0, a `to`, and capacity", () => {
    expect(exempt(transfer, 100n, { gasPrice: 1n })).toBe(false);
    expect(exempt(transfer, 100n, { to: null })).toBe(false);
    expect(exempt(transfer, 100n, { capacity: 0n })).toBe(false);
    expect(exempt("0x", 100n)).toBe(true);
  });

  test("transfer effects move v to the recipient and minFee to the issuer", () => {
    expect(expectedTransferEffects(10n, 5n)).toEqual({ sender: -15n, recipient: 5n, issuer: 10n });
  });
});

// Needs the binaries from `bun run build`.
describe("vrc25-fees genesis (working tokens)", async () => {
  await readBuildInfo();
  const profile = await loadProfile("vrc25-fees");
  const cfg = profile.vrc25!;
  const accounts = deriveAccounts(profile.validators);
  const tokens = cfg.fungibleTokens!;
  const P = 250_000_000n;

  /** Run `input` from `sender` against `to` in vic-geth's evm on the genesis state; return its output. */
  const call = async (dir: string, prestate: string, sender: Address, to: Address, input: Hex) => {
    const proc = Bun.spawn([EVM_BIN, "--prestate", prestate, "--sender", sender, "--receiver", to, "--input", input.slice(2), "--gas", "1000000", "run"], { stdout: "pipe", stderr: "pipe", cwd: dir });
    await proc.exited;
    return (await new Response(proc.stdout).text()) + (await new Response(proc.stderr).text());
  };

  test("each token has the FungibleToken runtime, its issuer, minFee, balances, and totalSupply", () =>
    withTempDir(async (dir) => {
      const genesis = await generateGenesis(profile, accounts, dir);
      for (const t of tokens) {
        const account = genesis.alloc[getAddress(t.address)]!;
        expect(hexToBigInt(account.storage![slotKey(VRC25_SLOTS.minFee)]!)).toBe(parseEther(t.minFee));
        expect(getAddress(`0x${account.storage![slotKey(VRC25_SLOTS.issuer)]!.slice(26)}`)).toBe(accounts.testAccounts[t.issuerAccount]!.address);
        let total = 0n;
        for (const [ref, amount] of Object.entries(t.balances)) {
          expect(hexToBigInt(account.storage![mappingSlot(resolveHolder(ref, accounts), VRC25_SLOTS.balances)]!)).toBe(parseEther(amount));
          total += parseEther(amount);
        }
        expect(hexToBigInt(account.storage![slotKey(VRC25_SLOTS.totalSupply)]!)).toBe(total);
      }
      expect(resolveHolder("key:exe-4 holder", accounts)).toBe(labelAccount("exe-4 holder").address);
      expect(() => resolveHolder("other:1", accounts)).toThrow();
    }));

  test("the token with genesisCapacityGas is registered: capacity, tokens array, and the registry's balance", () =>
    withTempDir(async (dir) => {
      const genesis = await generateGenesis(profile, accounts, dir);
      const registry = genesis.alloc[getAddress(genesis.config.viction.vrc25RegistryContract!)]!;
      const t3 = getAddress(tokens[2]!.address);
      expect(hexToBigInt(registry.storage![mappingSlot(t3, ZERO_GAS_SLOTS.tokensState)]!)).toBe(100_000n * P);
      expect(hexToBigInt(registry.storage![slotKey(ZERO_GAS_SLOTS.tokens)]!)).toBe(1n);
      expect(getAddress(`0x${registry.storage![arraySlot(ZERO_GAS_SLOTS.tokens, 0)]!.slice(26)}`)).toBe(t3);
      expect(hexToBigInt(registry.balance)).toBe(100_000n * P);
      // The other tokens have no capacity.
      expect(registry.storage![mappingSlot(getAddress(tokens[0]!.address), ZERO_GAS_SLOTS.tokensState)]).toBeUndefined();
    }));

  test("transfer and approve work in vic-geth's evm; a transfer above the balance less minFee reverts", () =>
    withTempDir(async (dir) => {
      const genesis = await generateGenesis(profile, accounts, dir);
      const prestate = join(dir, "genesis.json");
      await Bun.write(prestate, JSON.stringify(genesis));
      const t1 = getAddress(tokens[0]!.address);
      const holder = labelAccount("exe-4 holder").address;
      const short = labelAccount("exe-5 short").address;
      const recipient: Address = "0x00000000000000000000000000000000000000aa";
      const transfer = (v: bigint) => encodeFunctionData({ abi: fungibleTokenAbi, functionName: "transfer", args: [recipient, v] });
      expect(await call(dir, prestate, holder, t1, transfer(parseEther("1")))).not.toContain("error");
      expect(await call(dir, prestate, holder, t1, encodeFunctionData({ abi: fungibleTokenAbi, functionName: "approve", args: [recipient, 5n] }))).not.toContain("error");
      // minFee + v − 1 base units cannot pay v and minFee.
      expect(await call(dir, prestate, short, t1, transfer(parseEther("1")))).toContain("execution reverted");
    }));

  test("geth accepts the genesis", () =>
    withTempDir(async (dir) => {
      const genesisPath = join(dir, "genesis.json");
      await Bun.write(genesisPath, JSON.stringify(await generateGenesis(profile, accounts, dir)));
      expect(await initDatadir(join(dir, "data"), genesisPath)).toMatch(/^0x[0-9a-f]{64}$/);
    }), 60_000);
});
