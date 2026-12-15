import { describe, expect, test } from "bun:test";
import { type Hex, encodeFunctionData, keccak256, parseAbi, stringToHex } from "viem";
import { POISON_SIGN_NUMBER, decodeSignCall, encodeSignCall, minerSignNumber, poisonSignData } from "../../src/oracle/specialTxs.ts";

const BLOCK_SIGNER = "0x0000000000000000000000000000000000000089";
const hash = keccak256(stringToHex("block"));

describe("sign calls", () => {
  test("encodeSignCall matches the ABI encoding of sign(uint256,bytes32)", () => {
    const abi = parseAbi(["function sign(uint256 blockNumber, bytes32 blockHash)"]);
    expect(encodeSignCall(1234, hash)).toBe(encodeFunctionData({ abi, functionName: "sign", args: [1234n, hash] }));
  });

  test("decodeSignCall round-trips and rejects anything IsSigningTransaction rejects", () => {
    const input = encodeSignCall(35, hash);
    expect(decodeSignCall({ to: BLOCK_SIGNER, input }, BLOCK_SIGNER)).toEqual({ number: 35, hash });
    // Wrong contract, wrong length, wrong selector, contract creation.
    expect(decodeSignCall({ to: "0x0000000000000000000000000000000000000090", input }, BLOCK_SIGNER)).toBeUndefined();
    expect(decodeSignCall({ to: BLOCK_SIGNER, input: `${input}00` as Hex }, BLOCK_SIGNER)).toBeUndefined();
    expect(decodeSignCall({ to: BLOCK_SIGNER, input: `0xe341eaa5${input.slice(10)}` as Hex }, BLOCK_SIGNER)).toBeUndefined();
    expect(decodeSignCall({ to: null, input }, BLOCK_SIGNER)).toBeUndefined();
  });
});

describe("poison sign call", () => {
  test("is a well-formed sign call for block 2^40 and the zero hash", () => {
    expect(decodeSignCall({ to: BLOCK_SIGNER, input: poisonSignData() }, BLOCK_SIGNER)).toEqual({ number: 2 ** 40, hash: `0x${"00".repeat(32)}` });
  });

  test("the miner reads 2^40 from bytes 28..36, above any block, and drops short calldata", () => {
    expect(minerSignNumber(poisonSignData())).toBe(BigInt(POISON_SIGN_NUMBER));
    expect(minerSignNumber(encodeSignCall(35, hash))).toBe(35n);
    // The miner reads only the low 8 bytes of the uint256.
    expect(minerSignNumber(`0xe341eaa4${"11".repeat(24)}${"00".repeat(7)}05${"00".repeat(32)}` as Hex)).toBe(5n);
    expect(minerSignNumber(poisonSignData().slice(0, -2) as Hex)).toBeUndefined();
  });
});
