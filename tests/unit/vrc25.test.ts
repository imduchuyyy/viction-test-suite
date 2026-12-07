import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Address, encodeFunctionData, getAddress, hexToBigInt, parseEther, zeroAddress } from "viem";
import { readBuildInfo } from "../../src/build/index.ts";
import { zeroGasAbi } from "../../src/contracts/index.ts";
import { VRC25_SLOTS, ZERO_GAS_SLOTS, mappingSlot, slotKey, vrc25FixtureCode } from "../../src/contracts/vrc25.ts";
import { EVM_BIN } from "../../src/config.ts";
import { deriveAccounts } from "../../src/genesis/accounts.ts";
import { generateGenesis } from "../../src/genesis/index.ts";
import { initDatadir } from "../../src/geth.ts";
import { type Vrc25State, expectedTokenFee } from "../../src/oracle/vrc25.ts";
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
