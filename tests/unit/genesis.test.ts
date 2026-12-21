import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getAddress, hexToBigInt, hexToBytes, keccak256, numberToHex } from "viem";
import { readBuildInfo } from "../../src/build/index.ts";
import { validatorsFromExtra } from "../../src/chain/header.ts";
import { RANDOMIZE_SLOTS } from "../../src/contracts/randomize.ts";
import { mappingSlot, slotKey } from "../../src/contracts/vrc25.ts";
import { deriveAccounts } from "../../src/genesis/accounts.ts";
import { generateGenesis } from "../../src/genesis/index.ts";
import { initDatadir } from "../../src/geth.ts";
import { decryptRandomize, randomizeSeed, shuffleAttestors } from "../../src/oracle/randomize.ts";
import { loadProfile } from "../../src/profile.ts";

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "vts-genesis-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// Needs the binaries from `bun run build`: evm runs the contract constructors, geth validates the result.
describe("genesis generator", async () => {
  await readBuildInfo();
  const profile = await loadProfile("default");
  const accounts = deriveAccounts(profile.validators);

  test("extraData lists the validators and system contracts carry code and padded storage", () =>
    withTempDir(async (dir) => {
      const genesis = await generateGenesis(profile, accounts, dir);
      expect(validatorsFromExtra(genesis.extraData)).toEqual(accounts.validators.map((v) => v.address));
      const v = genesis.config.viction;
      for (const addr of [v.validatorContract, v.validatorBlockSignContract, v.randomizerContract]) {
        const account = genesis.alloc[getAddress(addr)];
        expect(hexToBytes(account?.code ?? "0x").length).toBeGreaterThan(0);
        for (const [slot, value] of Object.entries(account?.storage ?? {})) {
          expect(hexToBytes(slot as `0x${string}`).length).toBe(32);
          expect(hexToBytes(value).length).toBe(32);
        }
      }
      expect(Object.keys(genesis.alloc[getAddress(v.validatorContract)]?.storage ?? {}).length).toBeGreaterThan(0);
    }));

  test("randomizeSecrets seeds the validator's secret array in the randomize contract's storage", () =>
    withTempDir(async (dir) => {
      const seeded = await loadProfile("randomize-short-secret");
      const fixture = seeded.randomizeSecrets![0]!;
      const seededAccounts = deriveAccounts(seeded.validators);
      const genesis = await generateGenesis(seeded, seededAccounts, dir);
      const storage = genesis.alloc[getAddress(genesis.config.viction.randomizerContract)]?.storage ?? {};
      const validator = seededAccounts.validators[fixture.validator]!.address;
      const lengthSlot = mappingSlot(validator, RANDOMIZE_SLOTS.randomSecret);
      expect(storage[lengthSlot]).toBe(numberToHex(fixture.secrets.length, { size: 32 }));
      expect(storage[slotKey(hexToBigInt(keccak256(lengthSlot)))]).toBe(fixture.secrets[0]!);
      expect(Object.keys(storage).length).toBe(1 + fixture.secrets.length);
    }));

  test("randomize-planted writes encrypted secrets and openings the oracle decrypts to 7, 5, and 0 (seed 12)", () =>
    withTempDir(async (dir) => {
      const planted = await loadProfile("randomize-planted");
      const plantedAccounts = deriveAccounts(planted.validators);
      const genesis = await generateGenesis(planted, plantedAccounts, dir);
      const storage = genesis.alloc[getAddress(genesis.config.viction.randomizerContract)]?.storage ?? {};
      const numbers = plantedAccounts.validators.map((v) => {
        const lengthSlot = mappingSlot(v.address, RANDOMIZE_SLOTS.randomSecret);
        const length = Number(hexToBigInt(storage[lengthSlot] ?? "0x0"));
        const first = hexToBigInt(keccak256(lengthSlot));
        const secrets = Array.from({ length }, (_, i) => storage[slotKey(first + BigInt(i))]!);
        return decryptRandomize(secrets, storage[mappingSlot(v.address, RANDOMIZE_SLOTS.randomOpening)] ?? "0x0");
      });
      expect(numbers).toEqual([7n, 5n, 0n]);
      expect(shuffleAttestors(randomizeSeed(numbers), 3)).toEqual([2, 0, 1]);
    }));

  test("randomize-windows changes only the 10 window bytes of the randomize code", () =>
    withTempDir(async (dir) => {
      const windows = await loadProfile("randomize-windows");
      const base = await generateGenesis(profile, accounts, dir);
      const patched = await generateGenesis(windows, deriveAccounts(windows.validators), dir);
      const address = getAddress(base.config.viction.randomizerContract);
      const before = hexToBytes(base.alloc[address]!.code!);
      const after = hexToBytes(patched.alloc[address]!.code!);
      expect(after.length).toBe(before.length);
      const changed = [...before.keys()].filter((i) => before[i] !== after[i]);
      // Each of the five PUSH2 operands: 900 -> 30 (0x0384 -> 0x001e), 800 -> 18, 850 -> 24.
      expect(changed.length).toBe(10);
      const operands = changed.filter((_, k) => k % 2 === 0).map((i) => `${before[i - 1]!.toString(16)}:${(before[i]! << 8) | before[i + 1]!}->${(after[i]! << 8) | after[i + 1]!}`);
      expect(operands.sort()).toEqual(["61:800->18", "61:850->24", "61:850->24", "61:900->30", "61:900->30"]);
      expect(patched.alloc[address]!.storage).toEqual(base.alloc[address]!.storage);
    }));

  test("geth accepts the genesis and its hash is stable across runs", async () => {
    const initOnce = () =>
      withTempDir(async (dir) => {
        const genesisPath = join(dir, "genesis.json");
        await Bun.write(genesisPath, JSON.stringify(await generateGenesis(profile, accounts, dir)));
        return initDatadir(join(dir, "data"), genesisPath);
      });
    const first = await initOnce();
    expect(first).toMatch(/^0x[0-9a-f]{64}$/);
    expect(await initOnce()).toBe(first);
  }, 60_000);

  // vic-geth's fork-order check (CheckConfigForkOrder) runs in `geth init`.
  for (const name of ["forks", "pre-tipsigning"]) {
    test(`geth accepts the ${name} profile's fork schedule`, () =>
      withTempDir(async (dir) => {
        const scheduled = await loadProfile(name);
        const genesisPath = join(dir, "genesis.json");
        await Bun.write(genesisPath, JSON.stringify(await generateGenesis(scheduled, deriveAccounts(scheduled.validators), dir)));
        expect(await initDatadir(join(dir, "data"), genesisPath)).toMatch(/^0x[0-9a-f]{64}$/);
      }), 60_000);
  }
});
