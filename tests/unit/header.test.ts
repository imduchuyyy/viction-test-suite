import { describe, expect, test } from "bun:test";
import { type Hex, concatHex, keccak256, numberToHex, pad, toRlp, zeroHash } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  attestorIndicesFrom,
  decodeBlockRlp,
  penaltiesFrom,
  recoverAttestor,
  recoverCreator,
  sealHash,
  validatorsFromExtra,
} from "../../src/chain/header.ts";

const creator = privateKeyToAccount(keccak256("0x01"));
const attestor = privateKeyToAccount(keccak256("0x02"));
const v1 = "0x1111111111111111111111111111111111111111";
const v2 = "0x2222222222222222222222222222222222222222";
const vanity = pad("0x", { size: 32 });
const emptySeal = pad("0x", { size: 65 });

/** Geth-style 65-byte signature: r || s || v with v in {0,1} (viem signs with v in {27,28}). */
async function gethSign(account: typeof creator, hash: Hex): Promise<Hex> {
  const sig = await account.sign({ hash });
  const v = Number.parseInt(sig.slice(130), 16) - 27;
  return `${sig.slice(0, 130)}${v.toString(16).padStart(2, "0")}` as Hex;
}

/** Header RLP items as vic-geth encodes them: 15 standard fields, then optionally NewAttestors, Attestor, Penalties. */
function headerItems(extra: Hex, posvFields: Hex[]): Hex[] {
  return [
    zeroHash, // parentHash
    zeroHash, // uncleHash
    pad("0x", { size: 20 }), // coinbase
    zeroHash, // root
    zeroHash, // txHash
    zeroHash, // receiptHash
    pad("0x", { size: 256 }), // bloom
    "0x03", // difficulty
    numberToHex(30), // number
    numberToHex(84_000_000), // gasLimit
    "0x", // gasUsed
    numberToHex(1_700_000_000), // time
    extra,
    zeroHash, // mixDigest
    pad("0x", { size: 8 }), // nonce
    ...posvFields,
  ];
}

describe("extraData and checkpoint fields", () => {
  test("validators between vanity and seal", () => {
    const extra = concatHex([vanity, v1, v2, emptySeal]);
    expect(validatorsFromExtra(extra).map((a) => a.toLowerCase())).toEqual([v1, v2]);
    expect(validatorsFromExtra(concatHex([vanity, emptySeal]))).toEqual([]);
  });

  test("malformed extraData is rejected", () => {
    expect(() => validatorsFromExtra(concatHex([vanity, "0x1234", emptySeal]))).toThrow();
    expect(() => validatorsFromExtra(vanity)).toThrow();
  });

  test("attestor indices are 4-byte zero-padded decimal strings", () => {
    const enc = (n: number) => pad(`0x${Buffer.from(String(n)).toString("hex")}`, { size: 4 });
    expect(attestorIndicesFrom(concatHex([enc(2), enc(0), enc(11)]))).toEqual([2, 0, 11]);
    expect(attestorIndicesFrom("0x")).toEqual([]);
  });

  test("penalties are concatenated addresses", () => {
    expect(penaltiesFrom(concatHex([v1, v2])).map((a) => a.toLowerCase())).toEqual([v1, v2]);
  });
});

describe("block RLP decoding and seal recovery", () => {
  test("decodes PoSV fields, hash, and recovers creator and attestor", async () => {
    const unsignedExtra = concatHex([vanity, v1, v2, emptySeal]);
    const newAttestors = "0x30303031";
    // Seal hash excludes the seal and every field after nonce.
    const unsigned = decodeBlockRlp(toRlp([headerItems(unsignedExtra, [newAttestors, "0x", "0x"]), [], []]));
    const hash = sealHash(unsigned);
    const creatorSig = await gethSign(creator, hash);
    const attestorSig = await gethSign(attestor, hash);

    const items = headerItems(concatHex([vanity, v1, v2, creatorSig]), [newAttestors, attestorSig, v1]);
    const h = decodeBlockRlp(toRlp([items, [], []]));

    expect(h.hash).toBe(keccak256(toRlp(items)));
    expect(h.number).toBe(30);
    expect(h.difficulty).toBe(3);
    expect(h.newAttestors).toBe(newAttestors);
    expect(h.attestor).toBe(attestorSig);
    expect(h.penalties).toBe(v1);
    expect(sealHash(h)).toBe(hash);
    expect(await recoverCreator(h)).toBe(creator.address);
    expect(await recoverAttestor(h)).toBe(attestor.address);
  });

  test("a header without PoSV fields has no attestor", async () => {
    const h = decodeBlockRlp(toRlp([headerItems(concatHex([vanity, emptySeal]), []), [], []]));
    expect(h.newAttestors).toBe("0x");
    expect(h.attestor).toBe("0x");
    expect(await recoverAttestor(h)).toBeUndefined();
  });

  test("unexpected header lengths are rejected", () => {
    expect(() => decodeBlockRlp(toRlp([headerItems(concatHex([vanity, emptySeal]), ["0x01"]), [], []]))).toThrow();
  });
});
