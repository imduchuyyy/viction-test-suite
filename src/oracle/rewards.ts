import { type Address, type PublicClient, getAddress, isAddressEqual, zeroAddress } from "viem";
import { rewardWindow } from "../chain/epoch.ts";
import { validatorsFromExtra } from "../chain/header.ts";
import { validatorAbi } from "../contracts/index.ts";
import type { Genesis } from "../genesis/index.ts";
import { forkActive } from "./gas.ts";
import { collectSignatures } from "./signatures.ts";

/**
 * Independent re-computation of the epoch reward paid at a checkpoint, from blocks, receipts,
 * and validator-contract views. Mirrors internal/victionapi/reward.go:
 * CalcRewardPerEpoch, CalcRewardsForValidators, CalcRewardsForStakeholders.
 */

const SECONDS_PER_YEAR = 31_536_000n;

export interface ExpectedReward {
  checkpoint: number;
  totalReward: bigint;
  /** validator -> sign count and reward */
  signers: Map<Address, { sign: number; reward: bigint }>;
  /** validator -> stakeholder -> amount */
  rewards: Map<Address, Map<Address, bigint>>;
  /** stakeholder -> total amount credited at the checkpoint */
  stakeholders: Map<Address, bigint>;
}

/**
 * Whether the signatures of block `n` count towards the reward: every block before TIP2019, from then on only
 * blocks with `n % signInterval == 0` (reward.go CalcRewardsForValidators).
 */
export function countsForReward(n: number, signInterval: number, tip2019Block: unknown): boolean {
  return n % signInterval === 0 || !forkActive(tip2019Block, n);
}

/** Default reward schedule: full, then halved after 2 years, quartered after 5, none after 8. */
export function defaultRewardPerEpoch(rewardPerEpoch: bigint, number: bigint, blocksPerYear: bigint): bigint {
  if (blocksPerYear * 8n <= number) return 0n;
  if (blocksPerYear * 5n <= number) return rewardPerEpoch / 4n;
  if (blocksPerYear * 2n <= number) return rewardPerEpoch / 2n;
  return rewardPerEpoch;
}

/** Saigon extra reward: halves every 4 years from the Saigon block, for 16 years. */
export function saigonRewardPerEpoch(rewardPerEpoch: bigint, saigonBlock: bigint, number: bigint, blocksPerYear: bigint): bigint {
  const years = number >= saigonBlock ? (number - saigonBlock) / blocksPerYear : -1n;
  if (years < 0n || years >= 16n) return 0n;
  return rewardPerEpoch / 2n ** (years / 4n);
}

export function totalRewardAt(genesis: Genesis, checkpoint: number): bigint {
  const { posv, viction, saigonBlock } = genesis.config;
  const blocksPerYear = SECONDS_PER_YEAR / BigInt(posv.period);
  const n = BigInt(checkpoint);
  let total = defaultRewardPerEpoch(BigInt(viction.rewardPerEpoch), n, blocksPerYear);
  if (saigonBlock !== undefined && BigInt(saigonBlock) <= n && viction.saigonRewardPerEpoch !== undefined) {
    total += saigonRewardPerEpoch(BigInt(viction.saigonRewardPerEpoch), BigInt(saigonBlock), n, blocksPerYear);
  }
  return total;
}

/**
 * Expected reward paid at `checkpoint`, or undefined where none is paid.
 *
 * Stakeholders are read at `checkpoint - 1`, the parent state vic-geth passes to CalcRewardPerEpoch
 * (eth/backend_viction.go PosvGetEpochRewards). `client` must serve historical state for the window
 * (an archive node).
 *
 * Before TIP2019 every block of the window counts, not only every `validatorSignInterval`-th, and a voter
 * listed more than once adds its cap to the voters' total once per entry; from TIP2019 (at the checkpoint)
 * each voter counts once (reward.go CalcRewardsForValidators and CalcRewardsForStakeholders).
 */
