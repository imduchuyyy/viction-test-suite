import { type Address, type Hex, hexToBigInt, keccak256, numberToHex, pad } from "viem";
import { mappingSlot, slotKey } from "./vrc25.ts";

/** Storage slots of the randomize contract, as vic-geth reads them (`vicRandomizeStorageMap`, core/state/state_viction.go). */
export const RANDOMIZE_SLOTS = { randomSecret: 0n, randomOpening: 1n } as const;

/**
 * Genesis storage holding `secrets` as `validator`'s `randomSecret` (`mapping(address => bytes32[])`):
 * the array length at keccak256(validator . slot), entry i at keccak256(lengthSlot) + i.
 */
export function randomizeSecretStorage(validator: Address, secrets: Hex[]): Record<Hex, Hex> {
  const lengthSlot = mappingSlot(validator, RANDOMIZE_SLOTS.randomSecret);
  const first = hexToBigInt(keccak256(lengthSlot));
  const storage: Record<Hex, Hex> = { [lengthSlot]: numberToHex(secrets.length, { size: 32 }) };
  secrets.forEach((secret, i) => {
    storage[slotKey(first + BigInt(i))] = pad(secret, { size: 32 });
  });
  return storage;
}
