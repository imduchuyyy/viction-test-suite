import { type Hex, bytesToHex, hexToBytes, keccak256 } from "viem";

/** Length of a log bloom in bytes (2048 bits). */
export const BLOOM_BYTES = 256;

/** A log as the bloom sees it: the emitting address and its topics. */
export interface BloomLog {
  address: Hex;
  topics: readonly Hex[];
}

/**
 * Set the 3 bits of `item` in `bloom`: each of the first three 16-bit words of keccak256(item),
 * taken mod 2048, names a bit counted from the low end of the big-endian bloom.
 * Mirrors bloomValues in core/types/bloom9.go.
 */
export function bloomAdd(bloom: Uint8Array, item: Uint8Array): void {
  const hash = hexToBytes(keccak256(item));
  for (let i = 0; i < 6; i += 2) {
    const bit = ((hash[i]! << 8) | hash[i + 1]!) & 0x7ff;
    bloom[BLOOM_BYTES - 1 - (bit >> 3)]! |= 1 << (bit & 7);
  }
}

/** Bloom of a set of logs: every log's address and every topic. A receipt's bloom covers its logs, a block's covers all its receipts. */
export function logsBloom(logs: readonly BloomLog[]): Hex {
  const bloom = new Uint8Array(BLOOM_BYTES);
  for (const log of logs) {
    bloomAdd(bloom, hexToBytes(log.address));
    for (const topic of log.topics) bloomAdd(bloom, hexToBytes(topic));
  }
  return bytesToHex(bloom);
}

/** Bitwise OR of blooms of equal length, as a block's bloom combines its receipts'. */
export function orBlooms(blooms: readonly Hex[]): Hex {
  const out = new Uint8Array(BLOOM_BYTES);
  for (const b of blooms) {
    const bytes = hexToBytes(b);
    if (bytes.length !== BLOOM_BYTES) throw new Error(`bloom of ${bytes.length} bytes, expected ${BLOOM_BYTES}`);
    for (let i = 0; i < BLOOM_BYTES; i++) out[i]! |= bytes[i]!;
  }
  return bytesToHex(out);
}
