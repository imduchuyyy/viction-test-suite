import { resolve } from "node:path";
import { type Address, type Hex, concatHex, encodeDeployData, getAddress, numberToHex, pad, parseEther, zeroAddress, zeroHash } from "viem";
import { VIC_GETH_PATH } from "../config.ts";
import { EXTRA_SEAL, EXTRA_VANITY } from "../chain/header.ts";
import { loadBlockSignerArtifact, loadRandomizeArtifact, loadValidatorArtifact } from "../contracts/index.ts";
import type { Profile } from "../profile.ts";
import type { Accounts } from "./accounts.ts";
import { evmDeploy } from "./evmDeploy.ts";

export interface GenesisAccount {
  balance: Hex;
  code?: Hex;
  storage?: Record<Hex, Hex>;
}

/** The `viction` section of vic-geth's ChainConfig (params.VictionConfig), as JSON. */
export type VictionConfig = Record<string, unknown> & {
  validatorContract: Address;
  validatorBlockSignContract: Address;
  randomizerContract: Address;
  rewardFoundationAddress: Address;
  rewardPerEpoch: string;
  saigonRewardPerEpoch?: string;
  rewardValidatorPercent: number;
  rewardVoterPercent: number;
  rewardFoundationPercent: number;
  validatorSignInterval: number;
};

export interface Genesis {
  config: Record<string, unknown> & {
    chainId: number;
    posv: Profile["posv"];
    viction: VictionConfig;
    saigonBlock?: number;
  };
  nonce: Hex;
  timestamp: Hex;
  extraData: Hex;
  gasLimit: Hex;
  difficulty: Hex;
  mixHash: Hex;
  coinbase: Address;
  number: Hex;
  gasUsed: Hex;
  parentHash: Hex;
  alloc: Record<Address, GenesisAccount>;
}

/**
 * Build a PoSV genesis that vic-geth reads directly: chain config with vic-geth's own keys, the
 * validator list in extraData, and the system contracts deployed by vic-geth's `evm`.
 */
export async function generateGenesis(profile: Profile, accounts: Accounts, workDir: string): Promise<Genesis> {
  const chainspec = await Bun.file(resolve(VIC_GETH_PATH, "params", "chainspecs", `${profile.victionBase}.json`)).json();
  const viction = { ...chainspec.viction, ...profile.viction } as VictionConfig;
  const validators = accounts.validators.map((v) => v.address);
  const vc = profile.validatorContract;
  const cap = parseEther(vc.candidateCap);

  const validatorArtifact = await loadValidatorArtifact();
  const validatorState = await evmDeploy(
    encodeDeployData({
      abi: validatorArtifact.abi,
      bytecode: validatorArtifact.bytecode,
      args: [
        validators,
        validators.map(() => cap),
        accounts.owner.address,
        parseEther(vc.minCandidateCap),
        parseEther(vc.minVoterCap),
        BigInt(vc.maxValidatorNumber),
        BigInt(vc.candidateWithdrawDelay),
        BigInt(vc.voterWithdrawDelay),
      ],
    }),
    workDir,
    "validator",
  );
  const blockSignerArtifact = await loadBlockSignerArtifact();
  const blockSignerState = await evmDeploy(
    encodeDeployData({ abi: blockSignerArtifact.abi, bytecode: blockSignerArtifact.bytecode, args: [BigInt(profile.posv.epoch)] }),
    workDir,
    "blocksigner",
  );
  const randomizeArtifact = await loadRandomizeArtifact();
  const randomizeState = await evmDeploy(
    encodeDeployData({ abi: randomizeArtifact.abi, bytecode: randomizeArtifact.bytecode }),
    workDir,
    "randomize",
  );

  const funded = numberToHex(parseEther(profile.fundedBalance));
  const alloc: Record<Address, GenesisAccount> = {
    [getAddress(viction.validatorContract)]: {
      balance: numberToHex(cap * BigInt(validators.length)),
      ...validatorState,
    },
    [getAddress(viction.validatorBlockSignContract)]: { balance: "0x0", ...blockSignerState },
    [getAddress(viction.randomizerContract)]: { balance: "0x0", ...randomizeState },
  };
  for (const account of [accounts.owner, ...accounts.validators, ...accounts.testAccounts]) {
    alloc[account.address] = { balance: funded };
  }

  return {
    config: { chainId: profile.chainId, ...profile.forks, posv: profile.posv, viction },
    nonce: "0x0",
    timestamp: "0x0",
    extraData: concatHex([pad("0x", { size: EXTRA_VANITY }), ...validators, pad("0x", { size: EXTRA_SEAL })]),
    gasLimit: numberToHex(profile.gasLimit),
    difficulty: "0x1",
    mixHash: zeroHash,
    coinbase: zeroAddress,
    number: "0x0",
    gasUsed: "0x0",
    parentHash: zeroHash,
    alloc,
  };
}
