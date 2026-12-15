import type { Address } from "viem";

/**
 * Rotation offset of the creator -> attestor pairing at block `number`, for `n` validators: 0 before
 * TIPRandomize, ((number % epoch) / n) % n from it on.
 */
export function pairOffset(number: number, epoch: number, n: number, randomizeActive = true): number {
  return randomizeActive ? Math.floor((number % epoch) / n) % n : 0;
}

/**
 * Expected creator -> attestor pairs for block `number`, from the validators and attestor indices
 * of its checkpoint header. Mirrors getCreatorAttestorPairs in internal/victionapi/validator.go;
 * `randomizeActive` is IsTIPRandomize(number), true unless the profile schedules the fork later.
 */
export function expectedPairs(validators: Address[], attestorIndices: number[], number: number, epoch: number, randomizeActive = true): Map<Address, Address> {
  const n = validators.length;
  if (n === 0) return new Map();
  if (n > attestorIndices.length) throw new Error(`${n} validators but only ${attestorIndices.length} attestor indices`);
  const offset = pairOffset(number, epoch, n, randomizeActive);
  return new Map(validators.map((v, i) => [v, validators[((attestorIndices[i]! % n) + offset) % n]!]));
}
