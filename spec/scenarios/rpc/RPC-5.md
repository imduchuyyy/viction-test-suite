# RPC-5 GraphQL agrees with JSON-RPC

Tier: RPC · Milestone: 5 · Test: [tests/rpc/RPC-5.test.ts](../../../tests/rpc/RPC-5.test.ts)

## Purpose

vic-geth's GraphQL service returns the same data as JSON-RPC for PoSV blocks: blocks, transactions, receipts,
logs, account state, and calls. The service is started with `--graphql` and served at `/graphql` on the HTTP
RPC port. The data covered includes:
- checkpoints, whose `extraData` lists the validators;
- native block-sign transactions, with synthetic receipts (gas 0, one log with no topics);
- reverted calls;
- contract creations.

The GraphQL schema is upstream geth 1.10.7's, unchanged by vic-geth. It has no field for the PoSV header fields
(`NewAttestors`, `Attestor`, `Penalties`, `Posv`). A GraphQL client sees them only through the block hash, which
commits to them.

## Setup

- Network: the `default` profile.
- Endpoint: the full node already starts with `--graphql` (`src/network/network.ts:110`). The endpoint is
  `http://127.0.0.1:<full node HTTP port>/graphql`: `PORT_BASE + 10 × 3 + 1` (21031).
- New helper `src/client/graphql.ts`:
  - a plain `fetch` POST of `{ query, variables }` to `new URL("/graphql", node.rpcUrl)`;
  - throws on a non-200 status or any `errors` entry; GraphQL errors come back as HTTP 400.
- Setup transactions, sent as soon as `startNetwork` returns (block 20 at the latest), from test account `a`:
  1. a 1-wei transfer, signed locally with `signTx` and submitted through GraphQL `sendRawTransaction`;
  2. a `LOG_RUNTIME` creation, a call to it that emits a log, a `REVERT_RUNTIME` creation, and a call to it
     that reverts, all through JSON-RPC, as in RPC-2.
- Blocks checked: 0 to H, where `H = max(epoch + validatorSignInterval, L + validatorSignInterval)` (at least 35)
  and L is the block of the last setup transaction. H covers checkpoint 30, its native sign transactions, and
  every setup transaction.

## Steps

1. Send the setup transactions. Record the hash GraphQL returns for the transfer.
2. Wait until every node has passed H.
3. For every block 0 to H, on the full node, run:
   - GraphQL `block(number: n)` and `block(hash: …)` with the full selection set (below);
   - JSON-RPC `eth_getBlockByNumber(n, true)`, `eth_getTransactionReceipt` for each transaction, and
     `debug_getBlockRlp(n)`.
4. Range and lookup queries:
   - GraphQL `blocks(from: 0, to: H) { number hash }`;
   - `transaction(hash)` for every transaction;
   - `logs(filter: {fromBlock: 0, toBlock: H})`, also with `addresses: [validatorBlockSignContract]`, and with
     the fixture's address and `topics: [[word]]`;
   - `block(number: n) { logs(filter: {}) }` for every block.
5. Account state at blocks 0, `epoch` (30), and H:
   - addresses: `a`, the recipient, the log fixture, `validatorContract`, `validatorBlockSignContract`,
     `randomizerContract`, the validators, the owner, and `rewardFoundationAddress`;
   - GraphQL: `block(number) { account(address) { balance transactionCount code storage(slot: 0x0) } }`;
   - JSON-RPC: `eth_getBalance`, `eth_getTransactionCount`, `eth_getCode`, and `eth_getStorageAt` at the same
     block.
6. Calls at block H, both through GraphQL `block(number: H) { call(data) estimateGas(data) }` and through
   `eth_call` / `eth_estimateGas` at H:
   - the log fixture with a word not stored before;
   - the revert fixture;
   - a plain transfer.
7. Top-level reads:
   - `chainID`, `syncing`, and `gasPrice`;
   - `block(number: head + 1000)`;
   - `transaction(hash: keccak256("rpc-5 unknown"))`.

Block selection set: `number hash parent { hash } nonce transactionsRoot transactionCount stateRoot receiptsRoot
miner { address } extraData gasLimit gasUsed baseFeePerGas timestamp logsBloom mixHash difficulty
totalDifficulty ommerCount ommers { hash } ommerHash`, plus `transactions { hash nonce index from { address }
to { address } value gasPrice maxFeePerGas maxPriorityFeePerGas gas inputData block { hash number } status
gasUsed cumulativeGasUsed effectiveGasPrice createdContract { address } logs { index account { address }
topics data transaction { hash } } r s v type accessList { address } }`.

## Pass criteria