export async function expectedReward(client: PublicClient, genesis: Genesis, checkpoint: number): Promise<ExpectedReward | undefined> {
  const { posv, viction } = genesis.config;
  const window = rewardWindow(checkpoint, posv.epoch);
  if (!window) return undefined;
  const tip2019 = genesis.config.tip2019Block;
  const blockSigner = getAddress(viction.validatorBlockSignContract);
  const signInterval = viction.validatorSignInterval;

  const checkpointBlock = await client.getBlock({ blockNumber: BigInt(window.validatorsCheckpoint) });
  const validators = validatorsFromExtra(checkpointBlock.extraData);

  const { hashes: blockHashes, signersByHash } = await collectSignatures(client, blockSigner, window.scanFrom, window.scanTo);

  const signers = new Map<Address, { sign: number; reward: bigint }>();
  let signCountTotal = 0;
  for (let n = window.rewardedFrom; n <= window.rewardedTo; n++) {
    if (!countsForReward(n, signInterval, tip2019)) continue;
    const signed = new Set(signersByHash.get(blockHashes.get(n)!) ?? []);
    for (const v of validators) {
      if (!signed.has(v)) continue;
      const entry = signers.get(v) ?? { sign: 0, reward: 0n };
      entry.sign++;
      signers.set(v, entry);
      signCountTotal++;
    }
  }

  const totalReward = totalRewardAt(genesis, checkpoint);
  const rewards = new Map<Address, Map<Address, bigint>>();
  const stakeholders = new Map<Address, bigint>();
  if (signCountTotal === 0) return { checkpoint, totalReward, signers, rewards, stakeholders };

  const rewardPerSign = totalReward / BigInt(signCountTotal);
  const stateBlock = BigInt(checkpoint - 1);
  const read = <T>(functionName: "getCandidateOwner" | "getVoters" | "getVoterCap", args: readonly unknown[]) =>
    client.readContract({ address: getAddress(viction.validatorContract), abi: validatorAbi, functionName, args, blockNumber: stateBlock } as never) as Promise<T>;
  const credit = (map: Map<Address, bigint>, addr: Address, amount: bigint) => map.set(addr, (map.get(addr) ?? 0n) + amount);

  for (const [validator, entry] of signers) {
    entry.reward = rewardPerSign * BigInt(entry.sign);
    const nested = new Map<Address, bigint>();
    const ownerShare = (entry.reward * BigInt(viction.rewardValidatorPercent)) / 100n;
    const owner = getAddress(await read<Address>("getCandidateOwner", [validator]));
    credit(nested, owner, ownerShare);

    const voters = (await read<Address[]>("getVoters", [validator])).map((a) => getAddress(a));
    if (voters.length > 0) {
      const voterTotal = (entry.reward * BigInt(viction.rewardVoterPercent)) / 100n;
      const caps = new Map<Address, bigint>();
      let totalCap = 0n;
      const dedupe = forkActive(tip2019, checkpoint);
      for (const voter of voters) {
        if (caps.has(voter) && dedupe) continue; // TIP2019: each voter counted once
        const cap = await read<bigint>("getVoterCap", [validator, voter]);
        caps.set(voter, cap);
        totalCap += cap;
      }
      if (totalCap > 0n) {
        for (const [voter, cap] of caps) if (cap > 0n) credit(nested, voter, (voterTotal * cap) / totalCap);
      }
    }

    const foundation = getAddress(viction.rewardFoundationAddress);
    if (!isAddressEqual(foundation, zeroAddress) && viction.rewardFoundationPercent > 0) {
      credit(nested, foundation, (entry.reward * BigInt(viction.rewardFoundationPercent)) / 100n);
    }
    rewards.set(validator, nested);
    for (const [holder, amount] of nested) credit(stakeholders, holder, amount);
  }
  return { checkpoint, totalReward, signers, rewards, stakeholders };
}
