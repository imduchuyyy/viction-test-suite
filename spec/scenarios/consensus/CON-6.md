# CON-6 TIPSigning penalty

Tier: Consensus · Milestone: 5 · Test: [tests/consensus/CON-6.test.ts](../../../tests/consensus/CON-6.test.ts)

## Purpose

Block-sign transactions decide penalties only under the pre-TIPSigning rule. Before TIPSigning
(`PenalizeValidatorsDefault`), checkpoint C penalizes every validator listed in checkpoint C − epoch that has
no block-sign entry, in the block signer contract's state at C − 1, for any sign block C − epoch … C − 1. It
does not matter how many blocks the validator created. From TIPSigning on (`PenalizeValidatorsTIPSigning`),
penalties count created blocks ([CON-4](CON-4.md)). Block-sign transactions then matter only for a penalized
validator's comeback ([CON-5](CON-5.md)). A listed validator that keeps creating blocks but has no
block-sign transaction is therefore not penalized; it only loses its share of the epoch reward. Legacy
`victionchain` has the same two rules (`HookPenalty`, `HookPenaltyTIPSigning`).

## Setup

- Two cases, each on its own network, one after the other:
  - **A (TIPSigning):** the `default` profile (TIPSigning, TIP2019, TIPRandomize at 0; `posv.epoch` 30,
    `validatorSignInterval` 5, `validatorMinBlockPerEpochCount` 1, `penaltyEpochCount` 2).
  - **B (pre-TIPSigning):** the `pre-tipsigning` profile: `default` without `tipSigningBlock`, so
    `IsTIPSigning` is false for the whole run. `tipSigningBlock` is not an optional fork, so vic-geth's fork-order
    check (`CheckConfigForkOrder`, run by `geth init`) rejects any later fork while it is unset
    ("tipSigningBlock not enabled, but tipRandomizeBlock enabled at 0"). The profile therefore also leaves
    TIPRandomize, TIPGasPrice, TIP2021, the native trading and lending TIPs, Constantinople, Petersburg,
    Istanbul, Saigon, Atlas, and AtlasRefresh unset (agreed with the user on 2026-12-14). TIP2019 stays at 0, so
    sign blocks are still every `validatorSignInterval` blocks, and attestors are still required from block
    `posv.epoch` + 1 on. Side effects that the criteria do not depend on: validators send no randomize
    transactions, the creator-attestor pairing has offset 0, and the EVM runs Byzantium rules.
- X, the validator that does not sign, is `validator-1`. In case B, Y, the validator that does not create
  blocks, is `validator-2`.
