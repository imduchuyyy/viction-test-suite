import type { Address } from "viem";

/**
 * Expected creator -> attestor pairs for block `number`, from the validators and attestor indices
 * of its checkpoint header. Mirrors getCreatorAttestorPairs in internal/victionapi/validator.go,
 * with TIPRandomize active (the rotation offset applies).
 */
export function expectedPairs(validators: Address[], attestorIndices: number[], number: number, epoch: number): Map<Address, Address> {
  const n = validators.length;
  if (n === 0) return new Map();
  if (n > attestorIndices.length) throw new Error(`${n} validators but only ${attestorIndices.length} attestor indices`);
  const offset = Math.floor((number % epoch) / n) % n;
  return new Map(validators.map((v, i) => [v, validators[((attestorIndices[i]! % n) + offset) % n]!]));
}
