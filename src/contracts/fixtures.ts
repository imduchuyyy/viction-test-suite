import { type Hex, concatHex } from "viem";

/** Hand-assembled test contracts, small enough to check their gas by hand. */

/** Runtime: store calldata word 0 at slot 0, emit it as LOG1 topic and data, return it (as SMK-5). */
export const LOG_RUNTIME: Hex = "0x600035806000558060005260206000a160206000f3";
/** Runtime: SSTORE 1 at slot 0, then REVERT with no data. */
export const REVERT_RUNTIME: Hex = "0x600160005560006000fd";
/** Runtime: an endless loop (JUMPDEST, PUSH1 0, JUMP); every call runs out of gas. */
export const LOOP_RUNTIME: Hex = "0x5b600056";

/**
 * Init code that copies a runtime of at most 32 bytes, placed right after this 12-byte prefix, to
 * memory and returns it: PUSH1 len, PUSH1 12, PUSH1 0, CODECOPY, PUSH1 len, PUSH1 0, RETURN.
 */
export function initCodeFor(runtime: Hex): Hex {
  const len = (runtime.length - 2) / 2;
  if (len > 32) throw new Error("initCodeFor only handles runtimes of up to 32 bytes");
  const l = len.toString(16).padStart(2, "0");
  return concatHex([`0x60${l}600c60003960${l}6000f3`, runtime]);
}

/**
 * Execution gas of initCodeFor's prefix (Istanbul schedule): 5 × PUSH1 (3) = 15, CODECOPY 3 + 3 per
 * word (1 word) + memory expansion to 1 word (3) = 9, RETURN 0 (memory already expanded). Total 24.
 */
export const INIT_CODE_EXEC_GAS = 24n;

/**
 * Execution gas of REVERT_RUNTIME up to its REVERT (Istanbul, EIP-2200): PUSH1 + PUSH1 (6), SSTORE
 * of a zero slot to non-zero (20000), PUSH1 + PUSH1 (6), REVERT (0, no memory). REVERT returns the
 * gas left, so this is all the call execution costs. Total 20012.
 */
export const REVERT_EXEC_GAS = 20_012n;
