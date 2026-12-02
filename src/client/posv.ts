import { type Address, type Hex, getAddress, numberToHex } from "viem";
import { rpc } from "../rpc.ts";

/** Typed wrappers for vic-geth's posv_* namespace (eth/api_posv.go). */

export type BlockRef = { number: number } | { hash: Hex };

const blockNumberParam = (n: number | "latest"): string => (n === "latest" ? n : numberToHex(n));
const blockNumberOrHashParam = (ref: BlockRef) => ("hash" in ref ? { blockHash: ref.hash } : { blockNumber: numberToHex(ref.number) });

/** Call the ByNumber, ByHash, or ByHashOrNumber variant of a posv method, chosen by `variant`. */
function variantCall<T>(url: string, method: string, variant: "number" | "hash" | "hashOrNumber", ref: BlockRef): Promise<T> {
  switch (variant) {
    case "number":
      if (!("number" in ref)) throw new Error(`${method}ByNumber needs a block number`);
      return rpc<T>(url, `posv_${method}ByNumber`, [numberToHex(ref.number)]);
    case "hash":
      if (!("hash" in ref)) throw new Error(`${method}ByHash needs a block hash`);
      return rpc<T>(url, `posv_${method}ByHash`, [ref.hash]);
    case "hashOrNumber":
      return rpc<T>(url, `posv_${method}ByHashOrNumber`, [blockNumberOrHashParam(ref)]);
  }
}

export type Variant = "number" | "hash" | "hashOrNumber";
export const VARIANTS: Variant[] = ["number", "hash", "hashOrNumber"];

const toBig = (v: unknown): bigint => BigInt(String(v));
const lowerKeys = <V>(o: Record<string, V>): Record<Address, V> =>
  Object.fromEntries(Object.entries(o).map(([k, v]) => [getAddress(k), v])) as Record<Address, V>;

export interface EpochRewardResult {
  /** validator -> stakeholder -> amount */
  rewards: Record<Address, Record<Address, bigint>>;
  /** validator -> sign count and reward */
  signers: Record<Address, { sign: number; reward: bigint }>;
}

export async function getReward(url: string, variant: Variant, ref: BlockRef): Promise<EpochRewardResult> {
  const raw = await variantCall<{ rewards: Record<string, Record<string, unknown>> | null; signers: Record<string, { sign: number; reward: unknown }> | null }>(
    url,
    "getReward",
    variant,
    ref,
  );
  const rewards: EpochRewardResult["rewards"] = {};
  for (const [validator, byHolder] of Object.entries(raw.rewards ?? {})) {
    rewards[getAddress(validator)] = Object.fromEntries(Object.entries(byHolder).map(([h, v]) => [getAddress(h), toBig(v)]));
  }
  const signers: EpochRewardResult["signers"] = {};
  for (const [validator, s] of Object.entries(raw.signers ?? {})) {
    signers[getAddress(validator)] = { sign: s.sign, reward: toBig(s.reward) };
  }
  return { rewards, signers };
}

export async function getValidatorPairs(url: string, variant: Variant, ref: BlockRef): Promise<Record<Address, Address>> {
  const raw = await variantCall<Record<string, string>>(url, "getValidatorPairs", variant, ref);
  return Object.fromEntries(Object.entries(raw).map(([k, v]) => [getAddress(k), getAddress(v)])) as Record<Address, Address>;
}

export async function getBlockSigners(url: string, variant: Variant, ref: BlockRef): Promise<Address[]> {
  return (await variantCall<string[]>(url, "getBlockSigners", variant, ref)).map((a) => getAddress(a));
}

export function getBlockFinality(url: string, variant: Variant, ref: BlockRef): Promise<number> {
  return variantCall<number>(url, "getBlockFinality", variant, ref);
}

export async function getValidators(url: string, block: number | "latest"): Promise<Address[]> {
  return (await rpc<string[]>(url, "posv_getValidators", [blockNumberParam(block)])).map((a) => getAddress(a));
}

export interface CandidatesResult {
  success: boolean;
  epoch: number;
  candidates: Record<Address, { status: string; capacity: bigint }>;
}

export async function getCandidates(url: string, epoch: number | "latest"): Promise<CandidatesResult> {
  const raw = await rpc<{ success: boolean; epoch: number; candidates: Record<string, { status: string; capacity: unknown }> }>(
    url,
    "posv_getCandidates",
    [epoch],
  );
  const candidates = lowerKeys(raw.candidates ?? {});
  return {
    success: raw.success,
    epoch: raw.epoch,
    candidates: Object.fromEntries(Object.entries(candidates).map(([k, c]) => [k, { status: c.status, capacity: toBig(c.capacity) }])),
  };
}

export async function getOwnerByCoinbase(url: string, coinbase: Address, ref: BlockRef): Promise<Address> {
  return getAddress(await rpc<string>(url, "posv_getOwnerByCoinbase", [coinbase, blockNumberOrHashParam(ref)]));
}