1. **Transport.** Every query answers HTTP 200 with `data` and no `errors`.
2. **Blocks.** For every block 0 to H, the GraphQL block, by number and by hash, equals
   `eth_getBlockByNumber`:
   - Field mapping: `number`, `hash`, `parent.hash` ↔ `parentHash`, `nonce`, `transactionsRoot`, `stateRoot`,
     `receiptsRoot`, `miner.address` ↔ `miner`, `extraData`, `gasLimit`, `gasUsed`, `timestamp`, `logsBloom`,
     `mixHash`, `difficulty`, `totalDifficulty`, `ommerHash` ↔ `sha3Uncles`, `transactionCount` ↔ the
     transaction count.
   - Numbers are compared as integers. GraphQL `Long` is a JSON number; `hexutil.Uint64` fields (`timestamp`,
     `gas`, …) and `BigInt` fields are 0x-hex strings.
   - Exceptions and extras:
     - at block 0, `parent` is null where JSON-RPC's `parentHash` is zero;
     - `miner.address` is the zero address;
     - `baseFeePerGas` is null and JSON-RPC has no `baseFeePerGas`;
     - `ommerCount` is 0 and `ommers` is empty;
     - at checkpoints, `extraData` carries the validator list byte-for-byte;
     - `hash` equals `keccak256` of the header in `debug_getBlockRlp(n)`.
3. **Transactions.** Each GraphQL transaction `i` of block `n` equals
   `eth_getBlockByNumber(n, true).transactions[i]`:
   - same `hash`, `nonce`, `index` ↔ `transactionIndex`, `from.address`, `to.address` (null for creations),
     `value`, `gasPrice`, `gas`, `inputData` ↔ `input`, `r`, `s`, `v`, and `block.hash` / `block.number`;
   - `type` is 0, `maxFeePerGas` and `maxPriorityFeePerGas` are null, and `accessList` is empty;
   - `transaction(hash)` returns the same values.
4. **Receipts.** Each GraphQL transaction's `status`, `gasUsed`, `cumulativeGasUsed`, `effectiveGasPrice`,
   `createdContract.address` ↔ `contractAddress`, and `logs` equal `eth_getTransactionReceipt`. Logs are
   compared on `index` ↔ `logIndex`, `account.address` ↔ `address`, `topics`, `data`, and
   `transaction.hash` ↔ `transactionHash`. The data includes:
   - at least one native sign transaction: status 1, `gasUsed` 0, one log from the block signer with no topics
     and data `0x`;
   - the reverted call: status 0, no logs;
   - the creation: `createdContract` is the receipt's `contractAddress`.
5. **Logs.**
   - Top-level `logs` over 0 to H equals `eth_getLogs` over the same range (same entries in the same order):
     unfiltered, filtered by the block signer, and filtered by the fixture address and topic.
   - Each block's `logs(filter: {})` equals `eth_getLogs({ blockHash })`.
6. **Accounts.** `balance`, `transactionCount`, `code`, and `storage(0x0)` equal the JSON-RPC values for every
   address and block in step 5.
7. **Calls.**
   - Log fixture: GraphQL `call` returns status 1 and the same data as `eth_call`.
   - Revert fixture: GraphQL returns status 0 and data `0x`, while `eth_call` returns an `execution reverted`
     error.
   - `estimateGas` equals `eth_estimateGas` at H for all three calls. For the transfer it is 21,000.
8. **Mutation.**
   - The hash `sendRawTransaction` returns equals `keccak256(raw)`.
   - That transaction is mined with status success.
   - `eth_getTransactionByHash` on validator-0 (another node) returns it, so it propagated.
9. **Top level.**
   - `chainID` equals `eth_chainId` and the profile's `chainId`.
   - `syncing` is null and `eth_syncing` is false.
   - `gasPrice` equals `eth_gasPrice`: read GraphQL, then JSON-RPC, then GraphQL; repeat until the head
     number is the same before and after.
   - The unknown block and the unknown transaction are null in GraphQL, and `eth_getBlockByNumber` /
     `eth_getTransactionByHash` return null.
10. **Invariants.** The SPEC §6 invariants hold up to block H.

## Oracle

- JSON-RPC on the same node is the reference. RPC-2 checks it against independent oracles: header RLP, trie
  roots, blooms, and proofs.
- RPC-5 adds:
  - the hash check against `keccak256(debug_getBlockRlp)`;
  - `chainId` from the profile;
  - the transfer estimate from `TX_GAS` (`src/oracle/gas.ts`).

## Related

- [RPC-2](RPC-2.md): the same transaction kinds, checked over JSON-RPC.
- [EXE-3](../execution/EXE-3.md): their execution results.
- vic-geth's `graphql/` holds only upstream commits (`git log -- graphql`: #23052 and earlier).
