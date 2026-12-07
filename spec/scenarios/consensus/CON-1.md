# CON-1 Out-of-turn replacement

Tier: Consensus · Milestone: 2 · Test: [tests/consensus/CON-1.test.ts](../../../tests/consensus/CON-1.test.ts) (`CON-1 a stopped validator's turns are taken out of turn after the PoSV wait`)

## Purpose

A validator that misses its turn is replaced out of turn after the PoSV wait (10s, or 20s at a checkpoint).

The scenario stays inside the first epoch, where blocks carry no attestor signature. From block
`posv.epoch + 1` on, every block needs the signature of the attestor assigned to its creator, so a
stopped validator also blocks the creators paired with it; that interaction is not part of CON-1.

## Setup

- Network: the `default` profile (3 validators, `posv.period` 2s, `posv.epoch` 30).
- The test sends no transactions. Validators still send their own block-sign transactions.
- Harness: stopping one node (`SIGTERM`, then wait for the process to exit) while the others keep
  running, and an `InvariantMonitor` that checks only the nodes still running after a node is stopped.

## Steps

1. Watch the full node for the first block B with an odd number, at or after the head when the test
   starts, and at most `posv.epoch − 5` (25). Call its creator V. If the head is already past that
   bound, fail as a setup error.
2. Stop V as soon as B is seen, and wait for its process to exit.
3. Wait until every running node has reached block `posv.epoch` (30). The timeout is the sum of the
   oracle's per-block upper bounds (pass criterion 4) for blocks B+1 … 30, plus one `posv.period`.
4. Read the headers of blocks B+1 … 30 from the full node, and their hashes from every running node.

Why an odd B: after V stops, the two running validators alternate, and every turn V misses falls on
a block with the same parity as B + 3, its first missed turn. With B odd, those are the even blocks,
so block 30 is one of them, and the 20s checkpoint wait is exercised in every run.

## Pass criteria

1. Every running node reaches block 30, and all running nodes have the same hash at every block in
   B+1 … 30.
2. V created no block after B.
3. Every block in B+1 … 30 has the creator, hops, and difficulty the oracle gives for its parent.
4. Every block's timestamp minus its parent's is at least the oracle's wait, and at most that wait
   plus 5s. An in-turn block's wait is `posv.period`.
5. Coverage: at least one block before 30 is an out-of-turn block with the 10s wait, and block 30 is
   an out-of-turn block with the 20s wait.

## Oracle

A new turn oracle in `src/oracle/`, computed from headers only:

- The validator list for block k is the one in the `extraData` of checkpoint `checkpointOf(k − 1)`,
  decoded with `validatorsFromExtra` ([src/chain/header.ts](../../../src/chain/header.ts)). Creators come
  from `recoverCreator`, not from an RPC method.
- With n validators and p the index of the parent's creator, the in-turn validator is the one at
  `(p + 1) % n`. For the validator at index i, `distance = i > p ? i − p : n + i − p` and
  `hops = distance − 1`; the in-turn validator has 0 hops.
- The wait for an out-of-turn creator is `hops × 10s`, or `hops × 20s` when
  `hops ≥ posv.epoch − (parent % posv.epoch)`. The 10s and 20s are constants in vic-geth's source,
  not in the chain config, so the oracle keeps them as named constants that cite their source.
- The expected difficulty is `n − distance + 1`, so 3 in turn and 2 at one hop with 3 validators.

It mirrors `preCommitNewWorkForPosv` in vic-geth's `miner/worker_posv.go` (the wait) and `IsMyTurn` and
`calcDifficulty` in `consensus/posv/posv_extend.go` (the turn and the difficulty).

## Related

- [SMK-2](../smoke/SMK-2.md): the in-turn rotation when every validator is up.
- [CON-4](CON-4.md) and [CON-5](CON-5.md): penalty and comeback of a validator that stays down across
  checkpoints.
- [CON-10](CON-10.md): restarting a stopped validator.
- vic-geth miner, `posv-v1.10.7` at `ef9d5e7`: the PoSV timer branch in `newWorkLoop`
  (`miner/worker.go:412-416`) retries with `noempty=true`, so an out-of-turn validator with an empty
  txpool builds nothing and the chain stalls (see `.agents/status.md`). CON-1 fails on that build and
  passes on vic-geth PR #149, which removes the empty-pool short circuit and the empty pre-seal.
