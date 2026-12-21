import { resolve } from "node:path";
import type { Hex } from "viem";
import { GETH_BIN } from "./config.ts";
import { run } from "./exec.ts";


/** Initialise a datadir from a genesis file and return the genesis hash stored in it. */
export async function initDatadir(datadir: string, genesisPath: string): Promise<Hex> {
  await run([GETH_BIN, "--datadir", datadir, "init", genesisPath]);
  const out = await run([GETH_BIN, "--datadir", datadir, "db", "get", canonicalHashKey(0)]);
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

/** rawdb canonical-hash key of block n: "h" + uint64(n) big-endian + "n". */
export function canonicalHashKey(n: number): Hex {
  return `0x68${BigInt(n).toString(16).padStart(16, "0")}6e`;
}

/** Canonical hash of block n in a stopped node's datadir, or undefined when it has none. */
export async function canonicalHash(datadir: string, n: number): Promise<Hex | undefined> {
  const out = await run([GETH_BIN, "--datadir", datadir, "db", "get", canonicalHashKey(n)]).catch((err: Error) => {
    if (/not found/i.test(err.message)) return "";
    throw err;
  });
  return out.match(/: (0x[0-9a-f]{64})\s*$/)?.[1] as Hex | undefined;
}

/** `geth export`: write blocks first..last (all when omitted) of a stopped node's datadir to an RLP file; returns geth's output. */
export async function exportChain(datadir: string, file: string, first?: number, last?: number, timeoutMs = 120_000): Promise<string> {
  const range = first !== undefined && last !== undefined ? [String(first), String(last)] : [];
  return runBoth([GETH_BIN, "--datadir", datadir, "export", file, ...range], timeoutMs);
}

/**
 * `geth import`: import an RLP block file into a stopped node's datadir (initialised with the genesis); returns
 * geth's output. On timeout the import is killed, so no geth outlives the call (blocker 3 stalls an import
 * batch that holds a checkpoint and its parent for about 20 minutes).
 */
export async function importChain(datadir: string, file: string, timeoutMs = 180_000): Promise<string> {
  return runBoth([GETH_BIN, "--datadir", datadir, "import", file], timeoutMs);
}

/**
 * Run a command and return stdout and stderr together (geth logs to stderr). Throws on a non-zero exit, and
 * after `timeoutMs` kills the process and throws with the end of its output.
 */
async function runBoth(cmd: string[], timeoutMs: number): Promise<string> {
  const proc = Bun.spawn(cmd, { stdout: "pipe", stderr: "pipe" });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    proc.kill("SIGKILL");
  }, timeoutMs);
  try {
    const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    const output = `${stdout}${stderr}`;
    if (timedOut) throw new Error(`timed out after ${timeoutMs}ms: ${cmd.join(" ")}\n${output.slice(-3000)}`);
    if (code !== 0) throw new Error(`command failed (exit ${code}): ${cmd.join(" ")}\n${output.slice(-3000)}`);
    return output;
  } finally {
    clearTimeout(timer);
  }
}
