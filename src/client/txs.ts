import { type Address, type Hex, type TransactionSerializable, hexToNumber, numberToHex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import type { KeyedAccount } from "../genesis/accounts.ts";
import type { NetworkNode } from "../network/network.ts";
import { rpc } from "../rpc.ts";

/**
 * Sign `tx` with `account`'s key and return the raw transaction. A legacy transaction without a
 * chainId is signed without EIP-155 replay protection (v = 27 or 28).
 */
export async function signTx(account: KeyedAccount, tx: TransactionSerializable): Promise<Hex> {
  return privateKeyToAccount(account.privateKey).signTransaction(tx);
}

/**
 * Submit a raw transaction to `node` and return its hash. Goes through the plain JSON-RPC helper so a
 * rejection surfaces as an RpcError carrying geth's own message (for example `nonce too low`).
 */
export async function sendRaw(node: NetworkNode, raw: Hex): Promise<Hex> {
  return rpc<Hex>(node.rpcUrl, "eth_sendRawTransaction", [raw]);
}

/**
 * `address`'s nonce on `node` at block `at`: a block number, `latest`, or `pending`, which also counts
 * the transactions in the node's txpool. Assertions read at a block number every node has passed.
 */
export async function nonceAt(node: NetworkNode, address: Address, at: number | "latest" | "pending"): Promise<number> {
  const tag = typeof at === "number" ? numberToHex(at) : at;
  return hexToNumber(await rpc<Hex>(node.rpcUrl, "eth_getTransactionCount", [address, tag]));
}

/** A transaction as txpool_content lists it. */
export interface PoolTx {
  hash: Hex;
  nonce: Hex;
  gasPrice: Hex;
}

/** `node`'s txpool: per account (checksummed) and nonce (decimal), the pending and queued transactions. */
export interface PoolContent {
  pending: Record<string, Record<string, PoolTx>>;
  queued: Record<string, Record<string, PoolTx>>;
}

export async function poolContent(node: NetworkNode): Promise<PoolContent> {
  return rpc<PoolContent>(node.rpcUrl, "txpool_content");
}

/** Whether `hash` is anywhere in `node`'s txpool, pending or queued. */
export async function inPool(node: NetworkNode, hash: Hex): Promise<boolean> {
  const content = await poolContent(node);
  return [content.pending, content.queued].some((byAccount) => Object.values(byAccount).some((byNonce) => Object.values(byNonce).some((tx) => tx.hash === hash)));
}
