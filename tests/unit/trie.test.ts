import { describe, expect, test } from "bun:test";
import { type Hex, keccak256, stringToHex } from "viem";
import { EMPTY_TRIE_ROOT, encodeReceipt, orderedTrieRoot, trieRoot, verifyProof } from "../../src/oracle/trie.ts";

const s = (x: string): Hex => stringToHex(x);

describe("trie", () => {
  test("empty trie root", () => {
    expect(trieRoot([])).toBe(EMPTY_TRIE_ROOT);
    expect(orderedTrieRoot([])).toBe(EMPTY_TRIE_ROOT);
    expect(keccak256("0x80")).toBe(EMPTY_TRIE_ROOT);
  });

  test("go-ethereum TestInsert vectors (trie/trie_test.go)", () => {
    const entries = [
      { key: s("doe"), value: s("reindeer") },
      { key: s("dog"), value: s("puppy") },
      { key: s("dogglesworth"), value: s("cat") },
    ];
    expect(trieRoot(entries)).toBe("0x8aad789dff2f538bca5d8ea56e8abe10f4c7ba3a5dea95fea4cd6e7c3a1168d3");
    expect(trieRoot([{ key: s("A"), value: s("a".repeat(50)) }])).toBe("0xd23786fb4a010da3ce639d66d5e904a11dbc02746d1ce25029e53290cabf28ab");
  });

  test("insertion order does not change the root", () => {
    const entries = Array.from({ length: 40 }, (_, i) => ({ key: keccak256(s(`k${i}`)), value: s(`value ${i}`) }));
    expect(trieRoot([...entries].reverse())).toBe(trieRoot(entries));
  });

  test("verifyProof finds present keys, reports absent ones, and rejects a wrong root", () => {
    const entries = Array.from({ length: 30 }, (_, i) => ({ key: keccak256(s(`acct${i}`)), value: s(`state of ${i} `.repeat(3)) }));
    const db = new Map<Hex, Hex>();
    const root = trieRoot(entries, db);
    const proof = [...db.values()];
    for (const e of entries) expect(verifyProof(root, e.key, proof)).toBe(e.value);
    expect(verifyProof(root, keccak256(s("absent")), proof)).toBeUndefined();
    expect(() => verifyProof(keccak256(s("wrong root")), entries[0]!.key, proof)).toThrow("missing node");
  });

  test("encodeReceipt: status, cumulative gas, bloom, logs", () => {
    const bloom = `0x${"00".repeat(256)}` as Hex;
    // rlp([0x01, 0x5208, bloom, []]): list header f9 0108 (264 bytes), then 01, 82 5208, b9 0100 + 256 bytes, c0.
    expect(encodeReceipt({ status: "success", cumulativeGasUsed: 21000n, logsBloom: bloom, logs: [] })).toBe(`0xf9010801825208b90100${"00".repeat(256)}c0`);
    expect(encodeReceipt({ status: "reverted", cumulativeGasUsed: 0n, logsBloom: bloom, logs: [] })).toBe(`0xf901068080b90100${"00".repeat(256)}c0`);
  });
});
