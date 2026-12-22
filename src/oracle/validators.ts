import { type Address, type PublicClient, getAddress, zeroAddress } from "viem";
import { validatorAbi } from "../contracts/index.ts";
import type { Genesis } from "../genesis/index.ts";

/**
 * Validators the checkpoint after gap block `gapBlock` must list, before penalties are removed: the
 * candidates in the validator contract's state after `gapBlock`, without the zero entries a resign
 * leaves, ranked by capacity (highest first), at most `validatorMaxCount`. Mirrors GetValidators in
 * internal/victionapi/validator.go, the list UpdateValidators stores at the gap block.
 */
export async function expectedNextValidators(client: PublicClient, genesis: Genesis, gapBlock: number): Promise<Address[]> {
  return (await rankNextValidators(client, genesis, gapBlock)).map((r) => r.candidate);
}

/** A candidate and its capacity, as `rankNextValidators` ranks them. */
export interface RankedCandidate {
  candidate: Address;
  cap: bigint;
}

/** `expectedNextValidators` with each candidate's capacity; candidates with equal capacity keep contract order. */
export async function rankNextValidators(client: PublicClient, genesis: Genesis, gapBlock: number): Promise<RankedCandidate[]> {
  const address = getAddress(genesis.config.viction.validatorContract);
  const blockNumber = BigInt(gapBlock);
  const max = Number(genesis.config.viction.validatorMaxCount);
  if (!Number.isInteger(max) || max <= 0) throw new Error(`invalid viction.validatorMaxCount: ${genesis.config.viction.validatorMaxCount}`);

  const candidates = (await client.readContract({ address, abi: validatorAbi, functionName: "getCandidates", blockNumber }))
    .map((a) => getAddress(a))
    .filter((a) => a !== zeroAddress);
  const ranked = await Promise.all(
    candidates.map(async (candidate) => ({
      candidate,
      cap: await client.readContract({ address, abi: validatorAbi, functionName: "getCandidateCap", args: [candidate], blockNumber }),
    })),
  );
  ranked.sort((a, b) => (a.cap > b.cap ? -1 : a.cap < b.cap ? 1 : 0));
  // vic-geth's order among equal caps is not specified, so a cut through a tie has no single answer.
  if (ranked.length > max && ranked[max - 1]!.cap === ranked[max]!.cap) {
    throw new Error(`validatorMaxCount ${max} cuts through candidates with equal capacity at block ${gapBlock}`);
  }
  return ranked.slice(0, max);
}

/**
 * Why `got` does not match the ranking `want` when order among equal capacities is ignored, or undefined when
 * it matches: the same candidates, and at every position a candidate with the capacity ranked there.
 * vic-geth sorts with sort.SliceStable and the non-strict comparator `Cmp >= 0`, which reorders ties; legacy
 * victionchain sorts the same way and the election depends on it, so the tie order is not asserted
 * (RPC-1 decided behaviour, 2026-12-21).
 */
export function rankingMismatch(got: Address[], want: RankedCandidate[]): string | undefined {
  if (got.length !== want.length) return `${got.length} candidates, want ${want.length}`;
  const capOf = new Map(want.map((r) => [r.candidate.toLowerCase(), r.cap]));
  const seen = new Set<string>();
  for (const [i, candidate] of got.entries()) {
    const key = candidate.toLowerCase();
    const cap = capOf.get(key);
    if (cap === undefined) return `${candidate} at ${i} is not an expected candidate`;
    if (seen.has(key)) return `${candidate} appears twice`;
    seen.add(key);
    if (cap !== want[i]!.cap) return `${candidate} at ${i} has cap ${cap}, want cap ${want[i]!.cap} there`;
  }
  return undefined;
}
