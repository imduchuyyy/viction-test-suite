# EXE-2 Normal txpool behaviour

Tier: Execution · Milestone: 3 · Test: [tests/execution/EXE-2.test.ts](../../../tests/execution/EXE-2.test.ts) (`EXE-2 ...`, one test per group of criteria)

## Purpose

Normal txpool behaviour: nonce gaps, replacement by fee, rejections for underpriced or insufficient funds. These are upstream geth rules; the PoSV exemptions for special and zero-gas transactions must not change them for normal transactions.

## Setup

- Network: the `default` profile.
- Transactions are legacy EIP-155 transfers signed by the suite and sent with `eth_sendRawTransaction`, by default to the full node, at 1 gwei: the validators' minimum for remote transactions (`miner.gasprice`, 1 gwei by default, set with `TxPool.SetGasPrice` when mining starts).
- A block comes every 2 s, so a pending transaction is mined almost at once. The replacement checks therefore run on a queued transaction, held behind a nonce gap, where nothing can mine it.
- Only mining nodes raise their pool minimum to `miner.gasprice` (`cmd/geth/main.go`); the full and archive nodes keep `txpool.pricelimit`, 1 wei. Transactions submitted over RPC are also local, and local transactions skip the minimum-price check. So the underpriced case is checked on the remote path: the full node takes the transaction and relays it, and the validators must refuse it.
- Accounts: test accounts 0 (gap and replacement), 1 (rejections), 2 (control), 3 (underpriced), and an unfunded key derived from a fixed string.

## Steps

1. Nonce gap: with account 0 at nonce n, send nonce n + 1, then wait 5 blocks.
2. Replacement: send nonce n + 1 again at the threshold price minus 1 wei, then at exactly the threshold, gasPrice × (100 + 10) / 100.
3. Fill the gap: send nonce n.
4. Rejections: mine one transfer from account 1 and wait until the full node's pool drops it, then send: a different transaction at that mined nonce; a transfer from the unfunded account; a transfer with data and one gas below its intrinsic gas; a transfer with the genesis gas limit + 1 gas. Wait 5 blocks. (The miner moves the limit from the genesis value down toward its 8M ceiling, so no block's limit exceeds the genesis value; the head's limit would race the pool, which resets to a new head asynchronously.)
5. Underpriced: send a transfer from account 3 at half the minimum price to the full node, then a control transfer from account 2 at the minimum, and wait 5 blocks after the control is mined.

## Pass criteria

1. The nonce n + 1 transaction is in the full node's `txpool_content` queued (not pending) list, and after 5 blocks it is not mined and the account's nonce is still n.
2. One wei under the threshold is refused with `replacement transaction underpriced`; exactly the threshold is accepted, replaces the original in the queue, and the original leaves the pool.
3. Nonce n and the replacement are mined, n first (block, then index). On every node the recipient holds the values of the filler and the replacement, not the original, and the sender's nonce is n + 2.
4. The refusals carry geth's messages: `nonce too low`, `insufficient funds for gas * price + value`, `intrinsic gas too low`, `exceeds block gas limit`; none enters the full node's pool. At the block 5 blocks later, on every node, account 1's nonce counts only its mined transfer and the unfunded account's nonce is 0.
5. The full node accepts the underpriced transfer into its pending list, and the archive node, a non-mining peer, receives it, which shows the full node relays it. The control is mined. 5 blocks later the underpriced transfer has no receipt on any node, its sender's nonce is unchanged, no validator's pool holds it, and it is still pending on the full node.
6. No refused or replaced transaction (6 in all) is known to any node (`eth_getTransactionByHash` is null).
7. The SPEC §6 invariants hold up to the last block the test read.

## Oracle

- Expected values come from geth's txpool rules and their default configuration (price bump 10 %, `miner.gasprice` 1 gwei), and from [src/oracle/gas.ts](../../../src/oracle/gas.ts) for the intrinsic gas.
- Pool state is read with `txpool_content`; chain state with receipts, `eth_getTransactionCount`, and balances at fixed block numbers.

## Related

- [EXE-3](EXE-3.md): execution of the same kinds of transactions.
- [EXE-7](EXE-7.md): the PoSV exemption of zero-price special transactions in the same pool (`posvExemptUnderpriced`, `Pending(true)`).
- vic-geth `core/tx_pool.go`: `validateTx` (order of the checks), `txList.Add` (price bump), `enqueueTx` (queued replacement).
