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
