import { createDecipheriv } from "node:crypto";
import { type Address, type Hex, type PublicClient, getAddress, hexToBytes } from "viem";
import { validatorsFromExtra } from "../chain/header.ts";
import { getPosvHeader } from "../client/blocks.ts";
import { randomizeAbi } from "../contracts/index.ts";
import type { Genesis } from "../genesis/index.ts";
import { GoRand } from "./goRand.ts";

/**
 * Attestor indices of a checkpoint from the randomize contract's state, as vic-geth derives them. Mirrors
 * GetAttestorsFromState, GetSubmittedRandomOfValidator, DecryptRandomize, DecryptAesCfb, and
 * GetAttestorsFromRandomize in internal/victionapi/ (randomize.go, common.go).
 */

const AES_BLOCK = 16;
const PAD = "=".charCodeAt(0);
const NL = "\n".charCodeAt(0);
const CR = "\r".charCodeAt(0);
const URL_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
const DECODE_MAP = new Map<number, number>([...URL_ALPHABET].map((ch, i) => [ch.charCodeAt(0), i]));

/**
 * Go's `base64.URLEncoding.DecodeString(s)` with the error ignored, as DecryptAesCfb uses it: the bytes of
 * every quantum decoded before the first error. A quantum with an illegal character, missing padding, or
 * bad padding adds nothing; CR and LF are skipped; garbage after valid padding keeps the padded quantum.
 * Mirrors Encoding.Decode / decodeQuantum in Go 1.18's encoding/base64 (non-strict, padded).
 */
export function goBase64UrlDecodePartial(src: Uint8Array): Uint8Array {
  const out: number[] = [];
  let si = 0;
  while (si < src.length) {
    const dbuf = [0, 0, 0, 0];
    let dlen = 4;
    let stop = false;
    let j = 0;
    for (; j < 4; j++) {
      // End of input: complete (j == 0), or a partial quantum without its padding, which adds nothing.
      if (si === src.length) return Uint8Array.from(out);
      const ch = src[si++]!;
      const value = DECODE_MAP.get(ch);
      if (value !== undefined) {
        dbuf[j] = value;
        continue;
      }
      if (ch === NL || ch === CR) {
        j--;
        continue;
      }
      if (ch !== PAD) return Uint8Array.from(out);
      // Padding: the end of the input.
      if (j === 0 || j === 1) return Uint8Array.from(out);
      if (j === 2) {
        while (si < src.length && (src[si] === NL || src[si] === CR)) si++;
        if (si === src.length || src[si] !== PAD) return Uint8Array.from(out);
        si++;
      }
      while (si < src.length && (src[si] === NL || src[si] === CR)) si++;
      if (si < src.length) stop = true; // trailing garbage: this quantum counts, then decoding stops
      dlen = j;
      break;
    }
    const val = (dbuf[0]! << 18) | (dbuf[1]! << 12) | (dbuf[2]! << 6) | dbuf[3]!;
    const bytes = [(val >> 16) & 0xff, (val >> 8) & 0xff, val & 0xff];
    out.push(...bytes.slice(0, dlen - 1));
    if (stop) break;
  }
  return Uint8Array.from(out);
}

const INT64_MIN = -(2n ** 63n);
const INT64_MAX = 2n ** 63n - 1n;

/**
 * Go's `strconv.ParseInt(string(bytes), 10, 64)`: an optional `+` or `-`, then one or more ASCII digits, in
 * int64 range. Returns undefined where Go returns an error (no underscores with an explicit base 10).
 */
export function goParseInt64(bytes: Uint8Array): bigint | undefined {
  let i = 0;
  let negative = false;
  if (bytes[0] === 0x2b || bytes[0] === 0x2d) {
    negative = bytes[0] === 0x2d;
    i = 1;
  }
  if (i >= bytes.length) return undefined;
  let value = 0n;
  for (; i < bytes.length; i++) {
    const b = bytes[i]!;
    if (b < 0x30 || b > 0x39) return undefined;
    value = value * 10n + BigInt(b - 0x30);
  }
  if (negative) value = -value;
  return value < INT64_MIN || value > INT64_MAX ? undefined : value;
}

/**
 * DecryptAesCfb: base64url-decode `cryptoText` (partially, as Go does), split off the 16-byte IV, and
 * decrypt the rest with AES-256-CFB under the 32-byte `key`. Undefined when fewer than 16 bytes decode.
 */
