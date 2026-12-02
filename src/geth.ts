import { resolve } from "node:path";
import type { Hex } from "viem";
import { GETH_BIN } from "./config.ts";
import { run } from "./exec.ts";

/** rawdb canonical-hash key of block 0: "h" + uint64(0) big-endian + "n". */
const GENESIS_CANONICAL_KEY = "0x6800000000000000006e";

/** Initialise a datadir from a genesis file and return the genesis hash stored in it. */
export async function initDatadir(datadir: string, genesisPath: string): Promise<Hex> {
  await run([GETH_BIN, "--datadir", datadir, "init", genesisPath]);
  const out = await run([GETH_BIN, "--datadir", datadir, "db", "get", GENESIS_CANONICAL_KEY]);
  const match = out.match(/: (0x[0-9a-f]{64})\s*$/);
  if (!match) throw new Error(`could not read genesis hash from ${datadir}: ${out}`);
  return match[1] as Hex;
}

/** Import a private key into the datadir's keystore, protected by the given password file. */
export async function importAccount(datadir: string, privateKey: Hex, passwordFile: string): Promise<void> {
  const keyFile = resolve(datadir, "account.key");
  await Bun.write(keyFile, privateKey.slice(2));
  await run([GETH_BIN, "--datadir", datadir, "account", "import", "--password", passwordFile, keyFile]);
}
