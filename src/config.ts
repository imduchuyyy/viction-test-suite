import { resolve } from "node:path";

/** Root of this repository. */
export const ROOT = resolve(import.meta.dir, "..");

/** Working directory for binaries, runs, and logs (gitignored). */
export const RUN_ROOT = resolve(ROOT, ".run");

/** Built binaries (geth, evm). */
export const BIN_DIR = resolve(RUN_ROOT, "bin");
export const GETH_BIN = resolve(BIN_DIR, "geth");
export const EVM_BIN = resolve(BIN_DIR, "evm");

/** vic-geth checkout under test. */
export const VIC_GETH_PATH = resolve(process.env.VIC_GETH_PATH ?? resolve(ROOT, "../vic-geth"));

/** Go command used to build vic-geth; the project supports Go up to 1.18. */
export const GO = process.env.GO ?? "go1.18.10";

/** First port of the port range used by the network. */
export const PORT_BASE = Number(process.env.PORT_BASE ?? 21000);

/** geth log verbosity (0-5) for every node. */
export const GETH_VERBOSITY = process.env.GETH_VERBOSITY ?? "3";

/** Leave the network running after tests, for debugging. */
export const KEEP_NETWORK = process.env.KEEP_NETWORK === "1";
