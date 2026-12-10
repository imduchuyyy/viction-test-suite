# EXE-3 Ethereum compatibility

Tier: Execution · Milestone: 3 · Test: [tests/execution/EXE-3.test.ts](../../../tests/execution/EXE-3.test.ts) (`EXE-3 ...`, one test per criterion)

## Purpose

Ethereum compatibility on a PoSV chain: legacy and EIP-155 transactions, contract create and revert, calldata cost, logs and bloom. These are upstream geth behaviours that the Viction add-ons must leave intact, apart from the deliberate Viction rule for EIP-2028 below.

## Setup

- Network: the `default` profile (3 validators, Homestead … Istanbul at 0, `prometheusBlock`, `berlinBlock`, `londonBlock` unset).
- The archive node runs with `--rpc.allow-unprotected-txs`; the full node keeps geth's default.
- Senders are the test accounts; recipients are fresh addresses no other account uses.
- Every transaction is a legacy transaction at a gas price of 1 gwei (the validators' txpool minimum, `miner.gasprice`'s default), signed by the suite and sent with `eth_sendRawTransaction`.
- Blocks whose balance changes are checked must not pay a checkpoint reward (`rewardWindow`), so those changes are fees and values only; the test throws a setup error otherwise. The fee recipient must exist (the creator has an owner).

## Steps

1. EIP-155 transfer: send 1 VIC to a fresh address with no data.
2. Calldata: send a transfer with 32 zero bytes and 32 non-zero bytes of data and a gas limit of exactly the expected intrinsic gas.
3. Contract creation: deploy two contracts with a fixed init-code prefix that copies and returns the runtime: the SMK-5 log contract (21 bytes) and a revert contract (10 bytes: `SSTORE 1` at slot 0, then `REVERT`).
4. Revert: deploy another revert contract and call it with 1 VIC of value and a 100,000 gas limit.
5. Logs and bloom: deploy a log contract; account A calls it with word w1, then w2, account B with w1.
6. Pre-EIP-155: sign a legacy transfer without a chain ID; send it to the full node, then to the archive node.
7. Typed transaction: sign an EIP-2930 transfer; send it to the full and archive nodes; then send a legacy transfer from the same account at the same nonce.

## Pass criteria

1. The transfer succeeds with `gasUsed` 21,000 and `v` = chainId × 2 + 35 or 36. On every node, in its block, the recipient gains the value, the sender loses value + gasUsed × gasPrice, and the block's fee recipient gains the block's fees.
2. The calldata transfer succeeds with `gasUsed` = 21,000 + 4 per zero byte + 68 per non-zero byte. vic-geth defers EIP-2028 (16 per non-zero byte) to the Prometheus fork on Viction chains, and the default profile leaves Prometheus unset.
3. Each creation succeeds at the address derived from the sender and nonce, with `gasUsed` = 53,000 + calldata + 24 (init-code execution) + 200 per runtime byte; every node has the runtime code and the sender's nonce + 1.
4. The call's status is `reverted`, `gasUsed` = 21,000 + 20,012 (execution up to the `REVERT`, which returns the rest), no logs. On every node: the sender loses only gasUsed × gasPrice, the contract's balance and slot 0 stay 0, the sender's nonce goes up by one.
5. On every node, in each block holding the calls: every receipt's `logsBloom` equals the bloom of its logs; the block's `logsBloom` equals the OR of its receipts' blooms and the bloom of all its logs. `eth_getLogs` over the window returns, in chain order, the three calls for the contract address, the w1 calls for topic w1, only the w2 call for contract + w2, and nothing for an unused address.
6. The full node refuses it with `only replay-protected (EIP-155) transactions allowed over RPC`; the archive node accepts it under its hash (`v` 27 or 28), it is mined, and the recipient has the value on every node.
7. Both nodes refuse the EIP-2930 transaction with `invalid sender`: geth 1.10's `TxPool.addTxs` recovers the sender with the pool's signer before `validateTx`'s type check, and before Berlin that signer cannot read a typed transaction. The legacy control is mined; the typed hash is unknown on every node and the sender's nonce counts only the control.
8. The SPEC §6 invariants hold up to the last block the test read.

## Oracle

- [src/oracle/gas.ts](../../../src/oracle/gas.ts): intrinsic gas (base cost of a call or creation plus each data byte), the 200-gas code deposit, and whether EIP-2028 applies (`ChainConfig.IsEIP2028`: Prometheus on a Viction chain, Istanbul otherwise). The init-code and revert execution costs are derived opcode by opcode in the test's comments.
- [src/oracle/bloom.ts](../../../src/oracle/bloom.ts): the 2048-bit log bloom, checked against go-ethereum's `TestBloomExtensively` vector.
- [src/oracle/fees.ts](../../../src/oracle/fees.ts): the block's fee recipient and the fees credited to it.
- Contract addresses come from viem's `getContractAddress` (sender and nonce).

## Related

- [SMK-5](../smoke/SMK-5.md): the basic transfer, deploy, and log path, checked for agreement across nodes.
- [EXE-2](EXE-2.md): txpool admission rules for the same kind of transactions.
- SPEC §11 asks what `prometheusBlock` changes; EIP-2028 pricing is one answer. A profile with Prometheus active would cover the 16-gas side.