export function decryptAesCfb(key: Uint8Array, cryptoText: Uint8Array): Uint8Array | undefined {
  if (key.length !== 32) throw new Error(`AES-256 key must be 32 bytes, got ${key.length}`);
  const raw = goBase64UrlDecodePartial(cryptoText);
  if (raw.length < AES_BLOCK) return undefined;
  const decipher = createDecipheriv("aes-256-cfb", key, raw.subarray(0, AES_BLOCK));
  return new Uint8Array(Buffer.concat([decipher.update(raw.subarray(AES_BLOCK)), decipher.final()]));
}

/**
 * DecryptRandomize: for each bytes32 secret, trim its leading zero bytes and decrypt it with the opening;
 * the last secret whose plaintext parses as a base-10 int64 gives the number, else 0.
 */
export function decryptRandomize(secrets: readonly Hex[], opening: Hex): bigint {
  const key = hexToBytes(opening, { size: 32 });
  let number = 0n;
  for (const secret of secrets) {
    const word = hexToBytes(secret, { size: 32 });
    let start = 0;
    while (start < word.length && word[start] === 0) start++;
    const plaintext = decryptAesCfb(key, word.subarray(start));
    if (!plaintext) continue;
    const parsed = goParseInt64(plaintext);
    if (parsed !== undefined) number = parsed;
  }
  return number;
}

/** Sum of the numbers as Go's int64 addition computes it (wrapping). */
export function randomizeSeed(numbers: readonly bigint[]): bigint {
  return numbers.reduce((sum, n) => BigInt.asIntN(64, sum + n), 0n);
}

/**
 * GetAttestorsFromRandomize: shuffle 0 … n − 1 by swap-and-pop over `Intn(max(len − 1, 1))`, drawing from
 * Go's math/rand seeded with `seed`.
 */
export function shuffleAttestors(seed: bigint, n: number): number[] {
  const rand = new GoRand(seed);
  const array = Array.from({ length: n }, (_, i) => i);
  const indices = new Array<number>(n).fill(0);
  for (let i = array.length - 1; i >= 0; i--) {
    const blockLength = Math.max(array.length - 1, 1);
    const r = rand.intn(blockLength);
    const picked = array[r]!;
    array[r] = array[i]!;
    array[i] = picked;
    array.splice(i, 1);
    indices[i] = picked;
  }
  return indices;
}

export interface ExpectedAttestors {
  checkpoint: number;
  /** Validators listed in the checkpoint's extraData, in order. */
  validators: Address[];
  /** Each validator's secrets and opening at checkpoint − 1. */
  secrets: Hex[][];
  openings: Hex[];
  /** Each validator's decrypted number. */
  numbers: bigint[];
  seed: bigint;
  /** Expected NewAttestors indices. */
  indices: number[];
}

/** A validator's `getSecret` and `getOpening` on the randomize contract at `block`. */
export async function readRandomize(client: PublicClient, genesis: Genesis, validator: Address, block: number): Promise<{ secrets: Hex[]; opening: Hex }> {
  const address = getAddress(genesis.config.viction.randomizerContract);
  const blockNumber = BigInt(block);
  const secrets = await client.readContract({ address, abi: randomizeAbi, functionName: "getSecret", args: [validator], blockNumber });
  const opening = await client.readContract({ address, abi: randomizeAbi, functionName: "getOpening", args: [validator], blockNumber });
  return { secrets: [...secrets], opening };
}

/**
 * Expected NewAttestors of checkpoint C: the validators C lists, each one's number from its secrets and
 * opening at C − 1 (`client` must serve that state: an archive node), their sum as the seed, and the shuffle.
 */
export async function expectedAttestors(client: PublicClient, genesis: Genesis, checkpoint: number): Promise<ExpectedAttestors> {
  if (checkpoint <= 0 || checkpoint % genesis.config.posv.epoch !== 0) throw new Error(`${checkpoint} is not a checkpoint after the genesis`);
  const validators = validatorsFromExtra((await getPosvHeader(client, checkpoint)).extraData);
  const secrets: Hex[][] = [];
  const openings: Hex[] = [];
  for (const v of validators) {
    const state = await readRandomize(client, genesis, v, checkpoint - 1);
    secrets.push(state.secrets);
    openings.push(state.opening);
  }
  const numbers = secrets.map((s, i) => decryptRandomize(s, openings[i]!));
  const seed = randomizeSeed(numbers);
  return { checkpoint, validators, secrets, openings, numbers, seed, indices: shuffleAttestors(seed, validators.length) };
}
