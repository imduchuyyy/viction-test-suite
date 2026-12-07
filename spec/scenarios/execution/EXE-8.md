# EXE-8 A failed sponsored VRC25 transaction is charged the same by the creator and every importer

Tier: Execution · Milestone: 3 · Test: [tests/execution/EXE-8.test.ts](../../../tests/execution/EXE-8.test.ts) (`EXE-8 a failed sponsored VRC25 transaction is mined and charged the token fee on every node`)

## Purpose

After Atlas, when a transaction to a token registered in the VRC25 registry fails, the sender pays the
token's `minFee` in tokens to the issuer. The validator that builds the block and every node that
imports it must apply that charge the same way, otherwise they compute different state roots, the
block is rejected, and the transaction stays pending for the next creator to fail on.

## Setup

- Network: the `vrc25` profile, which is the `default` profile (3 validators, Atlas and AtlasRefresh at
  block 0) plus:
  - the VRC25 registry at `vrc25RegistryContract`, deployed from vic-geth's shipped
    `contracts/zerogas/contract/build/ZeroGas.bin` with `vrc25.registryMinCap` as its `minCap`;
  - a fixture token at `vrc25.token`. Its storage uses the layout vic-geth reads
    (`core/state/state_viction.go`: balances in slot 0, `minFee` in slot 1, issuer in slot 2): issuer
    `testAccounts[vrc25.issuerAccount]`, `minFee` `vrc25.minFee`, and a balance of `vrc25.holderBalance`
    for `testAccounts[vrc25.holderAccount]`. Its code answers `issuer()` from slot 2 and reverts every
    other call, so any call to it fails.
- Token amounts in the profile are in whole tokens with 18 decimals; VIC amounts are in VIC.
- The issuer and the holder are funded test accounts, so both hold VIC.

## Steps

1. Wait until every node has reached block 2.
2. The issuer calls the registry's `apply(token)` with `vrc25.applyValue` VIC. Wait for its receipt on
   the full node and check that it succeeded and that `getTokenCapacity(token)` is above zero.
3. The holder sends `transfer(issuer, 1)` to the token, with the pool's gas price and an explicit gas
   limit of 100,000 (gas estimation fails on a reverting call). The token reverts it.
4. Wait for its receipt on the full node, then until every running node is past its block B.
5. Read, at blocks B−1 and B, from the archive node: the holder's and the issuer's token balances
   and the token's `minFee` (raw token storage), the token's capacity in the registry (raw registry
   storage), and the holder's VIC balance.

## Pass criteria

1. The transaction is mined: every node returns the same block hash for B, that hash is the
   receipt's block hash, and the receipt's status is 0 (failed).
2. It went through the sponsored path: the holder's VIC balance is the same at B−1 and B, and the
   token's registry capacity at B is lower than at B−1. Without this, the scenario would not exercise
   the zero-gas fee handling.
3. The token fee was charged: the holder's token balance dropped by the expected fee and the
   issuer's rose by it.

## Oracle

[src/oracle/vrc25.ts](../../../src/oracle/vrc25.ts), computed from contract storage only:

- Storage slots follow vic-geth's layout (`vicVRC25StorageMap` and `vicZeroGasStorageMap` in
  `core/state/state_viction.go`): mapping entries at `keccak256(key . slot)`.
- The expected fee follows `PayTxFeeUsingToken` (`core/zero_gas.go`): nothing if the token has no
  issuer or the holder's balance is zero, otherwise `min(minFee, holderBalance)`, read at B−1.
  It assumes `processZeroGas` charges at all (capacity after the transaction above
  gasUsed × `vrc25GasPrice`), which the setup's capacity guarantees; that condition is not modelled.

## Related

- [EXE-4](EXE-4.md) and [EXE-5](EXE-5.md): the broader VRC25 and zero-gas scenarios; this one covers only
  the failed-transaction token fee.
- vic-geth `posv-v1.10.7` at `3d79a29`: block import (`StateProcessor.Process`, `core/state_processor.go`)
  calls `VictionProcessor.PostApplyTransaction` → `processZeroGas` → `PayTxFeeUsingToken` after each
  transaction; the miner (`commitTransaction` in `miner/worker.go`) applies transactions with
  `core.ApplyTransaction`, which does not.
