import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getAddress, hexToBytes } from "viem";
import { readBuildInfo } from "../../src/build/index.ts";
import { validatorsFromExtra } from "../../src/chain/header.ts";
import { deriveAccounts } from "../../src/genesis/accounts.ts";
import { generateGenesis } from "../../src/genesis/index.ts";
import { initDatadir } from "../../src/geth.ts";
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
});
