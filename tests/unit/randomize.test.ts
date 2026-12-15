import { describe, expect, test } from "bun:test";
import { type Hex, pad, stringToHex } from "viem";
import { isRandomizeCommitPhase, isRandomizeRevealPhase } from "../../src/chain/epoch.ts";
import { encryptRandomize, patchRandomizeWindows } from "../../src/contracts/randomize.ts";
import { decryptRandomize, goBase64UrlDecodePartial, goParseInt64, randomizeSeed, shuffleAttestors } from "../../src/oracle/randomize.ts";

const ascii = (s: string) => new TextEncoder().encode(s);
const KEY = "abcdefghijklmnopqrstuvwxyzABCDEF";
const IV = "0123456789abcdef";
const OPENING = stringToHex(KEY);
/** A secret word holding `text` as stored (left-padded bytes32). */
const word = (text: string): Hex => pad(stringToHex(text), { size: 32 });
const enc = (text: string) => encryptRandomize(ascii(KEY), text, ascii(IV));

// Vectors printed by Go 1.18.10 with vic-geth's DecryptRandomize, EncryptAesCfb (fixed IV), and GetAttestorsFromRandomize.
describe("shuffle", () => {
  test("matches Go for n = 1 … 5", () => {
    const vectors: [number, bigint, number[]][] = [
      [1, 0n, [0]],
      [2, 0n, [1, 0]],
      [2, 12n, [1, 0]],
      [3, 0n, [1, 2, 0]],
      [3, 1n, [2, 0, 1]],
      [3, 12n, [2, 0, 1]],
      [3, 29n, [2, 0, 1]],
      [3, -3n, [1, 2, 0]],
      [4, 0n, [1, 2, 3, 0]],
      [4, 1n, [3, 0, 1, 2]],
      [4, 4n, [3, 2, 0, 1]],
      [4, 12n, [2, 3, 1, 0]],
      [5, 0n, [4, 3, 1, 0, 2]],
      [5, 12n, [3, 2, 0, 4, 1]],
      [5, 87n, [2, 4, 1, 0, 3]],
      [5, -3n, [2, 3, 1, 4, 0]],
    ];
    for (const [n, seed, want] of vectors) expect(`${n} ${seed} ${shuffleAttestors(seed, n)}`).toBe(`${n} ${seed} ${want}`);
    expect(shuffleAttestors(0n, 0)).toEqual([]);
  });

  test("the seed is the int64 sum of the numbers", () => {
    expect(randomizeSeed([7n, 5n, 0n])).toBe(12n);
    expect(randomizeSeed([])).toBe(0n);
    expect(randomizeSeed([2n ** 63n - 1n, 1n])).toBe(-(2n ** 63n));
  });
});

