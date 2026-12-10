import { type Hex, hexToBytes } from "viem";
import type { Genesis } from "../genesis/index.ts";

/** Gas of a transaction that is not a contract creation (params.TxGas). */
export const TX_GAS = 21_000n;
/** Gas of a contract-creation transaction from Homestead on (params.TxGasContractCreation). */
export const TX_GAS_CONTRACT_CREATION = 53_000n;
/** Gas per zero byte of transaction data (params.TxDataZeroGas). */
export const TX_DATA_ZERO_GAS = 4n;
/** Gas per non-zero byte of transaction data before Istanbul (params.TxDataNonZeroGasFrontier). */
export const TX_DATA_NON_ZERO_GAS_FRONTIER = 68n;
/** Gas per non-zero byte of transaction data from Istanbul on, EIP-2028 (params.TxDataNonZeroGasEIP2028). */
export const TX_DATA_NON_ZERO_GAS_EIP2028 = 16n;
/** Gas per byte of code a contract creation stores (params.CreateDataGas). */
export const CREATE_DATA_GAS = 200n;

/** Whether a fork scheduled at `forkBlock` (a chain config field) is active at block `n`. */
export function forkActive(forkBlock: unknown, n: number): boolean {
  return typeof forkBlock === "number" && forkBlock <= n;
}

/**
 * Whether EIP-2028's calldata price applies at block `n`. Ethereum gets it with Istanbul; a Viction
 * chain (a chain config with a `viction` section) only from the Prometheus fork, whatever
 * `istanbulBlock` says. Mirrors ChainConfig.IsEIP2028 in vic-geth's params/config.go.
 */
export function eip2028Active(genesis: Genesis, n: number): boolean {
  if (genesis.config.viction) return forkActive(genesis.config.prometheusBlock, n);
  return forkActive(genesis.config.istanbulBlock, n);
}

/**
 * Intrinsic gas of a legacy transaction with no access list, from Homestead on: the base cost of a
 * call or a creation plus the price of each data byte. Mirrors IntrinsicGas in core/state_transition.go.
 */
export function intrinsicGas(data: Hex, create: boolean, eip2028: boolean): bigint {
  const bytes = hexToBytes(data);
  const nonZero = BigInt(bytes.filter((b) => b !== 0).length);
  const zero = BigInt(bytes.length) - nonZero;
  const nonZeroGas = eip2028 ? TX_DATA_NON_ZERO_GAS_EIP2028 : TX_DATA_NON_ZERO_GAS_FRONTIER;
  return (create ? TX_GAS_CONTRACT_CREATION : TX_GAS) + nonZero * nonZeroGas + zero * TX_DATA_ZERO_GAS;
}

/** Gas a successful contract creation pays to store `codeLength` bytes of runtime code. */
export function codeDepositGas(codeLength: number): bigint {
  return BigInt(codeLength) * CREATE_DATA_GAS;
}
