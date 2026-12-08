# CON-3 Unvote, resign, and withdraw

Tier: Consensus · Milestone: 2 · Test: [tests/consensus/CON-3.test.ts](../../../tests/consensus/CON-3.test.ts) (`CON-3 unvoted and resigned caps stay locked until the withdraw delay, and a resigned validator leaves at the next checkpoint`)

## Purpose

Unvote, resign, and withdraw: a resigned validator leaves the set at the expected checkpoint. Unvoted
and resigned funds stay locked until the withdraw delay has passed, and are then released in full.

## Setup

- Network: the `default` profile (3 validators, `posv.epoch` 30, `posv.gap` 5, min voter cap 25 VIC,
  candidate and voter withdraw delays of 10 blocks).
- Voter T is the first test account; the genesis owner owns every genesis candidate. The resigned
  validator R is `validator-2`.

## Steps

1. T sends `vote(validator-0)` with 2 × min voter cap (50 VIC) and waits for the receipt.
2. T sends `unvote(validator-0, 50 VIC)` (block U). At the same time, the owner sends `resign(R)`
   (block S).
3. Let W_T = U + voter withdraw delay and W_R = S + candidate withdraw delay. Let G be the first gap
   block at or after S, and C = G + gap its checkpoint.
4. For each withdrawal (T at W_T, the owner at W_R): find its index in the sender's
   `getWithdrawBlockNumbers()`, and simulate `withdraw(W, index)` from the sender with `eth_call` at
   block W − 1 and at block W, on the archive node.
5. Once the head is past W, send each `withdraw(W, index)` and wait for its receipt (block r).
6. Wait until every node has reached C + 3 × validators (block E).

## Pass criteria

1. After the vote, T's voter cap for validator-0 is 50 VIC and validator-0's candidate cap has grown by
   50 VIC. After the unvote, T's voter cap is 0 and the candidate cap is back to its genesis value.
2. T's withdrawals list W_T with a cap of 50 VIC; the owner's list W_R with the candidate cap (50,000 VIC).
   After the resign, `isCandidate(R)` is false.
3. Each `withdraw` reverts at block W − 1 and succeeds at block W.
4. Each sender's balance at block r minus its balance at block r − 1 equals the withdrawn cap minus
   `gasUsed × effectiveGasPrice` of the withdraw, plus the fees of block r when the sender receives them,
   and `getWithdrawCap(W)` is 0 afterwards.
5. Checkpoint C has the same hash on every node, empty `Penalties`, and the oracle's validator list,
   which does not contain R.
6. R creates at least one block in S + 1 … C (it stays a validator until C) and none in C + 1 … E.
7. The §6 invariants hold.

## Oracle

- Caps and withdraw blocks come from the profile (`minVoterCap`, `candidateCap`, the withdraw delays)
  and the receipts' block numbers; the contract's views are what is checked.
- Fees: with TIPGasPrice active and the VRC25 registry address set, the fees of a block go to the owner
  of its creator (`feesCreditedTo` in [src/oracle/fees.ts](../../../src/oracle/fees.ts), mirroring
  `rewardValidatorOwner` in vic-geth's `core/state_transition_viction.go`). The genesis owner owns every
  genesis validator, so its own withdraw fee comes back to it.
- The withdraw delay check runs `withdraw` at fixed blocks, where `block.number` is the simulated block's
  number, so it does not depend on the head.
- The validator list of C comes from `expectedCheckpoint`
  ([src/oracle/penalties.ts](../../../src/oracle/penalties.ts)), which reads the candidates at G.
- Creators come from `recoverCreator`.

## Related

- [CON-12](CON-12.md): the checkpoint after a resign must list the next epoch's validators.
- [CON-2](CON-2.md): a new candidate joins.
