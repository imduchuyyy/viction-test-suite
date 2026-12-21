# DAT-2 Node restart keeps state

Tier: Data · Milestone: 4 · Test: [tests/data/DAT-2.test.ts](../../../tests/data/DAT-2.test.ts) (`DAT-2 ...`)

## Purpose

Restarting any node keeps the head, snapshot, and state, with no resync and no fork.

## Setup

- Profile: `default`. Two cases in one network: a crash (SIGKILL) of validator-2 in epoch 1, then a
  clean stop (SIGTERM) of the full node.
- The crash is in epoch 1 because, from block `epoch + 1`, every block needs its paired attestor's
  signature: with a validator down the other two stall (see CON-1). In epoch 1 they keep the chain going,
  and the crashed node's re-sync crosses no checkpoint, so blocker 3 does not mask it (agreed with the
  user on 2026-12-14).
- Before each stop, the test sends a transfer from a test account and waits until it is mined.

## Steps

1. Crash case, after block 5: record validator-2's head H′; SIGKILL it; wait 5 blocks; restart it; the
   setup fails if the chain reaches the gap block (25) before it has caught up. (Block 5, not 15: with
   validator-2 down each of its turns costs an out-of-turn wait, and a crash after 15 left too little
   margin in the first run; agreed with the user on 2026-12-14.)
2. Wait until every node has passed `epoch + 10` (40). Clean case: record the full node's head H, the
   balance of the transfer's recipient, and `posv_getSnapshot` at checkpoint 30; stop the full node;
   wait 5 blocks; restart it.
3. Wait until both have caught up and every node has passed the next checkpoint (60).

## Pass criteria

1. Clean stop: on restart the full node loads a head L ≥ H (geth's `Loaded most recent local full block`
   log line; geth writes the head state on a clean shutdown); block L has the canonical hash, the
   recipient's balance at L equals the value recorded at H (no transaction touched it since), and the
   snapshot at 30 is unchanged.
2. Crash: geth persists trie state only periodically, so validator-2 may rewind on restart, possibly to
   genesis; the rewound head is reported, not bounded. Every block it serves right after restart has the
   canonical hash (the crash wrote no fork).
3. Both nodes catch up within 2 minutes and then agree with the others on every block (re-checked from
   genesis), and validator-2 creates blocks again within one epoch after restart. The recipient of the
   crash-case transfer has the same balance on validator-2 as on the archive node.
4. No node logs `BAD BLOCK`. The SPEC §6 invariants hold, with each stopped node excluded while it is down.

## Oracle

- Values recorded before the stop, and the archive node's chain.

## Related

- [CON-10](../consensus/CON-10.md): a validator restart, from the consensus side.
