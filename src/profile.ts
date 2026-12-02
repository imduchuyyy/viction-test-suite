import { resolve } from "node:path";
import { ROOT } from "./config.ts";

/** A network profile: topology, consensus params, forks, and Viction overrides. */
export interface Profile {
  /** Number of genesis validators. */
  validators: number;
  chainId: number;
  gasLimit: number;
  posv: { period: number; epoch: number; gap: number };
  /** Fork activation blocks, using vic-geth's ChainConfig JSON keys. */
  forks: Record<string, number>;
  /** vic-geth chainspec (params/chainspecs/<name>.json) whose `viction` section is the base. */
  victionBase: string;
  /** Overrides applied on top of the base `viction` section. */
  viction: Record<string, unknown>;
  /** Validator contract constructor params; amounts in VIC. */
  validatorContract: {
    candidateCap: string;
    minCandidateCap: string;
    minVoterCap: string;
    maxValidatorNumber: number;
    candidateWithdrawDelay: number;
    voterWithdrawDelay: number;
  };
  /** Genesis balance of each funded account, in VIC. */
  fundedBalance: string;
}

export async function loadProfile(name = "default"): Promise<Profile> {
  return Bun.file(resolve(ROOT, "profiles", `${name}.json`)).json();
}
