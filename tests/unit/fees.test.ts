import { expect, test } from "bun:test";
import type { Genesis } from "../../src/genesis/index.ts";
import { feesGoToOwner } from "../../src/oracle/fees.ts";

const config = (over: { tipGasPriceBlock?: number; registry?: string }) =>
  ({ tipGasPriceBlock: over.tipGasPriceBlock, viction: { vrc25RegistryContract: over.registry } }) as unknown as Genesis["config"];
const registry = "0x8c0faeb5C6bEd2129b8674F262Fd45c4e9468bee";

test("TIPGasPrice is exclusive: fees go to the owner from the block after tipGasPriceBlock", () => {
  expect(feesGoToOwner(config({ tipGasPriceBlock: 95, registry }), 95)).toBe(false);
  expect(feesGoToOwner(config({ tipGasPriceBlock: 95, registry }), 96)).toBe(true);
  expect(feesGoToOwner(config({ tipGasPriceBlock: 0, registry }), 1)).toBe(true);
});

test("without a registry, or without TIPGasPrice, fees go to the creator", () => {
  expect(feesGoToOwner(config({ tipGasPriceBlock: 0 }), 10)).toBe(false);
  expect(feesGoToOwner(config({ tipGasPriceBlock: 0, registry: "0x0000000000000000000000000000000000000000" }), 10)).toBe(false);
  expect(feesGoToOwner(config({ registry }), 10)).toBe(false);
});
