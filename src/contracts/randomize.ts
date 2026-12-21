import { createCipheriv } from "node:crypto";
import { type Address, type Hex, bytesToHex, hexToBigInt, hexToBytes, keccak256, numberToHex, pad, stringToHex } from "viem";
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

/** Genesis storage holding `opening` as `validator`'s `randomOpening` (`mapping(address => bytes32)`, slot 1). */
export function randomizeOpeningStorage(validator: Address, opening: Hex): Record<Hex, Hex> {
  return { [mappingSlot(validator, RANDOMIZE_SLOTS.randomOpening)]: pad(opening, { size: 32 }) };
}

/**
 * A randomize secret as a validator writes it: AES-256-CFB of `text` under the 32-byte `key`, with the
 * 16-byte `iv` in front, base64url-encoded with padding, left-padded to a bytes32 (vic-geth's EncryptAesCfb
 * and CreateSetRandomizeSecretData). vic-geth draws a random IV; genesis fixtures pass a fixed one so the
 * genesis is the same on every run.
 */
export function encryptRandomize(key: Uint8Array, text: string, iv: Uint8Array): Hex {
  if (key.length !== 32) throw new Error(`randomize key must be 32 bytes, got ${key.length}`);
  if (iv.length !== 16) throw new Error(`randomize IV must be 16 bytes, got ${iv.length}`);
  const cipher = createCipheriv("aes-256-cfb", key, iv);
  const body = Buffer.concat([Buffer.from(iv), cipher.update(Buffer.from(text, "utf8")), cipher.final()]);
  const encoded = body.toString("base64").replace(/\+/g, "-").replace(/\//g, "_");
  if (encoded.length > 32) throw new Error(`encrypted secret for ${JSON.stringify(text)} is ${encoded.length} characters, more than a bytes32`);
  return pad(stringToHex(encoded), { size: 32 });
}

/** The randomize contract's hardcoded windows: `block.number % 900`, setSecret from 800, setOpening from 850. */
const WINDOW_CONSTANTS = { epoch: 900, commit: 800, reveal: 850 } as const;
/** How often each constant is pushed in the shipped runtime (victionchain TomoRandomize.sol). */
const WINDOW_COUNTS = { epoch: 2, commit: 1, reveal: 2 } as const;
const PUSH1 = 0x60;
const PUSH2 = 0x61;
const PUSH32 = 0x7f;

/**
 * The randomize runtime with its window constants replaced, so setSecret is accepted when
 * `block.number % epoch` is in [commit, reveal) and setOpening from `reveal` on. Walks the opcodes (skipping
 * push data) and rewrites the operand of every `PUSH2 900`, `PUSH2 800`, and `PUSH2 850`. Throws unless they
 * occur exactly 2, 1, and 2 times, as in the shipped contract, or a new value does not fit in 2 bytes.
 */
export function patchRandomizeWindows(code: Hex, windows: { epoch: number; commit: number; reveal: number }): Hex {
  const bytes = hexToBytes(code);
  const found = { epoch: 0, commit: 0, reveal: 0 };
  for (let pc = 0; pc < bytes.length; pc++) {
    const op = bytes[pc]!;
    if (op === PUSH2 && pc + 2 < bytes.length) {
      const value = (bytes[pc + 1]! << 8) | bytes[pc + 2]!;
      for (const name of ["epoch", "commit", "reveal"] as const) {
        if (value !== WINDOW_CONSTANTS[name]) continue;
        const next = windows[name];
        if (!Number.isInteger(next) || next < 0 || next > 0xffff) throw new Error(`randomize window ${name} ${next} does not fit in a PUSH2`);
        bytes[pc + 1] = next >> 8;
        bytes[pc + 2] = next & 0xff;
        found[name]++;
      }
    }
    if (op >= PUSH1 && op <= PUSH32) pc += op - PUSH1 + 1;
  }
  for (const name of ["epoch", "commit", "reveal"] as const) {
    if (found[name] !== WINDOW_COUNTS[name]) {
      throw new Error(`randomize runtime pushes ${WINDOW_CONSTANTS[name]} ${found[name]} times, expected ${WINDOW_COUNTS[name]}: not the shipped contract`);
    }
  }
  return bytesToHex(bytes);
}
