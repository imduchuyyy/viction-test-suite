import { resolve } from "node:path";
import { type Address, type Hex, bytesToHex, concatHex, encodeDeployData, getAddress, hexToBigInt, numberToHex, pad, parseEther, zeroAddress, zeroHash } from "viem";
import { VIC_GETH_PATH } from "../config.ts";
import { EXTRA_SEAL, EXTRA_VANITY } from "../chain/header.ts";
import { loadBlockSignerArtifact, loadFungibleTokenArtifact, loadRandomizeArtifact, loadValidatorArtifact, loadZeroGasArtifact } from "../contracts/index.ts";
import { encryptRandomize, patchRandomizeWindows, randomizeOpeningStorage, randomizeSecretStorage } from "../contracts/randomize.ts";
import { ZERO_GAS_SLOTS, arraySlot, fungibleTokenStorage, mappingSlot, slotKey, vrc25FixtureCode, vrc25FixtureStorage } from "../contracts/vrc25.ts";
import type { Profile, Vrc25Profile } from "../profile.ts";
import { type Accounts, labelAccount } from "./accounts.ts";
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
  vrc25RegistryContract?: Address;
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
  for (const fixture of profile.randomizeSecrets ?? []) {
    const validator = validators[fixture.validator];
    if (!validator) throw new Error(`randomizeSecrets: no genesis validator ${fixture.validator}`);
    const encrypted = fixture.encrypt
      ? fixture.encrypt.plaintexts.map((text) => encryptRandomize(asciiBytes(fixture.encrypt!.key, 32, "key"), text, asciiBytes(fixture.encrypt!.iv, 16, "iv")))
      : [];
    Object.assign(randomizeState.storage, randomizeSecretStorage(validator, [...fixture.secrets, ...encrypted]));
    if (fixture.opening !== undefined) {
      Object.assign(randomizeState.storage, randomizeOpeningStorage(validator, bytesToHex(asciiBytes(fixture.opening, 32, "opening"))));
    }
  }
  if (profile.randomizeWindows) {
    randomizeState.code = patchRandomizeWindows(randomizeState.code, {
      epoch: profile.posv.epoch,
      commit: Number(viction.randomizerCommitNthBlock),
      reveal: Number(viction.randomizerRevealNthBlock),
    });
  }

  const funded = numberToHex(parseEther(profile.fundedBalance));
  const alloc: Record<Address, GenesisAccount> = {
    [getAddress(viction.validatorContract)]: {
      balance: numberToHex(cap * BigInt(validators.length)),
      ...validatorState,
    },
    [getAddress(viction.validatorBlockSignContract)]: { balance: "0x0", ...blockSignerState },
    [getAddress(viction.randomizerContract)]: { balance: "0x0", ...randomizeState },
  };
  for (const account of [accounts.owner, ...accounts.validators, ...accounts.testAccounts, ...accounts.standby]) {
    alloc[account.address] = { balance: funded };
  }
  if (profile.vrc25) Object.assign(alloc, await vrc25Alloc(profile.vrc25, viction, accounts, workDir));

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

/** The bytes of an ASCII string of exactly `length` characters (randomize keys, IVs, and openings). */
function asciiBytes(text: string, length: number, what: string): Uint8Array {
  const bytes = new TextEncoder().encode(text);
  if (bytes.length !== length || text.length !== length) throw new Error(`randomizeSecrets: ${what} ${JSON.stringify(text)} must be ${length} ASCII characters`);
  return bytes;
}

/**
 * The VRC25 registry, deployed from vic-geth's shipped ZeroGas bytecode at `vrc25RegistryContract`,
 * and the fixture token with its issuer, minFee, and one holder's balance. The token is not
 * registered: scenarios register it with the registry's apply(token).
 */
