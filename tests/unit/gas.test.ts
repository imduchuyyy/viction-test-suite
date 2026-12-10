import { expect, test } from "bun:test";
import type { Genesis } from "../../src/genesis/index.ts";
import { codeDepositGas, eip2028Active, forkActive, intrinsicGas } from "../../src/oracle/gas.ts";

test("a call with no data costs 21000, a creation 53000", () => {
  expect(intrinsicGas("0x", false, true)).toBe(21_000n);
  expect(intrinsicGas("0x", true, true)).toBe(53_000n);
});

test("EIP-2028: 4 gas per zero byte, 16 per non-zero byte", () => {
  // 2 zero bytes, 3 non-zero bytes.
  expect(intrinsicGas("0x00ff0001ab", false, true)).toBe(21_000n + 2n * 4n + 3n * 16n);
});

test("before EIP-2028 a non-zero byte costs 68", () => {
  expect(intrinsicGas("0x00ff0001ab", false, false)).toBe(21_000n + 2n * 4n + 3n * 68n);
});

test("code deposit is 200 gas per byte", () => {
  expect(codeDepositGas(21)).toBe(4_200n);
});

test("on a Viction chain EIP-2028 waits for Prometheus, whatever istanbulBlock says", () => {
  const genesis = (config: Record<string, unknown>) => ({ config }) as unknown as Genesis;
  expect(eip2028Active(genesis({ istanbulBlock: 0, viction: {} }), 100)).toBe(false);
  expect(eip2028Active(genesis({ istanbulBlock: 0, prometheusBlock: 50, viction: {} }), 49)).toBe(false);
  expect(eip2028Active(genesis({ istanbulBlock: 0, prometheusBlock: 50, viction: {} }), 50)).toBe(true);
  expect(eip2028Active(genesis({ istanbulBlock: 0 }), 0)).toBe(true);
});

test("a fork is active from its block on, never when unset", () => {
  expect(forkActive(0, 0)).toBe(true);
  expect(forkActive(10, 9)).toBe(false);
  expect(forkActive(10, 10)).toBe(true);
  expect(forkActive(undefined, 100)).toBe(false);
});
