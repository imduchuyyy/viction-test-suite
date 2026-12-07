import { type Address, type PublicClient, getAddress, hexToBigInt, zeroAddress } from "viem";
import { VRC25_SLOTS, ZERO_GAS_SLOTS, mappingSlot, slotKey } from "../contracts/vrc25.ts";

/** A VRC25 token's fee-related state at one block, read from raw storage. */
export interface Vrc25State {
  issuer: Address;
  minFee: bigint;
  holderBalance: bigint;
  issuerBalance: bigint;
  /** The token's remaining capacity in the registry (`tokensState[token]`). */
  capacity: bigint;
}

async function readWord(client: PublicClient, address: Address, slot: `0x${string}`, blockNumber: bigint): Promise<bigint> {
  const value = await client.getStorageAt({ address, slot, blockNumber });
  return value === undefined || value === "0x" ? 0n : hexToBigInt(value);
}

/** Read the token's issuer, minFee, the holder's and issuer's balances, and its registry capacity at `blockNumber`. */
export async function readVrc25State(client: PublicClient, registry: Address, token: Address, holder: Address, blockNumber: bigint): Promise<Vrc25State> {
  const issuerWord = await readWord(client, token, slotKey(VRC25_SLOTS.issuer), blockNumber);
  const issuer = getAddress(`0x${issuerWord.toString(16).padStart(40, "0")}`);
  return {
    issuer,
    minFee: await readWord(client, token, slotKey(VRC25_SLOTS.minFee), blockNumber),
    holderBalance: await readWord(client, token, mappingSlot(holder, VRC25_SLOTS.balances), blockNumber),
    issuerBalance: await readWord(client, token, mappingSlot(issuer, VRC25_SLOTS.balances), blockNumber),
    capacity: await readWord(client, registry, mappingSlot(token, ZERO_GAS_SLOTS.tokensState), blockNumber),
  };
}

/**
 * Token fee a failed sponsored transaction moves from the sender to the issuer, given the state
 * before it. Follows vic-geth's `PayTxFeeUsingToken` (core/zero_gas.go): nothing without an issuer
 * or with a zero sender balance, otherwise minFee capped at the sender's balance.
 * Assumes vic-geth's `processZeroGas` charges at all: the transaction failed and the token's
 * capacity after it still exceeds gasUsed × vrc25GasPrice. Not modelled here; a caller must ensure
 * it (EXE-8 does, with a capacity of 1e19 wei against about 6e12 per call).
 */
export function expectedTokenFee(before: Vrc25State): bigint {
  if (before.issuer === zeroAddress || before.holderBalance === 0n) return 0n;
  return before.minFee < before.holderBalance ? before.minFee : before.holderBalance;
}
