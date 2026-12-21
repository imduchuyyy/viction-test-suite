import { type Address, type Hex, type PublicClient, getAddress } from "viem";
import { recoverCreator } from "../chain/header.ts";
import { getPosvHeader } from "../client/blocks.ts";
import type { Genesis } from "../genesis/index.ts";

/** A PoSV special transaction (block-sign or randomize) and the block it was mined in. */
export interface SpecialTxInclusion {
  block: number;
  hash: Hex;
  to: Address;
  sender: Address;
  /** Creator of the block, recovered from its seal. */
  creator: Address;
  gasPrice: bigint;
}

/**
 * Contracts that make a transaction special: the block signer and randomize contracts of the chain config.
 * vic-geth's Transaction.IsPosvTransaction (core/types/transaction_viction.go) hardcodes them as 0x89 and 0x90.
 */
export function specialTxContracts(genesis: Genesis): Address[] {
  const { viction } = genesis.config;
  return [getAddress(viction.validatorBlockSignContract), getAddress(viction.randomizerContract)];
}

/** Every special transaction mined in blocks `from`..`to`, in block order, with its sender and the block's creator. */
export async function collectSpecialTxs(client: PublicClient, contracts: Address[], from: number, to: number): Promise<SpecialTxInclusion[]> {
  const special = new Set<Address>(contracts.map((c) => getAddress(c)));
  const out: SpecialTxInclusion[] = [];
  for (let n = from; n <= to; n++) {
    const block = await client.getBlock({ blockNumber: BigInt(n), includeTransactions: true });
    const txs = block.transactions.filter((tx) => tx.to && special.has(getAddress(tx.to)));
    if (txs.length === 0) continue;
    const creator = await recoverCreator(await getPosvHeader(client, n));
    for (const tx of txs) {
      out.push({ block: n, hash: tx.hash, to: getAddress(tx.to!), sender: getAddress(tx.from), creator, gasPrice: tx.gasPrice ?? 0n });
    }
  }
  return out;
}

/** Selector of `sign(uint256,bytes32)` on the block signer contract. */
export const SIGN_SELECTOR = "0xe341eaa4";

/**
 * The block a `sign(uint256,bytes32)` call signs, or undefined when `tx` is not one. Mirrors vic-geth's
 * Transaction.IsSigningTransaction (core/types/transaction_viction.go): sent to the block signer, with
 * exactly 68 bytes of data that start with the selector. Such a call is applied natively after TIPSigning.
 */
export function decodeSignCall(tx: { to?: Address | null; input: Hex }, blockSigner: Address): { number: number; hash: Hex } | undefined {
  if (!tx.to || getAddress(tx.to) !== getAddress(blockSigner)) return undefined;
  const data = tx.input.toLowerCase();
  if (data.length !== 2 + 68 * 2 || !data.startsWith(SIGN_SELECTOR)) return undefined;
  return { number: Number(BigInt(`0x${data.slice(10, 74)}`)), hash: `0x${data.slice(74)}` as Hex };
}

/** Calldata of `sign(number, hash)`, as vic-geth's CreateBlockSignData builds it. */
export function encodeSignCall(number: number, hash: Hex): Hex {
  return `${SIGN_SELECTOR}${BigInt(number).toString(16).padStart(64, "0")}${hash.slice(2).toLowerCase()}` as Hex;
}

/** Block number a "poison" sign transaction signs: far above any block a test network reaches. */
export const POISON_SIGN_NUMBER = 2 ** 40;

/**
 * Calldata of a "poison" sign transaction: `sign(2^40, 0x00…00)`. Every miner skips a block-sign
 * transaction whose number is not below the block being built, and pops the sender's whole account with it
 * (miner/worker.go commitTransactions), so the sender's later transactions are never mined either.
 */
export function poisonSignData(): Hex {
  return encodeSignCall(POISON_SIGN_NUMBER, `0x${"00".repeat(32)}`);
}

/**
 * The block number vic-geth's miner reads from block-sign calldata: the big-endian uint64 at bytes 28..36
 * (the low 8 bytes of the first argument), or undefined for calldata shorter than 68 bytes, which the miner
 * drops. Mirrors miner/worker.go commitTransactions.
 */
export function minerSignNumber(data: Hex): bigint | undefined {
  const hex = data.slice(2);
  if (hex.length < 68 * 2) return undefined;
  return BigInt(`0x${hex.slice(28 * 2, 36 * 2)}`);
}
