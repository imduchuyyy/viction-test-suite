# EXE-1 Special transactions

Tier: Execution · Milestone: 3 · Test: [tests/execution/EXE-1.test.ts](../../../tests/execution/EXE-1.test.ts) (`EXE-1 ...`)

## Purpose

Special transactions (block-sign to 0x89, randomize to 0x90) are included, ordered, and charged as
vic-geth specifies, and they don't starve normal transactions.

## Setup

- Network: the `default` profile (TIPSigning and TIPRandomize at 0).
- Facts from vic-geth that the criteria rest on:
  - A `sign(uint256,bytes32)` call to `validatorBlockSignContract` (68 bytes of data) is applied
    natively after TIPSigning (`VictionProcessor.applyBlockSigningTransaction`,
    `core/state_processor_viction.go`): nonce + 1, no EVM run, receipt status 1, `gasUsed` 0,
    `cumulativeGasUsed` unchanged, one log with address 0x89 and no topics or data. This applies to any
    sender, as in legacy Viction's `ApplySignTransaction`.
  - Randomize transactions (to 0x90) go through the EVM with a zero gas price.
  - The miner commits the special transactions of the checkpoint's validators first, with the same
    validator's lower-nonce normal transactions (`ExtractSpecialTransactionsForPosv`,
    `miner/worker_posv.go`), then locals, then remotes.
- Accounts: test accounts 0-2 (normal load), test account 3 (a `sign` call from a non-validator).

## Steps

1. Load: from block 3, test accounts 0-2 each send 60 transfers (nonce-ordered, 1 gwei), 20 per
   account per sign interval, to the full node, so blocks around several sign blocks hold both kinds.
2. Non-validator sign: test account 3 sends `sign(<block 5>, <hash of block 5>)` to 0x89 at 1 gwei,
   gas 200,000.
3. Wait until every node has passed `epoch + 5` (35) and every load transfer is mined.
4. Read blocks 1 … 35 and every receipt from the archive node.

## Pass criteria

1. Block-sign charging: every validator `sign` transaction in blocks 1 … 35 has receipt status 1,
   `gasUsed` 0, `cumulativeGasUsed` equal to the previous receipt's (or 0 at index 0), and exactly one
   log: address 0x89, no topics, empty data. The sender's nonce goes up by one and its balance does not
   change between the block before and the block (no other transaction from it in that block).
2. Randomize charging: every randomize transaction has gas price 0, `gasUsed` > 0, and leaves its
   sender's balance unchanged. Its status is 0 (reverted): the shipped contract accepts `setSecret` only
   when `block.number % 900` is 800..849 and `setOpening` only at ≥ 850 (hardcoded for mainnet; see
   CON-13), windows a 30-block epoch never reaches here, so status 1 would mean the contract accepted a
   call outside its window (agreed with the user on 2026-12-14).
3. Block gas: each block's `gasUsed` equals the sum of its receipts' `gasUsed`, so sign transactions
   use none of the block's gas.
4. Ordering: in every block whose creator mined both kinds, no special transaction from a listed
   validator comes after a normal transaction from a non-validator. At least one block holds both
   (otherwise the check is vacuous and the test fails with a setup error).
5. Coverage under load: for every sign block S in 5 … 30 (`S % validatorSignInterval == 0`), every
   genesis validator's `sign(S, hash(S))` is mined by block 35. (Rewards and penalties count signs up
   to the checkpoint; this is the "not starved" side for special transactions.)
6. No starvation of normal transactions: all 180 load transfers are mined, each sender's nonce at
   block 35 is its starting nonce + 60.
7. Non-validator sign: test account 3's `sign` is mined with status 1, `gasUsed` 0, its nonce + 1 and
   its balance unchanged (no fee at 1 gwei), and it is not counted as a signer of block 5: absent from
   the oracle's signers of block 5 and from `posv_getBlockSignersByNumber(4)`, which reports the signers
   of the next sign block strictly above 4, that is 5.
8. The SPEC §6 invariants hold up to block 35.

## Oracle

- Transaction classification from the chain config's addresses and the 4-byte selector
  (`e341eaa4`), as `IsSigningTransaction` / `IsPosvTransaction` define them; validators from checkpoint
  0's `extraData`; creators from the seal (`recoverCreator`).
- Expected signers: `expectedBlockSigners` (`src/oracle/signers.ts`).
- Balances and nonces read at fixed block numbers from the archive node.

## Related

- [EXE-7](EXE-7.md): special transactions mined by any validator.
- Criterion 7 records current behaviour that matches legacy Viction (a non-validator's `sign` is free).
  If the team decides it should be charged, this criterion changes.
