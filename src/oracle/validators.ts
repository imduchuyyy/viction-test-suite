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
  return ranked.slice(0, max).map((r) => r.candidate);
}
