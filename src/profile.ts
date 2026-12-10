import { resolve } from "node:path";
import { ROOT } from "./config.ts";

/** A network profile: topology, consensus params, forks, and Viction overrides. */
export interface Profile {
  /** Number of genesis validators. */
  validators: number;
  /**
   * Number of standby validator nodes: they run with --mine and a funded etherbase, but are not
   * genesis candidates, so they create blocks only after a scenario makes them validators.
   */
  standbyValidators?: number;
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
  /** When set, the genesis also holds the VRC25 registry and a fixture VRC25 token. */
  vrc25?: Vrc25Profile;
  /**
   * Secrets written into the randomize contract's genesis storage, as if each validator had called
   * setSecret. Lets a scenario plant a secret before the first checkpoint: the shipped contract only
   * accepts setSecret when block.number % 900 is 800..849.
   */
  randomizeSecrets?: RandomizeSecretsProfile[];
}

/** One validator's genesis randomize secrets. */
export interface RandomizeSecretsProfile {
  /** Index into the genesis validators. */
  validator: number;
  /** The bytes32 entries of its secret array. */
  secrets: `0x${string}`[];
}

/** VRC25 genesis setup. Token amounts are in whole tokens (18 decimals); VIC amounts in VIC. */
export interface Vrc25Profile {
  /** Address of the fixture token. */
  token: string;
  /** Index into the test accounts of the token's issuer. */
  issuerAccount: number;
  /** Index into the test accounts of the account holding the token. */
  holderAccount: number;
  /** The token's minFee. */
  minFee: string;
  /** The holder's genesis token balance. */
  holderBalance: string;
  /** The registry's minCap constructor argument, in VIC. */
  registryMinCap: string;
  /** VIC the issuer sends with the registry's apply(token). */
  applyValue: string;
}

export async function loadProfile(name = "default"): Promise<Profile> {
  return Bun.file(resolve(ROOT, "profiles", `${name}.json`)).json();
}
