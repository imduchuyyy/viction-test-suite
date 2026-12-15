# EXE-4 VRC25 / TRC21 issuer-paid fees

Tier: Execution · Milestone: 5 · Test: [tests/execution/EXE-4.test.ts](../../../tests/execution/EXE-4.test.ts)

## Purpose

After Atlas, a call to a token that has capacity in the VRC25 registry is paid for by the registry, out
of the VIC that the token's issuer (or a supporter) deposited for it, not by the sender. A holder with no
VIC can therefore transfer the token: the registry's VIC balance and the token's capacity both drop by
`gasUsed × vrc25GasPrice`, the block's fee recipient gets exactly that, and the token contract itself
moves `minFee` tokens from the holder to the issuer. This scenario checks those amounts, and the cases
where sponsorship does not apply: a token with no capacity, a capacity that does not exceed
`gasLimit × vrc25GasPrice`, and a funded sender whose own gas price is ignored. EXE-8 covers the failed
case.

## Setup

- Network: the `vrc25` profile extended with working VRC25 tokens (see the profile additions in the
  scenario notes), or a new `vrc25-fees` profile with the same content. Like `default`, it has
  Atlas, AtlasRefresh, and TIPGasPrice at block 0, and the chain config's `vrc25GasPrice` (P, from
  the `victest` base: 250,000,000 wei) and `vrc25RegistryContract` [C1].
- Registry: vic-geth's shipped `ZeroGas.bin` at `vrc25RegistryContract`, constructed with
  `vrc25.registryMinCap` (1 VIC). `atlasVRC25MinCap` is never applied with `atlasBlock` 0
  (`ApplyAtlasHardFork` runs only when the block number equals `atlasBlock`, and block 0 is genesis),
  so the profile's minCap holds [C2].
- Tokens: three accounts with the runtime code of vic-geth's shipped `FungibleToken.bin`, a TRC21-style
  token whose storage matches the slots vic-geth reads (balances in slot 0, `minFee` in slot 1, issuer
  in slot 2) [C3]. Each token's genesis storage sets issuer `testAccounts[vrc25.issuerAccount]` (I),
  `minFee` `vrc25.minFee` (1 token), and the holder balances listed below:
  - T1, registered during the test with `apply(T1)`;
  - T2, never registered (capacity 0);
  - T3, registered in genesis with capacity C3 = `lowCapacityGas` × P (100,000 × P), and the registry's
    genesis VIC balance set to C3 so the registry's balance covers its capacities.
- Accounts:
  - I: `testAccounts[issuerAccount]` (0), funded, issuer of all three tokens;
  - F: `testAccounts[holderAccount]` (1), funded, holds `holderBalance` (100) of T1 and of T2;
  - Sup: `testAccounts[2]`, funded, the supporter who calls `charge`;
  - H0: an unfunded key derived from the fixed string `exe-4 holder`, 0 VIC, holds 100 T1;
  - H3: an unfunded key derived from `exe-4 low-capacity holder`, 0 VIC, holds 100 T3;
  - R and S: fresh addresses (recipient and spender) that no other account uses.
