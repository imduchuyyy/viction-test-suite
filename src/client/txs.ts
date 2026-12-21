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

/**
 * Sign a protected (EIP-155) legacy transaction from `from` and send it to `node`. The nonce defaults
 * to `from`'s pending nonce on `node`.
 */
export async function sendLegacy(
  node: NetworkNode,
  chainId: number,
  from: KeyedAccount,
  tx: { to?: Address; value?: bigint; data?: Hex; gas: bigint; gasPrice: bigint; nonce?: number },
): Promise<Hex> {
  const nonce = tx.nonce ?? (await nonceAt(node, from.address, "pending"));
  const raw = await signTx(from, { type: "legacy", chainId, nonce, gasPrice: tx.gasPrice, gas: tx.gas, to: tx.to, value: tx.value, data: tx.data });
  return sendRaw(node, raw);
}

/**
 * Send a zero-price special transaction from validator `from` to `node`, at `from`'s pending nonce on `node`,
 * and return its hash and nonce. When the node's own special transaction takes that nonce first (`duplicate
 * special transaction` or `nonce too low`), read the nonce again and resend, at most `attempts` times.
 */
export async function sendSpecialAtPendingNonce(
  node: NetworkNode,
  chainId: number,
  from: KeyedAccount,
  tx: { to: Address; data: Hex; gas: bigint },
  attempts = 5,
): Promise<{ hash: Hex; nonce: number }> {
  let lastError: unknown;
  for (let i = 0; i < attempts; i++) {
    const nonce = await nonceAt(node, from.address, "pending");
    try {
      const raw = await signTx(from, { type: "legacy", chainId, nonce, gasPrice: 0n, gas: tx.gas, to: tx.to, value: 0n, data: tx.data });
      return { hash: await sendRaw(node, raw), nonce };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (!/duplicate special transaction|nonce too low/.test(message)) throw err;
      lastError = err;
    }
  }
  throw new Error(`special transaction from ${from.address} not accepted after ${attempts} attempts: ${lastError instanceof Error ? lastError.message : lastError}`);
}