async function vrc25Alloc(cfg: Vrc25Profile, viction: VictionConfig, accounts: Accounts, workDir: string): Promise<Record<Address, GenesisAccount>> {
  if (!viction.vrc25RegistryContract) throw new Error("vrc25 profile: the viction config has no vrc25RegistryContract");
  const artifact = await loadZeroGasArtifact();
  const registryState = await evmDeploy(
    encodeDeployData({ abi: artifact.abi, bytecode: artifact.bytecode, args: [parseEther(cfg.registryMinCap)] }),
    workDir,
    "zerogas",
  );
  const issuer = accounts.testAccounts[cfg.issuerAccount];
  const holder = accounts.testAccounts[cfg.holderAccount];
  if (!issuer || !holder) throw new Error(`vrc25 profile: no test account at index ${cfg.issuerAccount} or ${cfg.holderAccount}`);
  // The fee moves from the holder to the issuer; with one account the oracle's expectation is meaningless.
  if (issuer.address === holder.address) throw new Error("vrc25 profile: issuerAccount and holderAccount must differ");
  const alloc: Record<Address, GenesisAccount> = {
    [getAddress(viction.vrc25RegistryContract)]: { balance: "0x0", ...registryState },
    [getAddress(cfg.token)]: {
      balance: "0x0",
      code: vrc25FixtureCode(),
      storage: vrc25FixtureStorage(issuer.address, parseEther(cfg.minFee), holder.address, parseEther(cfg.holderBalance)),
    },
  };
  if (cfg.fungibleTokens?.length) {
    const tokenArtifact = await loadFungibleTokenArtifact();
    const registry = alloc[getAddress(viction.vrc25RegistryContract)]!;
    const gasPrice = BigInt(String(viction.vrc25GasPrice ?? 0));
    let registered = Number(hexToBigInt(registryState.storage[slotKey(ZERO_GAS_SLOTS.tokens)] ?? "0x0"));
    let registryBalance = 0n;
    for (const [i, token] of cfg.fungibleTokens.entries()) {
      const tokenIssuer = accounts.testAccounts[token.issuerAccount];
      if (!tokenIssuer) throw new Error(`vrc25 profile: fungible token ${token.address} has no test account ${token.issuerAccount}`);
      // The constructor writes only name, symbol, and decimals; issuer, minFee, and balances are set in storage.
      const deployed = await evmDeploy(
        encodeDeployData({ abi: tokenArtifact.abi, bytecode: tokenArtifact.bytecode, args: [`Test Token ${i + 1}`, `TT${i + 1}`, 18] }),
        workDir,
        `fungibletoken-${i}`,
      );
      const balances = new Map<Address, bigint>();
      for (const [holderRef, amount] of Object.entries(token.balances)) balances.set(resolveHolder(holderRef, accounts), parseEther(amount));
      alloc[getAddress(token.address)] = {
        balance: "0x0",
        code: deployed.code,
        storage: { ...deployed.storage, ...fungibleTokenStorage(tokenIssuer.address, parseEther(token.minFee), balances) },
      };
      if (token.genesisCapacityGas !== undefined) {
        if (gasPrice === 0n) throw new Error("vrc25 profile: genesisCapacityGas needs viction.vrc25GasPrice");
        const capacity = BigInt(token.genesisCapacityGas) * gasPrice;
        registry.storage![mappingSlot(getAddress(token.address), ZERO_GAS_SLOTS.tokensState)] = numberToHex(capacity, { size: 32 });
        registry.storage![arraySlot(ZERO_GAS_SLOTS.tokens, registered)] = pad(getAddress(token.address), { size: 32 }).toLowerCase() as Hex;
        registered++;
        registryBalance += capacity;
      }
    }
    if (registered > 0) registry.storage![slotKey(ZERO_GAS_SLOTS.tokens)] = numberToHex(registered, { size: 32 });
    registry.balance = numberToHex(registryBalance);
  }
  return alloc;
}

/** A VRC25 balance holder: `test:<i>` is test account i, `key:<label>` the account of private key keccak256(label). */
export function resolveHolder(ref: string, accounts: Accounts): Address {
  const [kind, ...rest] = ref.split(":");
  const value = rest.join(":");
  if (kind === "test") {
    const account = accounts.testAccounts[Number(value)];
    if (!account || !/^\d+$/.test(value)) throw new Error(`vrc25 profile: no test account ${JSON.stringify(value)}`);
    return account.address;
  }
  if (kind === "key" && value.length > 0) return labelAccount(value).address;
  throw new Error(`vrc25 profile: holder ${JSON.stringify(ref)} is neither test:<index> nor key:<label>`);
}
