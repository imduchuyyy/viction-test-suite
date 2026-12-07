import {
  type Address,
  type Hex,
  bytesToHex,
  fromRlp,
  getAddress,
  hexToBigInt,
  hexToBytes,
  keccak256,
  recoverAddress,
  toRlp,
} from "viem";

/** Layout of header.Extra, from consensus/posv. */
export const EXTRA_VANITY = 32;
export const EXTRA_SEAL = 65;
const ADDRESS_LENGTH = 20;
/** Width of one attestor index in header.NewAttestors (decimal string, left-padded with zeros). */
const ATTESTOR_ITEM_LENGTH = 4;

/** A PoSV header decoded from its RLP, including the fields eth_getBlock* doesn't return. */
export interface PosvHeader {
  hash: Hex;
  number: number;
  parentHash: Hex;
  coinbase: Address;
  stateRoot: Hex;
  difficulty: number;
  timestamp: number;
  extraData: Hex;
  nonce: Hex;
  newAttestors: Hex;
  attestor: Hex;
  penalties: Hex;
  /** Header RLP list items as raw hex, for seal hashing. */
  items: Hex[];
}

const asNumber = (h: Hex): number => (h === "0x" ? 0 : Number(hexToBigInt(h)));

/**
 * Decode the header of a block returned by debug_getBlockRlp.
 *
 * Wire layout (core/types/gen_header_rlp.go): the 15 standard fields, then NewAttestors, Attestor,
 * and Penalties, written together only when one of them is set. The Posv flag and BaseFee are only
 * written once London is active, which Viction chains never activate, so 15 or 18 items are expected.
 */
export function decodeBlockRlp(blockRlp: Hex): PosvHeader {
  const block = fromRlp(blockRlp, "hex");
  const items = block[0];
  if (!Array.isArray(items) || items.some((i) => typeof i !== "string")) {
    throw new Error("unexpected block RLP: header is not a list of strings");
  }
  if (items.length !== 15 && items.length !== 18) {
    throw new Error(`unexpected header with ${items.length} RLP items (expected 15, or 18 with PoSV fields)`);
  }
  const h = items as Hex[];
  const opt = (i: number): Hex => h[i] ?? "0x";
  return {
    hash: keccak256(toRlp(h)),
    parentHash: h[0]!,
    coinbase: getAddress(h[2]!),
    stateRoot: h[3]!,
    difficulty: asNumber(h[7]!),
    number: asNumber(h[8]!),
    timestamp: asNumber(h[11]!),
    extraData: h[12]!,
    nonce: h[14]!,
    newAttestors: opt(15),
    attestor: opt(16),
    penalties: opt(17),
    items: h,
  };
}

/** Validators listed in a checkpoint header's extraData. */
export function validatorsFromExtra(extraData: Hex): Address[] {
  const bytes = hexToBytes(extraData);
  const body = bytes.length - EXTRA_VANITY - EXTRA_SEAL;
  if (body < 0 || body % ADDRESS_LENGTH !== 0) {
    throw new Error(`malformed extraData: ${bytes.length} bytes`);
  }
  const out: Address[] = [];
  for (let off = EXTRA_VANITY; off < EXTRA_VANITY + body; off += ADDRESS_LENGTH) {
    out.push(getAddress(bytesToHex(bytes.slice(off, off + ADDRESS_LENGTH))));
  }
  return out;
}

/** Attestor indices from a checkpoint header's NewAttestors field. */
export function attestorIndicesFrom(newAttestors: Hex): number[] {
  const bytes = hexToBytes(newAttestors);
  const out: number[] = [];
  for (let off = 0; off + ATTESTOR_ITEM_LENGTH <= bytes.length; off += ATTESTOR_ITEM_LENGTH) {
    const text = new TextDecoder().decode(bytes.slice(off, off + ATTESTOR_ITEM_LENGTH)).replace(/\0/g, "");
    out.push(Number.parseInt(text, 10));
  }
  return out;
}

/** Penalized validators from a checkpoint header's Penalties field. */
export function penaltiesFrom(penalties: Hex): Address[] {
  const bytes = hexToBytes(penalties);
  const out: Address[] = [];
  for (let off = 0; off + ADDRESS_LENGTH <= bytes.length; off += ADDRESS_LENGTH) {
    out.push(getAddress(bytesToHex(bytes.slice(off, off + ADDRESS_LENGTH))));
  }
  return out;
}

/** Hash signed by the block creator and the attestor (posv.PosvRLP: header without the seal). */
export function sealHash(header: PosvHeader): Hex {
  const extra = hexToBytes(header.extraData);
  const items = [...header.items.slice(0, 12), bytesToHex(extra.slice(0, extra.length - EXTRA_SEAL)), ...header.items.slice(13, 15)];
  // vic-geth appends BaseFee here when it is set; Viction chains don't activate London, so it never is.
  return keccak256(toRlp(items));
}

/** Address that sealed the block. */
export async function recoverCreator(header: PosvHeader): Promise<Address> {
  const extra = hexToBytes(header.extraData);
  return recoverAddress({ hash: sealHash(header), signature: bytesToHex(extra.slice(extra.length - EXTRA_SEAL)) });
}

/** Address that attested the block, or undefined when it carries no attestor signature. */
export async function recoverAttestor(header: PosvHeader): Promise<Address | undefined> {
  if (hexToBytes(header.attestor).length !== EXTRA_SEAL) return undefined;
  return recoverAddress({ hash: sealHash(header), signature: header.attestor });
}
