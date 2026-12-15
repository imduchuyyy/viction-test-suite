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
  /**
   * Number of late nodes: non-mining full nodes initialised from the genesis but not started with the
   * network; a scenario starts them with startLateNode (DAT-1, DAT-3).
   */
  lateNodes?: number;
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
  /**
   * Replace the randomize contract's hardcoded windows (900 / 800 / 850) in its genesis code with
   * `posv.epoch`, `randomizerCommitNthBlock`, and `randomizerRevealNthBlock`, so validators' setSecret and
   * setOpening succeed in the phases they are sent in (CON-7; the SPEC §4.3 exception).
   */
  randomizeWindows?: boolean;
}

/** One validator's genesis randomize secrets. */
export interface RandomizeSecretsProfile {
  /** Index into the genesis validators. */
  validator: number;
  /** The bytes32 entries of its secret array, as stored. */
  secrets: `0x${string}`[];
  /**
   * Plaintexts the generator encrypts as vic-geth's validators do (AES-256-CFB, IV in front, base64url,
   * left-padded to bytes32) and appends to `secrets`. `key` is 32 characters and `iv` 16 characters; the IV
   * is fixed so the genesis is the same on every run.
   */
  encrypt?: { key: string; iv: string; plaintexts: string[] };
  /** Its `randomOpening`: a 32-character string, stored as its bytes (vic-geth sends the AES key itself). */
  opening?: string;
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
  /** Working VRC25 tokens: vic-geth's shipped FungibleToken, with balances set in genesis (EXE-4, EXE-5). */
  fungibleTokens?: FungibleTokenProfile[];
}

/**
 * A working VRC25 token in genesis: vic-geth's FungibleToken runtime with its issuer, minFee, balances, and
 * totalSupply written into storage. Amounts are whole tokens (18 decimals).
 */
export interface FungibleTokenProfile {
  address: string;
  /** Index into the test accounts of the token's issuer. */
  issuerAccount: number;
  minFee: string;
  /**
   * Balance per holder. A holder is `test:<i>` (test account i) or `key:<label>`: the account of the private
   * key keccak256(label), which gets no VIC.
   */
  balances: Record<string, string>;
  /**
   * When set, the token is registered in genesis with a capacity of this many gas units × vrc25GasPrice; the
   * registry's VIC balance and `tokens` array include it.
   */
  genesisCapacityGas?: number;
}

export async function loadProfile(name = "default"): Promise<Profile> {
  return Bun.file(resolve(ROOT, "profiles", `${name}.json`)).json();
}
