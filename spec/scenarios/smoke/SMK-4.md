# SMK-4 Rewards at checkpoint

Tier: Smoke · Milestone: 1 · Test: [tests/smoke/smoke.test.ts](../../../tests/smoke/smoke.test.ts) (`SMK-4 rewards at the first rewarded checkpoint match the oracle`)

## Purpose

Show that the first reward, paid at checkpoint `2 × epoch` (60), credits the amounts the reward rules
give, and that `posv_getRewardByNumber` reports the same.

## Setup

- Network: the `default` profile. No reward is paid at the first checkpoint, so the first reward is at
  block 60 (see [§4.4 Reward timing](../../README.md#44-default-profile-short-epochs)).
- No transactions are sent by the test; the validators' own block-sign transactions drive the reward.
- Balances are read from the archive node, which serves historical state.

## Steps

1. Wait until every node has reached block `2 × epoch + 1`.
2. Compute the expected reward for checkpoint `2 × epoch` with the oracle.
3. For every stakeholder the oracle credits, read its balance at blocks `2 × epoch − 1` and `2 × epoch`.
4. Call `posv_getRewardByNumber(2 × epoch)` on the full node.

## Pass criteria

- The oracle's signers are exactly the genesis validators, and it credits at least one stakeholder.
- For every stakeholder, the balance change from block `2 × epoch − 1` to `2 × epoch` equals the
  oracle's amount.
- The owner account and the foundation address are among the credited stakeholders.
- The `signers` and `rewards` that `posv_getRewardByNumber` returns equal the oracle's exactly.

## Oracle

`expectedReward` ([src/oracle/rewards.ts](../../../src/oracle/rewards.ts)) recomputes the reward from
blocks, receipts, and validator-contract views; it mirrors `CalcRewardPerEpoch`,
`CalcRewardsForValidators`, and `CalcRewardsForStakeholders` in vic-geth's
`internal/victionapi/reward.go`. Stakeholders are read at block `2 × epoch − 1`, the parent state
vic-geth uses. Only the TIP2019 rules are modelled; a window before TIP2019 throws instead of returning
a wrong expectation.

## Related

- The supply invariant ([§6](../../README.md#6-invariants-checked-during-every-scenario)) checks the
  total minted at the same checkpoint.
- [EXE-6](../execution/EXE-6.md): reward split with voters over several epochs.
