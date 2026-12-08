# CON-2 New candidate joins the validator set

Tier: Consensus · Milestone: 2 · Test: [tests/consensus/CON-2.test.ts](../../../tests/consensus/CON-2.test.ts) (`CON-2 a new candidate voted above the lowest validator replaces it at the checkpoint after the gap block`)

## Purpose

A new candidate is proposed and voted above the cap of the lowest validator. With the validator set
full, the snapshot taken at the gap block ranks it in and the lowest validator out, and the next
checkpoint makes the change: the new validator creates and attests blocks, and the one ranked out
stops creating them.

## Setup

- Network: the `join` profile: the `default` profile with `viction.validatorMaxCount` 3 and one
  standby validator node (`standby-0`). The standby node runs with `--mine` and a funded etherbase D
  that is not a genesis candidate, so it creates no block until D is listed.
- Test accounts T0 and T1. The genesis candidates have 50,000 VIC each.

## Steps

1. T0 votes 200 VIC for validator-0 and 100 VIC for validator-1.
2. T0 proposes D with 50,050 VIC; then T1 votes 100 VIC for D (block L). The caps are now validator-0
   50,200, D 50,150, validator-1 50,100, validator-2 50,000. They differ at every step, so the cut at
   3 never falls between equal caps.
3. Let G be the first gap block at or after L, and C = G + gap.
4. Wait for G, and read the oracle's set for the next epoch.
5. Wait until every node has reached C + 6 × 3 (block E), two rotations of the creator-attestor pairing.
6. Read C's hash from every node and its header from the full node, and the creator and attestor of
   every block in C + 1 … E.

## Pass criteria

1. The oracle's set at G is validator-0, D, and validator-1; validator-2 is not in it.
2. Every node has the same hash at C; C's `Penalties` is empty and its validator list equals the
   oracle's.
3. D creates at least one block in C + 1 … E that the turn oracle reports as in turn, and attests at least
   one block in C + 1 … E.
4. Every block in C + 1 … E carries the attestor the pairing oracle assigns to its creator.
5. validator-2 creates no block in C + 1 … E.
6. The §6 invariants hold.

## Oracle

- The next epoch's set comes from `expectedNextValidators`
  ([src/oracle/validators.ts](../../../src/oracle/validators.ts)): the candidates at G ranked by
  capacity, cut at `validatorMaxCount`. The checkpoint's list and penalties come from `expectedCheckpoint`
  ([src/oracle/penalties.ts](../../../src/oracle/penalties.ts)).
- Creators and attestors come from `recoverCreator` and `recoverAttestor`; turns from `turnOf`
  ([src/oracle/turn.ts](../../../src/oracle/turn.ts)); pairs from `expectedPairs`
  ([src/oracle/pairs.ts](../../../src/oracle/pairs.ts)), with C's validators and `NewAttestors`.

## Related

- [CON-3](CON-3.md): a validator leaves by resigning.
- [CON-12](CON-12.md): the checkpoint after a validator-set change must list the next epoch's set.
