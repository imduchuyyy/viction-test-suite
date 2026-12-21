# RPC-2 `eth_*` conformance on PoSV blocks

Tier: RPC · Milestone: 3 · Test: [tests/rpc/RPC-2.test.ts](../../../tests/rpc/RPC-2.test.ts) (`RPC-2 ...`)

## Purpose

The standard `eth_*` methods return consistent, well-formed data for PoSV blocks: Viction header
fields, zero-gas special transactions with synthetic receipts, and checkpoint blocks.

## Setup

- Network: the `default` profile.
- The test sends, before block 25: a transfer, a contract creation (the `LOG_RUNTIME` fixture from
  EXE-3), a call to it that emits a log, and a reverting call. Special transactions come from the
  validators.
- Blocks checked: 0 … `epoch + 5` (35), read from the full node and the archive node.
- New oracle `src/oracle/trie.ts`: an ordered Merkle-Patricia trie root (keccak + RLP, about 100
  lines, no new dependency), with unit tests against go-ethereum's `DeriveSha` vectors (empty root,
  and known roots from go-ethereum's `TestDeriveSha` / receipt tests).

## Steps

1. Wait until every node has passed block 35.
2. For every block 0 … 35: fetch it by number and by hash (full and hydrated transactions),
   `debug_getBlockRlp`, every raw transaction (`eth_getRawTransactionByBlockNumberAndIndex`), and every
   receipt.

## Pass criteria

1. Header: `keccak256(debug_getBlockRlp(n))` equals the block hash; the decoded header (including
   Viction's `validators`, `validator`, `penalties` fields) matches the JSON fields of
   `eth_getBlockByNumber`; `miner` is the zero address (PoSV zeroes the coinbase). The JSON
   (`RPCMarshalHeader`) does not carry the three Viction fields, so they are checked against independent
   data instead: after the first epoch the attestor signature recovers to the attestor the pair oracle
   (`src/oracle/pairs.ts`) gives for the block's creator; `NewAttestors` is a permutation of
   0 … N − 1 at checkpoints after genesis and empty elsewhere; no block carries penalties.
2. Roots: `transactionsRoot` equals the trie root of the raw transactions, and `receiptsRoot` equals
   the trie root of the receipts rebuilt from their JSON (status, cumulative gas, bloom, logs), for
   every block, including those with native sign receipts.
3. Bloom: each block's `logsBloom` is the OR of its receipts' blooms; each receipt's bloom is the
   bloom of its logs (`src/oracle/bloom.ts`).
4. Consistency: by-number and by-hash agree; `eth_getBlockTransactionCountByNumber/ByHash` equal the
   transaction count; `eth_getTransactionByBlockNumberAndIndex`, `…ByBlockHashAndIndex` and
   `eth_getTransactionByHash` return the same transaction; receipt `blockHash`, `blockNumber`,
   `transactionIndex`, `from`, `to`, `contractAddress` are right; the last receipt's
   `cumulativeGasUsed` equals the block's `gasUsed`; uncle counts are 0.
5. Logs: `eth_getLogs` over 0 … 35 with the address 0x89 returns exactly one log per successful
   native `sign` transaction, and with the fixture's address and topic exactly the log of its call;
   the same query by `blockHash` returns the same logs for that block.
6. Calls: `eth_estimateGas` for a plain transfer is 21,000; for a fixture call with a word not
   stored before, the same call sent as a transaction with exactly the estimate as its gas limit
   succeeds and uses at most the estimate (the fixture's SSTORE cost depends on the slot's current
   value, so an earlier receipt is not a valid comparison); `eth_call` of the reverting
   fixture returns an `execution reverted` error.
7. Proofs: `eth_getProof` on the archive node for a test account at block 30 verifies against block
   30's `stateRoot`, and its balance and nonce equal `eth_getBalance` / `eth_getTransactionCount` at 30.
8. Node methods: `eth_chainId` and `net_version` give the profile's chain ID; `eth_syncing` is false;
   `eth_mining` is true on validators and false on the full node; `eth_coinbase` on each validator is
   its etherbase.
9. The SPEC §6 invariants hold up to block 35.

## Oracle

- Hashes and roots computed locally (`viem` keccak/RLP and `src/oracle/trie.ts`); bloom from
  `src/oracle/bloom.ts`; expected gas from `src/oracle/gas.ts`.

## Related

- [EXE-3](../execution/EXE-3.md): the same transaction kinds, checked for execution results.
- [RPC-5](RPC-5.md): GraphQL against the same JSON-RPC data.
