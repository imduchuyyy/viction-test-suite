import { resolve } from "node:path";
import { type Hex, pad } from "viem";
import { EVM_BIN } from "../config.ts";
import { run } from "../exec.ts";

export interface DeployedState {
  /** Runtime code of the created contract. */
  code: Hex;
  /** Storage after the constructor ran, keyed by raw 32-byte slot, values padded to 32 bytes. */
  storage: Record<Hex, Hex>;
}

interface DumpAccount {
  code?: string;
  storage?: Record<string, string>;
}

/**
 * Run contract creation code (bytecode followed by ABI-encoded constructor args) in vic-geth's
 * `evm` and return the created account's runtime code and storage, ready for a genesis alloc.
 */
export async function evmDeploy(deployData: Hex, workDir: string, label: string): Promise<DeployedState> {
  const codeFile = resolve(workDir, `${label}.deploy.hex`);
  await Bun.write(codeFile, deployData.slice(2));
  const out = await run([EVM_BIN, "--create", "--codefile", codeFile, "--gas", "1000000000", "--dump", "run"]);

  // The dump is a JSON object, followed by the call output on its own line.
  const json = out.slice(out.indexOf("{"), out.lastIndexOf("}") + 1);
  const dump = JSON.parse(json) as { accounts: Record<string, DumpAccount> };
  const created = Object.values(dump.accounts).filter((a) => a.code && a.code !== "0x");
  if (created.length !== 1) {
    throw new Error(`${label}: expected exactly one created contract in the evm dump, got ${created.length}\n${out}`);
  }
  const account = created[0]!;
  const storage: Record<Hex, Hex> = {};
  for (const [slot, value] of Object.entries(account.storage ?? {})) {
    storage[slot as Hex] = pad(`0x${value.replace(/^0x/, "")}`, { size: 32 });
  }
  return { code: `0x${account.code!.replace(/^0x/, "")}`, storage };
}
