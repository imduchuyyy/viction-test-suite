import { describe, expect, test } from "bun:test";
import { linkRepairDialer } from "../../src/network/network.ts";

describe("startup link repair", () => {
  test("the earlier node dials the later one, whichever order the pair is given in", () => {
    expect(linkRepairDialer(0, 3)).toEqual({ dialer: 0, target: 3 });
    expect(linkRepairDialer(4, 1)).toEqual({ dialer: 1, target: 4 });
  });

  test("a node has no link to itself", () => {
    expect(() => linkRepairDialer(2, 2)).toThrow();
  });
});
