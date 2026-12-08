import { type Address, type Hex, type PublicClient, getAddress, hexToBytes, isAddressEqual } from "viem";

const SIGN_SELECTOR = "0xe341eaa4"; // sign(uint256,bytes32)
const SIGN_DATA_LENGTH = 68;

/** Mirrors Transaction.IsSigningTransaction (core/types/transaction_viction.go). */
export function isSigningTx(tx: { to: Address | null; input: Hex }, blockSigner: Address): boolean {
  return !!tx.to && isAddressEqual(tx.to, blockSigner) && hexToBytes(tx.input).length === SIGN_DATA_LENGTH && tx.input.startsWith(SIGN_SELECTOR);
}

export interface Signature {
  /** Hash of the signed block. */
  signed: Hex;
  signer: Address;
  /** Block that includes the sign transaction. */
  includedIn: number;
}

export interface Signatures {
  /** Hash of every scanned block, by number. */
  hashes: Map<number, Hex>;
  /** Senders of successful sign transactions, by the block hash they sign, in inclusion order. */
  signersByHash: Map<Hex, Address[]>;
  /** Every successful sign transaction, in inclusion order. */
  entries: Signature[];
}

/** Scan blocks `from`..`to` for successful block-sign transactions (as GetBlockSignData counts them). */
export async function collectSignatures(client: PublicClient, blockSigner: Address, from: number, to: number): Promise<Signatures> {
  const hashes = new Map<number, Hex>();
  const signersByHash = new Map<Hex, Address[]>();
  const entries: Signature[] = [];
  for (let n = from; n <= to; n++) {
    const block = await client.getBlock({ blockNumber: BigInt(n), includeTransactions: true });
    hashes.set(n, block.hash);
    for (const tx of block.transactions) {
      if (!isSigningTx(tx, blockSigner)) continue;
      const receipt = await client.getTransactionReceipt({ hash: tx.hash });
      if (receipt.status !== "success") continue;
      const signed = `0x${tx.input.slice(-64)}` as Hex;
      signersByHash.set(signed, [...(signersByHash.get(signed) ?? []), getAddress(tx.from)]);
      entries.push({ signed, signer: getAddress(tx.from), includedIn: n });
    }
  }
  return { hashes, signersByHash, entries };
}