- Transactions are legacy EIP-155 transactions signed by the suite and sent with
  `eth_sendRawTransaction` to the full node, with an explicit gas limit (G = 200,000 unless stated).
  A holder with no VIC must use gas price 0: the pool's balance check is `balance ≥ value + gasPrice ×
  gas` with no allowance for sponsorship [C4]. EXE-5 checks that rule.
- Amounts: v = 1 token (1e18 base units); x (approve amount) = 5 tokens.
- Each checked transaction is sent and its receipt awaited before the next, so each one is alone in its
  block B. Before each send the test waits (with `waitFor`) until the head is at least 3 blocks before
  the next checkpoint, so B does not pay a checkpoint reward (`rewardWindow`). If B still pays one, the
  test fails with a setup error, as EXE-3 does.

## Steps

1. Wait until every node has reached block 2.
2. Registration: F calls `apply(T2)` with `applyValue` VIC (F is not T2's issuer). Then I calls
   `apply(T1)` with `applyValue` (10 VIC). Wait until every node has passed I's block A.
3. Sponsored transfer: H0 sends `transfer(R, v)` to T1 at gas price 0, nonce 0.
4. Sponsored non-transfer call: H0 sends `approve(S, x)` to T1 at gas price 0, nonce 1.
5. Funded sender at a normal price: F sends `transfer(R, v)` to T1 at 1 gwei.
6. Unregistered token: F sends `transfer(R, v)` to T2 at 1 gwei.
7. Capacity boundary on T3, H3 at gas price 0, in this order:
   a. `transfer(R, v)` with gas limit K = `lowCapacityGas`, so capacity C3 = K × P exactly;
   b. `transfer(R, v)` with gas limit K − 1;
   c. Sup calls `charge(T3)` with `registryMinCap` VIC;
   d. `transfer(R, v)` with gas limit K.
8. For every block B above, wait until every node has passed it. Then read, at B − 1 and B, from the
   archive node: the sender's VIC balance and nonce, the registry's VIC balance, the token's capacity
   (`tokensState[token]`, raw registry storage), the registry's `tokens` array, and the token balances
   of the sender, R, and I and the allowance `allowed[H0][S]` (raw token storage).

## Pass criteria

1. Registration: F's `apply(T2)` is mined with status 0 and leaves T2's capacity at 0. I's `apply(T1)`
   is mined with status 1. At A, T1's capacity and the registry's VIC balance are each `applyValue`
   higher than at A − 1, and the `tokens` array is one entry longer, with T1 as its last entry.
2. Every transaction of steps 3-7 is mined. Every node returns the same block hash for its block B,
   and that hash is the receipt's block hash. Steps 3, 4, 5, 6, 7a, 7b, and 7d have status 1.
3. Sponsored transfer (step 3), registry side: H0's VIC balance is 0 at B − 1 and at B, and its nonce
   goes from 0 to 1. T1's capacity and the registry's VIC balance both drop by exactly
   `gasUsed × P`. The block's fee recipient gains exactly the oracle's fee total for B, which prices
   this transaction at P.
4. Sponsored transfer, token side: H0's T1 balance drops by v + `minFee`, R's rises by v, and I's rises
   by `minFee` (once: on success the post-transaction hook takes no second fee). The receipt has, from
   T1, `Transfer(H0, R, v)`, `Transfer(H0, I, minFee)`, and `Fee(H0, R, I, minFee)`.
5. Sponsored `approve` (step 4): `allowed[H0][S]` = x. H0's T1 balance drops by `minFee` and I's rises
   by `minFee`. H0's VIC balance stays 0. T1's capacity and the registry's VIC balance both drop by
   `gasUsed × P`. Sponsorship covers every call to a token with capacity, not only `transfer`.
6. Own gas price ignored (step 5): F's VIC balance is the same at B − 1 and B even though F signed at
   1 gwei. T1's capacity and the registry's balance drop by `gasUsed × P`, and the fee recipient gains
   `gasUsed × P`, not `gasUsed × 1 gwei`. The receipt's `effectiveGasPrice` is 1 gwei: before London,
   RPC reports the transaction's own price, not the price charged. This records current behaviour (agreed
   with the user on 2026-12-14).
7. Unregistered token (step 6): F's VIC balance drops by `gasUsed × 1 gwei`, the fee recipient gains
   that amount, the registry's VIC balance is unchanged, and T2's capacity stays 0. On the token side,
   F loses v + `minFee`, R gains v, and I gains `minFee`.
8. Capacity boundary:
   - 7a: not sponsored, because capacity C3 is not greater than K × P. T3's capacity and the registry's
     balance are unchanged, H3's VIC balance stays 0 (gas price 0, so the transaction is free), and the
     fee recipient gains 0 from it. On the token side, H3 loses v + `minFee`, R gains v, and I gains
     `minFee`. This records current behaviour (agreed with the user on 2026-12-14; reported to the vic-geth team as a
     free-transaction path).
   - 7b: sponsored. T3's capacity and the registry's balance drop by `gasUsed × P`.
   - 7c: T3's capacity rises by `registryMinCap` and the registry's balance rises by the same amount.
   - 7d: sponsored, with the same gas limit as 7a. T3's capacity and the registry's balance drop by
     `gasUsed × P`.
9. The SPEC §6 invariants hold up to the last block the test read. Supply is conserved here: each
   sponsored fee moves from the registry to the fee recipient.

## Oracle

[src/oracle/vrc25.ts](../../../src/oracle/vrc25.ts), extended. It computes everything from config,
raw contract storage, blocks, and receipts:

- Storage slots: the token's balances, `minFee`, issuer, and allowances (`allowed`, slot 3) and the
  registry's minCap, `tokens`, and `tokensState`, as in `vicVRC25StorageMap` / `vicZeroGasStorageMap`
  (`core/state/state_viction.go`).
- Sponsorship, following `buyGasZG` after Atlas (`core/state_transition_viction.go`): a call to
  `token` is sponsored if and only if `capacity(token) > gasLimit × P`, with the capacity as it stands
  before the transaction. A sponsored transaction costs its sender nothing. The registry's VIC balance
  and the token's capacity each drop by `gasUsed × P`, and the fee recipient gains `gasUsed × P`. An
  unsponsored transaction costs `gasUsed × gasPrice`, its own price.
- Block fee model: walk the block's transactions in order, starting from capacities read at B − 1.
  Subtract each sponsored fee from the token's capacity, and add `msg.value` for successful
  `apply(token)` / `charge(token)` calls to the registry. Block-sign transactions cost 0 (native, gas
  0). The fee recipient is the owner of the block's creator (`feeRecipientOf`, which must stop refusing
  a deployed registry).
- Token side: the `FungibleToken` semantics. `transfer` moves v, then moves `minFee` to the issuer if
  `minFee` > 0. `approve` moves `minFee` to the issuer. A failed call follows `expectedTokenFee` (EXE-8).

## Related

- [EXE-8](EXE-8.md): the failed sponsored transaction (token fee from the post-transaction hook).
- [EXE-5](EXE-5.md): which zero-price transactions are admitted and mined.
- [EXE-3](EXE-3.md): fees of normal transactions.
- vic-geth `7ac322f`: the sponsorship path is `buyGasZG`, `refundGasZG`, and `rewardValidatorOwner`
  (`core/state_transition_viction.go`). The miner's `ApplyTransaction` now runs the same
  post-transaction hook as import (`posvPostApplyTransaction`, PR #151, `70dd31c`), which EXE-8
  failed on at `3d79a29`.
