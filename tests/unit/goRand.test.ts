import { expect, test } from "bun:test";
import { GoRand } from "../../src/oracle/goRand.ts";

// Vectors printed by Go 1.18.10: rand.New(rand.NewSource(seed)).
test("Int63 matches Go for several seeds, including 0, negative, and int32max-equivalent seeds", () => {
  const first3 = (seed: bigint) => {
    const r = new GoRand(seed);
    return [r.int63(), r.int63(), r.int63()];
  };
  expect(first3(1n)).toEqual([5577006791947779410n, 8674665223082153551n, 6129484611666145821n]);
  expect(first3(0n)).toEqual([8717895732742165505n, 2259404117704393152n, 6050128673802995827n]);
  // seed % (2**31 − 1) == 0 is seeded like 0.
  expect(first3(2147483647n)).toEqual(first3(0n));
  expect(first3(12n)).toEqual([5920220759044228662n, 2352770385463105992n, 1870903467815017723n]);
  expect(first3(-5n)).toEqual([1811683815564572222n, 4427849682616757295n, 188166459856594692n]);
  expect(first3(1n << 40n)).toEqual([5470237361722394362n, 6322525149314491254n, 1177463506020107830n]);
  expect(first3(-(2n ** 63n))).toEqual([7681445645332086223n, 6777158040660201103n, 8748006033234207912n]);
});

test("Intn matches Go, for powers of two and other bounds", () => {
  const five = (n: number) => {
    const r = new GoRand(42n);
    return Array.from({ length: 5 }, () => r.intn(n));
  };
  expect(five(1)).toEqual([0, 0, 0, 0, 0]);
  expect(five(2)).toEqual([1, 1, 0, 0, 1]);
  expect(five(3)).toEqual([2, 2, 2, 0, 1]);
  expect(five(7)).toEqual([5, 2, 4, 1, 5]);
  expect(five(30)).toEqual([5, 17, 8, 0, 13]);
  expect(five(1 << 20)).toEqual([1008817, 177227, 193156, 692798, 776159]);
  expect(five(2147483647)).toEqual([801072305, 141734987, 1297281668, 448434750, 94099423]);
  expect(() => new GoRand(1n).intn(0)).toThrow();
});
