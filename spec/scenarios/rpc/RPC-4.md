# RPC-4 Tracing

Tier: RPC · Milestone: 3 · Test: [tests/rpc/RPC-4.test.ts](../../../tests/rpc/RPC-4.test.ts) (`RPC-4 ...`)

## Purpose

`debug_trace*` replays blocks exactly as import applied them: native sign transactions, randomize
transactions, and normal transactions, so each trace agrees with its receipt.

## Setup

- Network: the `default` profile. Traces on the archive node (`--gcmode archive`).
- The test sends, before block 25: a transfer, a creation of the `LOG_RUNTIME` fixture, a call to it,
  a reverting call, and a call that runs out of gas.
- Blocks traced: 1 … 35.

## Steps

1. Wait until every node has passed block 35.
2. `debug_traceBlockByNumber` for each block 1 … 35, with the default struct logger and with
   `callTracer`.
3. `debug_traceTransaction` for each test transaction and for one `sign` and one randomize
   transaction, with the default logger and `prestateTracer`.
4. `debug_traceCall` of the fixture's call at block 30.

## Pass criteria

1. Every block trace returns one result per transaction, with no `error`.
2. For every transaction in 1 … 35, the struct logger's `gas` equals the receipt's `gasUsed` and
   `failed` equals `status == 0`. The `callTracer` top-level `gasUsed` is the EVM's execution gas
   (geth 1.10 `CaptureEnd`: no intrinsic gas, before refunds), so it plus the intrinsic gas
   (`src/oracle/gas.ts`) equals the receipt's `gasUsed` for the test's own transactions (no refunds) and
   is at least the receipt's for the others; native `sign` transactions are not checked with `callTracer`. For native `sign` transactions
   that means gas 0, no failure, and no EVM steps.
3. `debug_traceTransaction` gives the same result as the block trace for the same transaction.
4. `prestateTracer`: the sender's pre-state balance and nonce equal the archive node's
   `eth_getBalance` / `eth_getTransactionCount` at the previous block, adjusted by the earlier
   transactions in the same block that the oracle knows touch the sender (none for test accounts).
5. `debug_traceCall` returns the same output as `eth_call` at block 30 and the same gas as
   `eth_estimateGas` minus any estimation margin (equal for the fixture, which has no refund).
6. The SPEC §6 invariants hold up to block 35.

## Oracle

- Receipts and state from the archive node's import; classification as in EXE-1.

## Related

- vic-geth PR #193 (`da7ef42`, `imduchuyyy:v1.10.7-fix-trace-matches-import`, not merged into
  `posv-v1.10.7`): tracing ran 0x89 sign transactions through the EVM instead of natively and skipped the
  pre-block work import does. Criterion 2 is expected to fail on `7ac322f` for `sign` transactions and to
  pass on PR #193.
