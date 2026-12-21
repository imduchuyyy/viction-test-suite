import { type Hex, bytesToHex, fromRlp, hexToBytes, keccak256, numberToHex, toRlp } from "viem";

/**
 * A minimal Merkle-Patricia trie (Ethereum yellow paper, appendix D), to recompute transaction and
 * receipt roots and to verify eth_getProof account proofs independently of the node.
 */

/** Root of an empty trie: keccak256(rlp("")). */
export const EMPTY_TRIE_ROOT: Hex = "0x56e81f171bcc55a6ff8345e692c0f86e5b48e01b996cadc001622fb5e363b421";

type Node = Hex | Node[];

const toNibbles = (key: Hex): number[] => [...hexToBytes(key)].flatMap((b) => [b >> 4, b & 15]);

/** Hex-prefix encoding of a nibble path (appendix C). */
function hexPrefix(nibbles: number[], leaf: boolean): Hex {
  const flag = (leaf ? 2 : 0) + (nibbles.length % 2);
  const all = nibbles.length % 2 ? [flag, ...nibbles] : [flag, 0, ...nibbles];
  const bytes = new Uint8Array(all.length / 2);
  for (let i = 0; i < bytes.length; i++) bytes[i] = (all[2 * i]! << 4) | all[2 * i + 1]!;
  return bytesToHex(bytes);
}

function decodeHexPrefix(encoded: Hex): { nibbles: number[]; leaf: boolean } {
  const n = toNibbles(encoded);
  const flag = n[0]!;
  return { nibbles: n.slice(flag % 2 ? 1 : 2), leaf: flag >= 2 };
}

/** A child reference: the node itself when its RLP is under 32 bytes, otherwise its hash. */
function ref(node: Node, db?: Map<Hex, Hex>): Node {
  const rlp = toRlp(node as never);
  if ((rlp.length - 2) / 2 < 32) return node;
  const hash = keccak256(rlp);
  db?.set(hash, rlp);
  return hash;
}

function build(items: { key: number[]; value: Hex }[], depth: number, db?: Map<Hex, Hex>): Node {
  if (items.length === 0) return "0x";
  if (items.length === 1) return [hexPrefix(items[0]!.key.slice(depth), true), items[0]!.value];
  let common = 0;
  for (;;) {
    const first = items[0]!.key[depth + common];
    if (first === undefined || items.some((it) => it.key[depth + common] !== first)) break;
    common++;
  }
  if (common > 0) return [hexPrefix(items[0]!.key.slice(depth, depth + common), false), ref(build(items, depth + common, db), db)];
  const branch: Node[] = Array.from({ length: 17 }, () => "0x" as Hex);
  for (let nibble = 0; nibble < 16; nibble++) {
    const group = items.filter((it) => it.key[depth] === nibble);
    if (group.length > 0) branch[nibble] = ref(build(group, depth + 1, db), db);
  }
  const terminal = items.find((it) => it.key.length === depth);
  if (terminal) branch[16] = terminal.value;
  return branch;
}

/**
 * Root of the trie holding `entries` (raw key and value bytes; a value is stored as an RLP string, as
 * go-ethereum's valueNode is). When `db` is given, it
 * receives every hashed node (hash -> RLP), the root included.
 */
export function trieRoot(entries: { key: Hex; value: Hex }[], db?: Map<Hex, Hex>): Hex {
  if (entries.length === 0) return EMPTY_TRIE_ROOT;
  const rlp = toRlp(build(entries.map((e) => ({ key: toNibbles(e.key), value: e.value })), 0, db) as never);
  const root = keccak256(rlp);
  db?.set(root, rlp);
  return root;
}

/** Root of an ordered trie (go-ethereum's DeriveSha): item i under the key rlp(i). */
export function orderedTrieRoot(values: Hex[]): Hex {
  return trieRoot(values.map((value, i) => ({ key: toRlp(i === 0 ? "0x" : numberToHex(i)), value })));
}

/** A receipt's consensus fields, as eth_getTransactionReceipt returns them. */
export interface ReceiptFields {
  status: "success" | "reverted";
  cumulativeGasUsed: bigint;
  logsBloom: Hex;
  logs: { address: Hex; topics: readonly Hex[]; data: Hex }[];
}

const quantity = (v: bigint): Hex => (v === 0n ? "0x" : numberToHex(v));

/** Consensus encoding of a legacy (type 0) post-Byzantium receipt: rlp([status, cumulativeGas, bloom, logs]). */
export function encodeReceipt(r: ReceiptFields): Hex {
  return toRlp([r.status === "success" ? "0x01" : "0x", quantity(r.cumulativeGasUsed), r.logsBloom, r.logs.map((l) => [l.address, [...l.topics], l.data])]);
}

/**
 * Follow `proof` (the node RLPs eth_getProof returns) from `root` along `key` and return the value
 * stored there, or undefined when the proof shows the key is absent. Throws when the proof does not
 * hash up to `root`.
 */
export function verifyProof(root: Hex, key: Hex, proof: Hex[]): Hex | undefined {
  const byHash = new Map<Hex, Hex>(proof.map((rlp) => [keccak256(rlp), rlp]));
  const nibbles = toNibbles(key);
  let pos = 0;
  let node: Node = fromRlp(lookup(byHash, root), "hex") as Node;
  for (;;) {
    if (!Array.isArray(node)) throw new Error(`proof node is not a list`);
    if (node.length === 17) {
      if (pos === nibbles.length) return node[16] === "0x" ? undefined : (node[16] as Hex);
      const child: Node = node[nibbles[pos++]!]!;
      if (child === "0x") return undefined;
      node = resolve(byHash, child);
    } else if (node.length === 2) {
      const { nibbles: path, leaf } = decodeHexPrefix(node[0] as Hex);
      const rest = nibbles.slice(pos, pos + path.length);
      if (rest.length !== path.length || rest.some((n, i) => n !== path[i])) return undefined;
      pos += path.length;
      if (leaf) return pos === nibbles.length ? (node[1] as Hex) : undefined;
      node = resolve(byHash, node[1]!);
    } else {
      throw new Error(`proof node has ${node.length} items`);
    }
  }
}

function lookup(byHash: Map<Hex, Hex>, hash: Hex): Hex {
  const rlp = byHash.get(hash.toLowerCase() as Hex) ?? byHash.get(hash);
  if (!rlp) throw new Error(`proof is missing node ${hash}`);
  return rlp;
}

/** A child is either an embedded node (a list) or the 32-byte hash of a node in the proof. */
function resolve(byHash: Map<Hex, Hex>, child: Node): Node {
  if (Array.isArray(child)) return child;
  if ((child.length - 2) / 2 !== 32) throw new Error(`unexpected child reference ${child}`);
  return fromRlp(lookup(byHash, child), "hex") as Node;
}

/** keccak256 of a hex string's bytes, for secure-trie keys (keccak(address), keccak(slot)). */
export const secureKey = (raw: Hex): Hex => keccak256(raw);
