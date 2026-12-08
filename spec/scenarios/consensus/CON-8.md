# CON-8 Finality

Tier: Consensus · Milestone: 2 · Test: [tests/consensus/CON-8.test.ts](../../../tests/consensus/CON-8.test.ts) (`CON-8 block finality follows the block-sign transactions of each block's signed block`)

## Purpose

Block-sign transactions accumulate, and `posv_getBlockFinality*` reaches the expected value for every
block: the share of the validators that signed the block's signed block, raised to the finality of the
nearest finalized block ahead.

## Setup

- Network: the `default` profile (3 validators, `posv.epoch` 30, `validatorSignInterval` 5,
  `consensusLimitTimeFinality` 30 from the `victest` chainspec). TIP2019 and TIPSigning are active
  from the genesis.
- The test sends no transactions.
- So that some blocks are signed by only part of the validators, one validator is stopped for a while
  in the first epoch, where blocks need no attestor (see [CON-1](CON-1.md)).

## Steps

1. Let h be the larger of 3 and the full node's head. If h is past `posv.epoch` − `validatorSignInterval` − 6
   (19), fail as a setup error. Wait for block h on the full node and stop its creator V.
2. Wait until the full node is `validatorSignInterval` + 1 blocks past the block where V stopped, so V
   missed at least one sign block, then restart V (`restartNode`). The bound in step 1 lets V catch up
   before checkpoint 30: a catch-up batch holding a checkpoint and its parent stalls vic-geth
   `3d79a29` for about 20 minutes (see `.agents/status.md`).
3. Wait until every node has reached block 2 × `posv.epoch` + `validatorSignInterval` + 1 (66), so the
   signed block of every block in the first epoch is at least `consensusLimitTimeFinality` blocks below
   the head.
4. For every block 1 … `posv.epoch` (30), read from the full node:
   - `posv_getBlockFinalityByNumber`, `posv_getBlockFinalityByHash`, and
     `posv_getBlockFinalityByHashOrNumber` (with the number and with the hash);
   - `posvdebug_getBlockFinalityByNumber` (`finality`, `signerFinality`, and the closest finalized
     block).

## Pass criteria

1. Each of the four `posv_getBlockFinality*` results equals the oracle's finality, for every block in
   1 … 30.
2. `posvdebug_getBlockFinalityByNumber` reports the oracle's `finality` and `signerFinality`, and the
   closest finalized block number and finality the oracle finds (none when the signer finality is 100).
3. Coverage: at least one block has a signer finality below 100 and a finality raised by a finalized
   block ahead, and at least one block has a signer finality of 100.
4. The §6 invariants hold, apart from V while it is stopped.

## Oracle

`FinalityOracle` ([src/oracle/finality.ts](../../../src/oracle/finality.ts)), from headers, blocks, and
receipts. For a block n below the head:

- Its **signed block** s is the next multiple of `validatorSignInterval` strictly after n (a sign block
  maps to the one after it), or n itself when s is not below the head.
- Its **signer finality** is ⌊100 × k / v⌋, where v is the number of validators in the `extraData` of
  checkpoint `checkpointOf(s)` and k the number of them that created s, attested s, or sent a successful
  `sign` transaction for s's hash in blocks s + 1 … s + `consensusLimitTimeFinality`.
- If that is 100, the **finality** is 100. Otherwise the oracle scans the sign blocks from n rounded up to
  a multiple of `validatorSignInterval` towards the head, keeps the first block with the highest signer
  finality, and stops at the first 100. The finality is that block's signer finality when it is higher,
  else the block's own.

The oracle refuses a block whose signed block is within `consensusLimitTimeFinality` blocks of the head,
because its answer would depend on how far the chain has moved.

It mirrors `getBlockFinalityByHeader`, `getSignerFinalityOfHeader`, `findNearestSignedBlock`,
`getGoverningValidators`, `getSigners`, and `findClosestFinalizedBlock` in vic-geth's `eth/api_posv.go`.

## Related

- [SMK-6](../smoke/SMK-6.md): posv RPC sanity, including `posv_getBlockSigners*` against the signers oracle.
- [RPC-1](../rpc/RPC-1.md): every `posv_*` / `posvdebug_*` method.
