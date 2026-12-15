# EXE-5 Zero-gas contract behaviour

Tier: Execution · Milestone: 5 · Test: [tests/execution/EXE-5.test.ts](../../../tests/execution/EXE-5.test.ts)

## Purpose

A call at gas price 0 to a token that has capacity in the VRC25 registry (a "zero-gas" call) must be
admitted by every validator's txpool even when it arrives from a peer, and must be mined. Every other
zero-price transaction must still be refused by the validators as underpriced: a transfer to an
account, a call to an unregistered contract, a contract creation, or a zero-gas call whose sender does
not hold enough of the token. Deploying the registry must not open a free path. A holder with no VIC
can only use price 0 with value 0. This scenario checks those admission and inclusion rules from
outside.

## Setup

- Network: the same profile as EXE-4 (registry, T1 registered during the test, T2 unregistered).
- Facts from vic-geth that the criteria rest on:
  - Validators raise their pool minimum to `miner.gasprice` (1 gwei) when mining starts. The full and
    archive nodes keep `txpool.pricelimit`, 1 wei [C5].
  - Transactions sent over RPC are local, and local transactions skip the minimum-price check
    (`validateTx`) and the miner's price cut (`Pending(true)`) [C6].
  - A remote transaction under the minimum is admitted only if `posvExemptUnderpriced` holds. For a
    non-special transaction that means all of the following: its price is exactly 0; it has a `to`;
    the head state gives `to` a capacity > 0 in the registry; and `ValidateSponsoredTx` passes. That
    check needs a token balance ≥ `minFee` + v for `transfer(_, v)` and for `transferFrom(sender, _, v)`,
    ≥ `minFee` for any other call, and refuses a zero token balance when `minFee` > 0. `Pending(true)`
    applies the same exemption when the miner collects transactions [C7].
  - The balance check is `balance ≥ value + gasPrice × gas` for every transaction, sponsored or not [C4].
- Every transaction is a legacy EIP-155 transaction signed by the suite with an explicit gas limit
  (200,000) and sent to the full node unless stated. Each case uses its own sender, so a transaction
  that is never mined does not block another case's nonces.
- Senders (unfunded keys from fixed strings unless stated; token balances in genesis):
  - Ha `exe-5 sponsored`: 100 T1;
  - Hb `exe-5 to-account`: no tokens;
  - Fb: `testAccounts[3]`, funded;
  - Hc `exe-5 unregistered`: 100 T2;
  - Hd `exe-5 short`: `minFee` + v − 1 base units of T1;
  - He `exe-5 empty`: no T1;
  - Hf `exe-5 create`: none;
  - Hg `exe-5 priced`: 100 T1;
  - Hh `exe-5 local`: none.
- T1 is registered as in EXE-4 step 2 before step 2 below. The test then waits until every node has
  passed the registration block, so every pool's head state shows the capacity.

## Steps

1. Wait until every node has reached block 2, then register T1 (I calls `apply(T1)`, `applyValue` VIC).
2. Refused at the full node: Hg sends `transfer(R, v)` to T1 at 1 gwei; Hg sends `transfer(R, v)` to T1
   at P (`vrc25GasPrice`); Hg sends `transfer(R, v)` to T1 at price 0 with value 1 wei.
3. Refused by validators, all at price 0 through the full node:
   a. Hb: value-0 transfer to a fresh address;
   b. Fb: value-0 transfer to a fresh address;
   c. Hc: `transfer(R, v)` to T2;
   d. Hd: `transfer(R, v)` to T1;
   e. He: `transfer(R, v)` to T1;
   f. Hf: contract creation of the SMK-5 log contract.
4. Control: Ha sends `transfer(R, v)` to T1 at price 0 through the full node. Wait for its receipt, then
   5 more blocks on every node.
5. Local path: Hh sends a value-0 transfer to a fresh address at price 0 directly to validator-0's RPC.
   Wait for its receipt (bounded by `validators × 3` blocks), then until every node has passed its block.

## Pass criteria

1. Step 2: each of the three is refused by the full node with `insufficient funds for gas * price +
   value`, and none is known to any node. A holder with no VIC must send price 0 and value 0. Legacy
   wallets that send a sponsored transaction at P are refused.
2. Control (step 4): mined with status 1. No validator received it as local (it went to the full node),
   so its inclusion shows a validator admitted it from a peer and its `Pending(true)` kept it. Ha's VIC
   balance stays 0.
3. Step 3: the full node accepts all six into its pending list (local). At the block 5 blocks after the
   control, none has a receipt on any node, no validator's and not the archive node's `txpool_content`
   holds any of them, each sender's nonce is unchanged on every node, and all six are still pending on
   the full node. Cases a, b, and f show that the registry opens nothing for transactions that are not
   calls to a token. Case c shows that a contract with no capacity gets nothing. Cases d and e show
   that the validators apply `ValidateSponsoredTx`.
4. Local path (step 5): validator-0 accepts it. It is mined with status 1 in a block whose creator
   (from the seal) is validator-0, and in no other validator's pool. Hh's VIC balance stays 0, and the
   fee recipient of its block gains 0 from it. This records current behaviour (agreed with the user on 2026-12-14; reported to the vic-geth team as a free-transaction path).
5. Block gas: in every block that holds a test transaction, the header's `gasUsed` equals the sum of
   its receipts' `gasUsed`, and the control's `gasUsed` is part of that sum (zero-price transactions
   use block gas like any other).
6. The SPEC §6 invariants hold up to the last block the test read.

## Oracle

- Admission: a pure helper in [src/oracle/vrc25.ts](../../../src/oracle/vrc25.ts),
  `zeroPriceExempt(capacity, tokenBalance, minFee, sender, data)`, mirroring `posvExemptUnderpriced` +
  `ValidateSponsoredTx`, with unit tests for the transfer / transferFrom / other-call / zero-balance
  cases. Before sending each case of steps 3-4, the test computes the expected exemption from raw
  storage at the head and fails with a setup error if a case does not have the intent it is written for.
- Pool state from `txpool_content` per node; chain state from receipts, nonces, and balances at fixed
  blocks; creators from `recoverCreator`.
- Error strings: geth's `ErrInsufficientFunds`; the validators' `ErrUnderpriced` cannot be read from
  outside on the relay path, so absence from their pools stands in for it, as in EXE-2.

## Related

- [EXE-4](EXE-4.md): what sponsored transactions cost.
- [EXE-2](EXE-2.md): the same pool rules for normal transactions (underpriced on the remote path).
- [EXE-7](EXE-7.md) and [EXE-1](EXE-1.md): the other zero-price exemption, for special transactions to
  0x89 / 0x90 from known signers.
- vic-geth `7ac322f`: `posvExemptUnderpriced`, `posvWithoutExempt` (`core/tx_pool_posv.go`),
  `validateTx` and `Pending` (`core/tx_pool.go`), `ValidateSponsoredTx` (`core/zero_gas.go`).
