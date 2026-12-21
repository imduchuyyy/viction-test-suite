import { type Address, type Hex, concatHex, encodeAbiParameters, hexToBigInt, keccak256, numberToHex, pad, toFunctionSelector } from "viem";

/** Storage slots of a VRC25 token, as vic-geth reads them (`vicVRC25StorageMap`, core/state/state_viction.go). */
export const VRC25_SLOTS = { balances: 0n, minFee: 1n, issuer: 2n, allowed: 3n, totalSupply: 4n } as const;

/** Storage slots of the VRC25 registry (ZeroGas contract), as vic-geth reads them (`vicZeroGasStorageMap`). */
export const ZERO_GAS_SLOTS = { minCap: 0n, tokens: 1n, tokensState: 2n } as const;

/** Raw 32-byte storage key of a plain slot. */
export function slotKey(slot: bigint): Hex {
  return numberToHex(slot, { size: 32 });
}

/** Storage key of `mapping(address => ...)` entry `key` whose mapping sits at `slot`: keccak256(key . slot). */
export function mappingSlot(key: Address, slot: bigint): Hex {
  return keccak256(encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [key, slot]));
}

/**
 * Runtime code of the fixture token: `issuer()` returns the address in slot 2, every other call
 * reverts. Hand-assembled; vic-geth ships no VRC25 token bytecode.
 *
 *   0x00 PUSH1 0 CALLDATALOAD PUSH1 0xe0 SHR      selector
 *   0x06 PUSH4 issuer() EQ PUSH1 0x13 JUMPI
 *   0x0f PUSH1 0 DUP1 REVERT
 *   0x13 JUMPDEST PUSH1 2 SLOAD PUSH1 0 MSTORE PUSH1 0x20 PUSH1 0 RETURN
 */
export function vrc25FixtureCode(): Hex {
  return concatHex(["0x60003560e01c63", toFunctionSelector("issuer()"), "0x14601357600080fd5b60025460005260206000f3"]);
}

/** Genesis storage of the fixture token: its issuer, its minFee, and one holder's balance. */
export function vrc25FixtureStorage(issuer: Address, minFee: bigint, holder: Address, holderBalance: bigint): Record<Hex, Hex> {
  return {
    [slotKey(VRC25_SLOTS.issuer)]: pad(issuer, { size: 32 }),
    [slotKey(VRC25_SLOTS.minFee)]: numberToHex(minFee, { size: 32 }),
    [mappingSlot(holder, VRC25_SLOTS.balances)]: numberToHex(holderBalance, { size: 32 }),
  };
}

/** Storage key of entry `index` of the dynamic array whose length sits at `slot`: keccak256(slot) + index. */
export function arraySlot(slot: bigint, index: number): Hex {
  return slotKey(hexToBigInt(keccak256(slotKey(slot))) + BigInt(index));
}

/** Storage key of a VRC25 token's `allowed[owner][spender]` (`mapping(address => mapping(address => uint256))`, slot 3). */
export function allowanceSlot(owner: Address, spender: Address): Hex {
  return keccak256(encodeAbiParameters([{ type: "address" }, { type: "bytes32" }], [spender, mappingSlot(owner, VRC25_SLOTS.allowed)]));
}

/**
 * Genesis storage a working VRC25 token (vic-geth's FungibleToken) needs on top of what its constructor
 * writes (name, symbol, decimals): the issuer, minFee, the holders' balances, and totalSupply as their sum.
 * The constructor sets no issuer and mints nothing.
 */
export function fungibleTokenStorage(issuer: Address, minFee: bigint, balances: ReadonlyMap<Address, bigint>): Record<Hex, Hex> {
  const storage: Record<Hex, Hex> = {
    [slotKey(VRC25_SLOTS.issuer)]: pad(issuer, { size: 32 }),
    [slotKey(VRC25_SLOTS.minFee)]: numberToHex(minFee, { size: 32 }),
  };
  let total = 0n;
  for (const [holder, amount] of balances) {
    storage[mappingSlot(holder, VRC25_SLOTS.balances)] = numberToHex(amount, { size: 32 });
    total += amount;
  }
  storage[slotKey(VRC25_SLOTS.totalSupply)] = numberToHex(total, { size: 32 });
  return storage;
}
