import { mkdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { BIN_DIR, EVM_BIN, GETH_BIN, GO, VIC_GETH_PATH } from "../config.ts";
import { run } from "../exec.ts";

const BUILD_INFO = resolve(BIN_DIR, "BUILD_INFO");

export interface BuildInfo {
  vicGethPath: string;
  commit: string;
  dirty: boolean;
  go: string;
  builtAt: string;
}

/** Build geth and evm from the vic-geth checkout into .run/bin. */
export async function build(): Promise<BuildInfo> {
  if (!existsSync(resolve(VIC_GETH_PATH, "go.mod"))) {
    throw new Error(`VIC_GETH_PATH is not a vic-geth checkout: ${VIC_GETH_PATH}`);
  }
  await mkdir(BIN_DIR, { recursive: true });
  for (const [pkg, out] of [
    ["./cmd/geth", GETH_BIN],
    ["./cmd/evm", EVM_BIN],
  ] as const) {
    console.log(`[build] ${GO} build -o ${out} ${pkg}`);
    await run([GO, "build", "-o", out, pkg], { cwd: VIC_GETH_PATH });
  }
  const info: BuildInfo = {
    vicGethPath: VIC_GETH_PATH,
    commit: (await run(["git", "rev-parse", "HEAD"], { cwd: VIC_GETH_PATH })).trim(),
    dirty: (await run(["git", "status", "--porcelain"], { cwd: VIC_GETH_PATH })).trim() !== "",
    go: GO,
    builtAt: new Date().toISOString(),
  };
  await Bun.write(BUILD_INFO, JSON.stringify(info, null, 2));
  console.log(`[build] vic-geth ${info.commit}${info.dirty ? " (dirty)" : ""}`);
  return info;
}

/** Read the info of the last build; throws if the binaries are missing. */
export async function readBuildInfo(): Promise<BuildInfo> {
  for (const bin of [GETH_BIN, EVM_BIN, BUILD_INFO]) {
    if (!existsSync(bin)) throw new Error(`missing ${bin}; run \`bun run build\` first`);
  }
  return Bun.file(BUILD_INFO).json();
}