- **Keeping X's block-sign transactions out of the chain while X runs.** vic-geth has no flag or RPC that
  turns block signing off. Its node submits a block-sign transaction for every sign block it imports through
  the fetcher, signed by its etherbase wallet. Changing the etherbase (`miner_setEtherbase`) would also stop
  X creating blocks and attesting them. Stopping or pausing X would stall the chain from block
  `posv.epoch` + 1 on, because the creator paired with X would have no attestor (see [CON-1](CON-1.md)).
  Instead, the test sends one "poison" transaction from X's account, signed with X's key from the test
  mnemonic:
  - to `validatorBlockSignContract`, value 0, gas 200,000, gas price 0, at X's pending nonce N;
  - data `sign(2^40, 0x00…00)`.
  The txpool accepts it as a special transaction from a listed validator: it is exempt from the price
  check and promoted straight to pending. Every miner, X's own included, then skips it for good: the block
  number it signs is above the current block, so the miner pops X's whole account for that block, and it
  does this in every block. X's later block-sign (and randomize) transactions, at nonces N + 1, N + 2, …,
  queue behind it and are never mined. X still creates and attests blocks, because neither uses its nonce.
  The test checks the effect on chain (X's nonce stays N) rather than relying on this mechanism.
- No node is stopped or restarted, so nothing has to catch up across a checkpoint (blocker 3) and no
  creator is left without an attestor.
- Case B: Y stops creating blocks (`miner_stop`) but stays online, as in [CON-4](CON-4.md), so it still attests
  and signs. Y mines again just before 2 × epoch. After X is penalized at 2 × epoch, only Y and the third
  validator are listed; otherwise the third validator would be the only creator, the recency rule would block
  it, and the chain would stall. Checkpoint 2 × epoch itself needs Y too: its attestor comes from its own
  validator list, which no longer has X, so X's block 2 × epoch is never attested. With Y stopped, the third
  validator could be the only possible creator of block 60, two hops out of turn (a 40 s wait, above the §6
  liveness limit; seen in `run-2026-12-14T08-39-12-820Z`). Y therefore restarts once every node has block
  2 × epoch − 1 (agreed with the user on 2026-12-14).

## Steps

Both cases:

1. As soon as the network is up, read X's pending nonce N on X's node (`eth_getTransactionCount(X, "pending")`),
   and send the poison transaction at nonce N to X's node. The pending nonce comes from the pool (the first
   nonce after X's contiguous pending transactions). If X's node has left a nonce gap (see "NextNonce gap"
   below), N is that gap, and the poison fills it; X's queued transactions above it then stay stuck behind
   the poison. If it is rejected with `duplicate special transaction`
   or `nonce too low` (X's own block-sign transaction took nonce N first), read the nonce again and resend,
   at most 5 times. If the poison has not been accepted by the time the full node is at block
   `posv.epoch` − 1 (29), fail as a setup error.
2. Record P, the full node's head once the poison is accepted, and check that X's node lists the poison as
   pending at nonce N (`txpool_content`).

Case A:

3. For each checkpoint C in 2 × epoch, 3 × epoch (60, 90), wait until every node has reached C. Read C's hash
   from every node and decode C's header from the full node.
4. Wait until every node has reached 3 × epoch + 1 (91). Read blocks P … 90 from the archive node.

Case B:

3. Wait until the full node is at block `posv.epoch` − `posv.gap` (25) or later. If it is already at
   `posv.epoch` (30) or later, fail as a setup error. Stop Y's miner.
4. Once every node has reached 2 × epoch − 1 (59), start Y's miner again (`miner_start`). If the full node is
   already at 2 × epoch (60) or later, fail as a setup error. While Y does not mine, every third block waits one
   out-of-turn hop, so this wait allows `period` + one hop per block.
5. For each checkpoint C in 60, 90: wait until every node has reached C, read C's hash from every node,
   and decode C's header from the full node.
6. Read blocks P … 89 from the archive node.

## Pass criteria

Case A:

1. Preconditions:
   - X's nonce at block 90 (archive node) is at most N: nothing at nonce N or above was mined. X transactions
     below N that were already in the pools may still be mined after P; this is why the check is on the
     nonce rather than "no X transaction after P";
   - X's node still lists the poison as pending at block 90 or later;
   - X created at least `validatorMinBlockPerEpochCount` blocks in each of 31 … 59 and 61 … 89, so it kept
     creating blocks.
2. At 60 and 90, every node has the same hash. The header's `Penalties` and validator list equal the
   oracle's, in vic-geth's order. Both `Penalties` are empty, and both validator lists contain X.
3. Reward at 90:
   - the reward oracle's signers for 90 are exactly the genesis validators other than X, and X has no reward entry;
   - every stakeholder's balance changes from 89 to 90 by the oracle's amount, as in [SMK-4](../smoke/SMK-4.md).
4. The §6 invariants hold.

Case B:

1. Preconditions:
   - X's nonce at block 89 is at most N;
   - X created at least one block in 31 … 59;
   - Y created no block in 31 … 59;
   - Y and the third validator each have at least one successful `sign` for a sign block in 30 … 55
     included by 59. The NextNonce gap can delay their block-sign transactions by several blocks. If they
     had none, the oracle would rightly expect them to be penalized too, and criterion 3 would not apply.
2. At 60 and 90, every node has the same hash. The header's `Penalties` and validator list equal the
   pre-TIPSigning oracle's, in vic-geth's order.
3. Checkpoint 60's `Penalties` is exactly [X]: X is penalized for not signing although it created blocks.
   Y is not penalized although it created no block, and 60's validator list contains Y but not X.
4. Checkpoint 90's `Penalties` is empty, and its validator list contains Y but not X (X's penalty at 60 still
   applies, `penaltyEpochCount` 2).
5. The oracle reads block-sign transactions from blocks and receipts; vic-geth reads the block signer
   contract's storage. To check they agree, for every sign block s in 30 … 55 the set of successful signers
   of s's hash from receipts equals `getSigners(hash(s))` on the block signer contract at block 59 (archive
   node), and X is in neither.
6. The §6 invariants hold, with X allowed to leave the validator list at 60.

## Oracle

- Case A: `expectedCheckpoint` ([src/oracle/penalties.ts](../../../src/oracle/penalties.ts)) as in [CON-4](CON-4.md),
  and `expectedReward` ([src/oracle/rewards.ts](../../../src/oracle/rewards.ts)) as in SMK-4. The reward at
  3 × epoch counts sign blocks 31 … 60 signed in blocks 31 … 89 by the validators of checkpoint 30. The poison
  is in place before X imports block 30, so X has none of them.
- Case B: a new pre-TIPSigning penalty rule. For checkpoint C (none at the first checkpoint):
  - start from the validators of checkpoint C − epoch, in `extraData` order;
  - remove every address with a successful `sign` transaction, included in blocks C − epoch + 1 … C − 1,
    for the hash of a block s in C − epoch … C − 1 with s % `validatorSignInterval` = 0.
  The order of the rest is kept. This mirrors `PenalizeValidatorsDefault` in vic-geth's
  `internal/victionapi/penalty.go` and legacy `HookPenalty` (`eth/backend.go`). The validator list is the
  same as in CON-4 (`expectedCheckpointValidators`): the checkpoint branch of `Prepare` does not depend on the fork.
- Creators come from the seal (`recoverCreator`), and signatures from blocks and receipts
  (`collectSignatures`). No expected value comes from a `posv_*` method.

## Related

- [CON-4](CON-4.md): the TIPSigning penalty for not creating blocks (case B shows the pre-TIPSigning rule does not have it).
- [CON-5](CON-5.md): where block-sign transactions matter under TIPSigning (comeback).
- [CON-8](CON-8.md): finality, which also counts block-sign transactions.
- [CON-11](CON-11.md): fork transitions; a `forks.json` that activates TIPSigning at an epoch boundary
  could later reuse case B's oracle.
