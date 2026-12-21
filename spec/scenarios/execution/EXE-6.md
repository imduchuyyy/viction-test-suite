# EXE-6 Reward split with voters

Tier: Execution · Milestone: 3 · Test: [tests/execution/EXE-6.test.ts](../../../tests/execution/EXE-6.test.ts) (`EXE-6 ...`)

## Purpose

Reward split over several epochs with voters: the voter share matches the oracle.

## Setup

- Network: the `default` profile. Each genesis candidate starts with its owner's 50,000 VIC cap.
- Voters: test account 0 votes 1,000 VIC for validator-0 and 500 VIC for validator-1; test account 1
  votes 3,000 VIC for validator-0. All votes are mined before block 25.
- Between checkpoints 60 and 90, test account 1 unvotes 1,000 VIC from validator-0 (mined in 61 … 85).
- Checkpoints checked: 60, 90, 120. The reward at N is computed from stakes at block N − 1.

## Steps

1. Send the votes; wait for their receipts.
2. Wait until every node has passed block 61; send the unvote; wait for its receipt.
3. Wait until every node has passed block 121.
4. For each checkpoint N in 60, 90, 120: compute the oracle's reward; read each credited
   stakeholder's balance at N − 1 and N (archive node); call `posv_getRewardByNumber(N)` and
   `posv_getRewardByHash(hash(N))` on the full node.

## Pass criteria

1. Voter caps: at blocks 59, 89, 119 the validator contract's `getVoterCap(v, voter)` equals the cap
   the test computes from its own votes and unvotes (and the owner's genesis cap), not a value read
   back from the contract.
2. For each N, each stakeholder's balance change from N − 1 to N equals the oracle's amount (voters
   send no transaction in block N).
3. For each N and validator, the voters' credits sum to the voter percent of the validator's reward,
   minus at most one wei per voter of rounding, and each voter's credit is proportional to its cap
   (`voterTotal × cap / totalCap`, integer division).
4. Test account 1's credit from validator-0 at checkpoint 90 or 120 (whichever first uses the stake
   after the unvote) is computed from its reduced cap; the checkpoint before uses the full cap.
5. `posv_getReward*` at each N returns exactly the oracle's `signers` and `rewards`.
6. The SPEC §6 invariants hold up to block 121.

## Oracle

- `expectedReward` (`src/oracle/rewards.ts`) for the amounts; voter caps from the test's own vote log.
- Can-fail check: change `rewardVoterPercent` by one in the oracle and see criteria 2, 3 and 5 fail.

## Related

- [SMK-4](../smoke/SMK-4.md): the first reward, with no voters.
- [CON-3](../consensus/CON-3.md): unvote, resign, and withdraw.