describe("decryption", () => {
  test("the generator's encryption matches vic-geth's EncryptAesCfb with the same IV", () => {
    expect(enc("7")).toBe(word("MDEyMzQ1Njc4OWFiY2RlZuI="));
    expect(enc("abc")).toBe(word("MDEyMzQ1Njc4OWFiY2RlZrQG8g=="));
    expect(enc("12345678")).toBe(word("MDEyMzQ1Njc4OWFiY2RlZuRWovyvFJr8"));
    expect(() => enc("123456789")).toThrow(/more than a bytes32/);
  });

  test("integers parse as Go's ParseInt does, including signs and leading zeros", () => {
    const cases: [string, bigint][] = [["7", 7n], ["5", 5n], ["abc", 0n], ["", 0n], ["+12", 12n], ["-3", -3n], ["007", 7n], [" 1", 0n], ["1_0", 0n], ["99999999", 99999999n]];
    for (const [text, want] of cases) expect(`${text} ${decryptRandomize([enc(text)], OPENING)}`).toBe(`${text} ${want}`);
    expect(goParseInt64(ascii("9223372036854775807"))).toBe(2n ** 63n - 1n);
    expect(goParseInt64(ascii("9223372036854775808"))).toBeUndefined();
    expect(goParseInt64(ascii("-9223372036854775808"))).toBe(-(2n ** 63n));
    expect(goParseInt64(ascii("+"))).toBeUndefined();
    expect(goParseInt64(ascii("-"))).toBeUndefined();
  });

  test("the last secret that parses wins; none, a wrong opening, or a zero opening gives 0", () => {
    expect(decryptRandomize([enc("5"), enc("abc")], OPENING)).toBe(5n);
    expect(decryptRandomize([enc("5"), enc("8")], OPENING)).toBe(8n);
    expect(decryptRandomize([], OPENING)).toBe(0n);
    expect(decryptRandomize([enc("9")], stringToHex("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef"))).toBe(0n);
    expect(decryptRandomize([enc("9")], `0x${"00".repeat(32)}`)).toBe(0n);
  });

  test("malformed secrets, including CON-13's 1-byte secret, give 0 and never throw", () => {
    expect(decryptRandomize([`0x${"00".repeat(31)}01`], OPENING)).toBe(0n);
    expect(decryptRandomize([`0x${"00".repeat(32)}`], OPENING)).toBe(0n);
    expect(decryptRandomize([word("MDEyMzQ1Njc4OWFiY2RlZu")], OPENING)).toBe(0n);
    expect(decryptRandomize([word("MDEyMzQ1Njc4OWFiY2RlZuF*")], OPENING)).toBe(0n);
    expect(decryptRandomize([word("MDEyMzQ1Njc4OWFiY2RlZ*FW")], OPENING)).toBe(0n);
  });

  test("base64 decoding keeps Go's partial results", () => {
    const cases: [string, bigint][] = [
      ["MDEyMzQ1Njc4OWFiY2RlZuI=x", 7n], // garbage after valid padding: the padded quantum counts
      ["MDEyMzQ1Njc4OWFiY2RlZvhX*AAA", -3n], // illegal character after complete quanta
      ["MDEyMzQ1Njc4OWFiY2RlZuI", 0n], // missing padding: the partial quantum adds nothing
      ["MDEyMzQ1Njc4\nOWFiY2RlZuI=", 7n], // newlines are skipped
      ["MDEyMzQ1Njc4OWFiY2RlZvhX=", -3n], // padding after a complete quantum
      ["MDEyMzQ1Njc4OWFiY2RlZuI==", 7n], // extra padding is trailing garbage
    ];
    for (const [text, want] of cases) expect(`${JSON.stringify(text)} ${decryptRandomize([word(text)], OPENING)}`).toBe(`${JSON.stringify(text)} ${want}`);
    expect([...goBase64UrlDecodePartial(ascii("QUJD"))]).toEqual([65, 66, 67]);
    expect([...goBase64UrlDecodePartial(ascii("QUI="))]).toEqual([65, 66]);
    expect([...goBase64UrlDecodePartial(ascii("QQ=="))]).toEqual([65]);
    expect([...goBase64UrlDecodePartial(ascii("Q==="))]).toEqual([]);
    expect([...goBase64UrlDecodePartial(ascii("_-8="))]).toEqual([0xff, 0xef]);
  });
});

describe("randomize window patch", () => {
  // PUSH2 900, PUSH2 800, a PUSH3 whose data holds 61 03 84 (not an instruction), PUSH2 850, PUSH2 900, PUSH2 850.
  const code: Hex = "0x6103846103206261038461035261038461035200";
  test("rewrites only the operands of PUSH2 900 / 800 / 850", () => {
    expect(patchRandomizeWindows(code, { epoch: 30, commit: 18, reveal: 24 })).toBe("0x61001e6100126261038461001861001e61001800");
  });
  test("throws unless the constants occur 2, 1 and 2 times, or a value does not fit", () => {
    expect(() => patchRandomizeWindows("0x610384610320610352", { epoch: 30, commit: 18, reveal: 24 })).toThrow(/expected 2/);
    expect(() => patchRandomizeWindows(code, { epoch: 70000, commit: 18, reveal: 24 })).toThrow(/does not fit/);
  });
});

describe("randomize phases (epoch 30, commit 18, reveal 24, finale 30)", () => {
  test("commit is [18, 24), reveal is [24, 30], never position 0", () => {
    const commit = Array.from({ length: 61 }, (_, n) => n).filter((n) => isRandomizeCommitPhase(n, 30, 18, 24));
    const reveal = Array.from({ length: 61 }, (_, n) => n).filter((n) => isRandomizeRevealPhase(n, 30, 24, 30));
    expect(commit).toEqual([18, 19, 20, 21, 22, 23, 48, 49, 50, 51, 52, 53]);
    expect(reveal).toEqual([24, 25, 26, 27, 28, 29, 54, 55, 56, 57, 58, 59]);
  });
});
