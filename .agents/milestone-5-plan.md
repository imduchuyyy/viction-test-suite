# Milestone 5 Implementation Plan

Written 2026-12-14 at the end of the Milestone 3-4 session, so a new session can implement Milestone 5.
The user approved the Milestone 5 specs. Implementing them touches many files, so before the first edit,
show the user this plan (or say which step you are starting) and get approval, as AGENTS.md requires.

## Start Here

1. Read `AGENTS.md`, `.agents/status.md` (2026-12-14 sections), and `spec/README.md`.
2. Read the six approved specs. They are the source of truth for steps and pass criteria:
   - `spec/scenarios/consensus/CON-6.md`, `CON-7.md`, `CON-11.md`;
   - `spec/scenarios/execution/EXE-4.md`, `EXE-5.md`;
   - `spec/scenarios/rpc/RPC-5.md`.
3. Check the build: `.run/bin/BUILD_INFO` must show commit `7ac322ff787cf7afb3e84712d53edefbde558fee` and
   `dirty: false`. `git -C ../vic-geth-upstream rev-parse HEAD` must print the same commit.
4. Set `VIC_GETH_PATH=/Users/neuser/Documents/personal/viction/vic-geth-upstream` for every test run.
   Genesis generation reads the chainspec from `VIC_GETH_PATH` (`src/genesis/index.ts:58`), not from
   `BUILD_INFO`. Without it, the chainspec comes from `../vic-geth` while the binaries were built from upstream.

Nothing from the Milestone 3-4 work is committed. Commit only when the user asks.

## Decisions Already Made With the User

These are recorded in the spec files. Don't ask again.

| Scenario | Decision |
|---|---|
| CON-6 | Case A runs on `default`; case B runs on a new `pre-tipsigning` profile. Both use a "poison" sign transaction signed with the validator's own test key. |
| CON-7 | A planted case, plus a case on a randomize contract whose windows are rewritten in genesis (the SPEC §4.3 exception). Uses a Go `math/rand` port and AES-256-CFB. |
| EXE-4, EXE-5 | Share `profiles/vrc25-fees.json`; `vrc25.json` (EXE-8) stays unchanged. EXE-5 checks admission and inclusion of zero-price transactions. The free-transaction paths are asserted as current behaviour and reported as bug E (`.agents/status.md`). |
| CON-11 | Mid-epoch fork schedule: tip2019 45, tipSigning 65, tipRandomize 73, tipGasPrice 95, tip2021 100, Constantinople/Petersburg/Istanbul 110, saigon 125, atlas 140, atlasRefresh 160, prometheus 170. Includes the oracle and invariant changes in step 4. |
| RPC-5 | GraphQL on the full node (already enabled with `--graphql`). |

The other open questions in the drafts were settled on their recommended option.

## How to Run and Check

**Run one network at a time.** Starting a network kills leftover geth, so never run two network tests at
once (shells, background jobs, or subagents).

Run a test once:

```sh
VIC_GETH_PATH=/Users/neuser/Documents/personal/viction/vic-geth-upstream \
  caffeinate -dims bun test tests/consensus/CON-6.test.ts 2>&1 | tee .run/con6-up7ac322f-1.out
pgrep -fl .run/bin/geth || echo "no geth left"
```

**Can-fail check** (AGENTS.md: prove each new oracle or scenario can fail). Last session did it this way, and
it never touched the main tree:

1. `rsync -a --exclude=.run --exclude=node_modules --exclude=.git` the tree into a scratch directory.
2. Symlink `.run` and `node_modules` back to the main tree's.
3. Make exactly one textual break. Assert that the old text occurs exactly once.
4. From the copy, run the test once, with output to `.run/<id>-canfail.out`.
5. Confirm it fails for the intended reason, then delete the copy.

**After each change:**

- `bun run typecheck` and `bun test tests/unit` (65 pass at the start of Milestone 5).
- After changing a shared oracle or the invariant monitor, rerun the network tests that use it.

**Per scenario, in order:**

1. Write the code, with unit tests for new math.
2. Run `bun run typecheck` and `bun test tests/unit`.
3. Run the scenario once.
4. Do the can-fail check.
5. Update its row in the SPEC §5 catalog.
6. Update `.agents/status.md`.

## Order

The scenarios that change no shared code come first. Step 4 changes shared oracles and the invariant
monitor, so it comes late and is followed by a regression rerun.

### 1. CON-6: TIPSigning penalty

Two cases, about 9 minutes.

**New files**

- `profiles/pre-tipsigning.json`: a copy of `default.json` without `tipSigningBlock`. `Profile.forks` is a
  `Record<string, number>` spread into the chain config (`src/genesis/index.ts:116`), so a missing key leaves
  `TIPSigningBlock` nil.
- `tests/consensus/CON-6.test.ts`.

**Changes**

- `src/oracle/penalties.ts`:
  - add a pure `expectedPenaltiesDefault(inputs)`: the pre-TIPSigning rule,
    `internal/victionapi/penalty.go:36-90`;
  - `expectedCheckpoint` uses it when TIPSigning is not active at the checkpoint;
  - still throw for a penalty window that crosses the fork. Today the guard at lines 75-78 rejects every
    profile without TIPSigning.
- Poison-transaction helper, in `src/oracle/specialTxs.ts` or `src/client/txs.ts`:
  - build `sign(uint256,bytes32)` data that targets a future block;
  - sign a gas-price-0 legacy transaction with the validator's `KeyedAccount` (`signTx` / `sendRaw` exist);
  - retry on a nonce collision.

  The miner pops the sender's account when a sign transaction targets a future block
  (`miner/worker.go:836-851`; it reads the number from data bytes 28..36, line 843).
- If the block signer's `getSigners(bytes32)` view isn't in `src/contracts/index.ts`, add it.

**Unit tests**

- The pre-TIPSigning penalty rule, including penalty order and the case where every validator signed.
- The poison encoding.

**What doesn't change**

- The reward oracle: vic-geth reads rewards from transactions and receipts under either fork
  (`reward.go:128-129`).

**Bug G and nonces**

- With bug G (NextNonce gap), sending the poison transaction at the pool's pending nonce fills any gap.
- The criteria check X's nonce (≤ N), not "no X transaction after P".
- Case B needs Y and the third validator to get at least one sign transaction included per epoch, as an
  explicit precondition.

**Can-fail check:** shift the old rule's signing threshold by one.

**Risk:** no profile has run a fresh chain with TIPSigning off. A vic-geth bug found there is a finding:
report it, don't work around it.

### 2. CON-7: Randomize

Planted case about 3.2 minutes (90 blocks); patched-window case about 5.2 minutes (150 blocks).

**New files**

- `src/oracle/goRand.ts`: a port of Go 1.18 `math/rand`.
  - About 60 lines, plus the 607-entry `rngCooked` table from `$GOROOT/src/math/rand/rng.go`.
  - Keep Go's BSD-3 copyright notice beside the table.
  - Use BigInt for int64 arithmetic.
  - Unit tests in `tests/unit/goRand.test.ts`, with vectors printed by a small Go program.
- `src/oracle/randomize.ts`:
  - `decryptRandomize(secrets, opening)`, using `node:crypto` `aes-256-cfb` (works in Bun 1.3.8);
  - `shuffleAttestors(seed, n)`;
  - `expectedAttestors(client, genesis, checkpoint)`.
- `profiles/randomize-planted.json` and `profiles/randomize-windows.json`.
  - Their SPEC §4.1 entries are already in place.
- `tests/consensus/CON-7.test.ts`.

**Changes**

- `src/contracts/randomize.ts`:
  - `randomizeOpeningStorage(validator, opening)`: slot 1, `mapping(address => bytes32)`;
  - `encryptRandomize(key, text, iv)`, for genesis fixtures;
  - a `getSecret` / `getOpening` ABI if missing;
  - the window patch, which rewrites the deployed runtime code's `PUSH2 0x0384` / `0x0320` / `0x0352`
    (`61 03 84`, `61 03 20`, `61 03 52`) with the profile's epoch, commit and reveal values.
    - Throw unless they occur exactly 2, 1 and 2 times. These counts match
      `victionchain/contracts/randomize/contract/TomoRandomize.sol`.
    - Unit test: only those 10 bytes change.
- `src/profile.ts` and `src/genesis/index.ts`:
  - give `randomizeSecrets` an optional opening, or add a plaintext form (`{ key, iv, plaintext }`) that
    the generator encrypts;
  - add a flag that turns the window patch on.
- `src/chain/epoch.ts`: `isRandomizeCommitPhase` / `isRandomizeRevealPhase`, mirroring
  `params/config_viction.go:132-139`, with unit tests.

**Unit tests for `randomize.ts`**

- A wrong key, and a plaintext that isn't an integer.
- Several secrets, and an empty list.
- An opening of zero.
- `+` / `-` prefixes (`ParseInt` accepts them).
- The CON-13 1-byte secret.

**Background**

- On the shipped contract, every randomize transaction reverts at epoch 30.
  - `setSecret` succeeds only at `block % 900` in 800..849, and `setOpening` only at ≥ 850.
  - So the attestor seed is always 0, which gives `[1,2,0]` for 3 validators. The patched windows exist so
    that commit and reveal can succeed every epoch.
- Bug G can push a `setSecret` past its 6-block window (18..23). The secret then reverts, and that
  validator's number becomes 0. A failure caused only by that should be reported as bug G.

**Can-fail check:** shuffle with seed + 1.

### 3. EXE-4 and EXE-5: VRC25 fees and zero-price transactions

About 8 minutes together.

**New files**

- `profiles/vrc25-fees.json`, with working tokens, for example:

  ```json
  "fungibleTokens": [
    { "address": "0x…0c26", "issuerAccount": 0, "minFee": "1",
      "balances": { "test:0": "1000", "test:1": "100", "key:exe-4 holder": "100", "key:exe-5 sponsored": "100", "key:exe-5 short": "1.999999999999999999" } },
    { "address": "0x…0c27", "issuerAccount": 0, "minFee": "1", "balances": { "test:1": "100", "key:exe-5 unregistered": "100" } },
    { "address": "0x…0c28", "issuerAccount": 0, "minFee": "1", "balances": { "key:exe-4 low-capacity holder": "100" }, "genesisCapacityGas": 100000 }
  ]
  ```

  - `key:<label>` is the key `keccak256(stringToHex(label))`, as EXE-2 derives its unfunded account.
  - Those accounts get token balances but no VIC.
- `tests/execution/EXE-4.test.ts` and `tests/execution/EXE-5.test.ts`.

**Changes**

- `src/profile.ts`: give `Vrc25Profile` an optional `fungibleTokens`.
- `src/genesis/index.ts`, in `vrc25Alloc`:
  - deploy each token with `evmDeploy` from `contracts/token/contract/build/FungibleToken.bin`;
  - the constructor `(string,string,uint8)` sets only name, symbol and decimals (slots 5-7), and sets no
    issuer and mints nothing, so overlay the rest in storage: issuer (slot 2), `minFee` (slot 1),
    balances (slot 0 mapping), and `totalSupply` (slot 4) = the sum of the balances;
  - for a token with `genesisCapacityGas`:
    - set `tokensState[token]` = gas × `vrc25GasPrice`;
    - push the token onto `tokens` (length in slot 1, entries at `keccak256(1) + i`);
    - add the same amount to the registry's genesis VIC balance.
- `src/contracts/vrc25.ts`: `fungibleTokenStorage(...)`, `arraySlot`, and the allowance slot (`allowed`, slot 3:
  `keccak256(spender . keccak256(owner . 3))`).
- `src/contracts/index.ts`:
  - `loadFungibleTokenArtifact()`;
  - an ABI with `transfer` / `approve` / `transferFrom` and the `Transfer` / `Fee` / `Approval` events;
  - add `charge` to `zeroGasAbi`.
- `src/oracle/vrc25.ts`:
  - `readCapacity`, `readRegistryBalance`, `readTokensArray`, `readAllowance`;
  - `isSponsored(capacityBefore, gasLimit, P)`, strict `>`;
  - `blockFees(client, genesis, n)`, a sequential model:
    - per transaction: payer, price and fee;
    - per token: the change in capacity;
    - the registry debit, and the total to the fee recipient;
  - `expectedTransferEffects(minFee, v)` and `zeroPriceExempt(...)`.
- `src/oracle/fees.ts`:
  - `feeRecipientOf` must stop throwing when the registry has code (line 21); the recipient rule itself
    doesn't change;
  - `feesCreditedTo` uses `receipt.effectiveGasPrice`, which is wrong for sponsored transactions. Hand off
    to `blockFees` when the registry has code.

**Unit tests**

- The `isSponsored` boundary.
- `blockFees` on a made-up block: two sponsored transactions draining capacity, then an apply.
- `zeroPriceExempt` cases matching vic-geth's `TestValidateSponsoredTxTransferValue` /
  `TestTxPoolPosvRemoteZeroGasTx`.

**Harness:** nothing new. `sendLegacy` / `sendRaw` (explicit gas price 0 and gas limit, any node),
`poolContent` / `inPool`, `rewardWindow`, `blocksToNextCheckpoint` and `recoverCreator` exist.

**Background**

- The txpool exempts a zero-price call when capacity > 0 (`core/tx_pool_posv.go:56-63`).
- Execution sponsors it only when capacity > gasLimit × `VRC25GasPrice`
  (`core/state_transition_viction.go:51-53`). Otherwise the call runs at price 0 and is free: bug E.

**Can-fail checks**

- EXE-4: P + 1 in the oracle (criteria 3, 5, 6 and 8 fail), and `isSponsored` as `≥` (criterion 8 fails).
- EXE-5: give the short-balance holder `minFee` + v (case d gets mined, so criterion 3 fails).

**After this step:** rerun EXE-8, because `fees.ts` changed.

### 4. CON-11: Fork transitions

About 7 minutes (about 180 blocks).

**New files**

- `profiles/forks.json`:

  ```json
  {
    "validators": 3,
    "chainId": 8989,
    "gasLimit": 84000000,
    "posv": { "period": 2, "epoch": 30, "gap": 5 },
    "forks": {
      "homesteadBlock": 0, "eip150Block": 0, "eip155Block": 0, "eip158Block": 0, "byzantiumBlock": 0,
      "tip2019Block": 45, "tipSigningBlock": 65, "tipRandomizeBlock": 73, "tipGasPriceBlock": 95,
      "tip2021Block": 100,
      "constantinopleBlock": 110, "petersburgBlock": 110, "istanbulBlock": 110,
      "saigonBlock": 125, "atlasBlock": 140, "atlasRefreshBlock": 160,
      "prometheusBlock": 170
    },
    "victionBase": "victest",
    "viction": { "randomizerCommitNthBlock": 18, "randomizerRevealNthBlock": 24, "randomizerFinaleNthBlock": 30,
                 "validatorSignInterval": 5, "penaltyEpochCount": 2, "penaltyComebackBlockCount": 10,
                 "validatorMinBlockPerEpochCount": 1 },
    "validatorContract": { "candidateCap": "50000", "minCandidateCap": "50000", "minVoterCap": "25",
                           "maxValidatorNumber": 150, "candidateWithdrawDelay": 10, "voterWithdrawDelay": 10 },
    "fundedBalance": "1000000"
  }
  ```

  Check the field names against `profiles/default.json` before use.
- `tests/consensus/CON-11.test.ts`, with a traffic loop that sends one `sendLegacy` per new head. It waits on
  the head with `waitFor`, never a fixed sleep.

**Changes to shared code** (used by every network test through the supply invariant)

- `src/oracle/rewards.ts`:
  - remove the TIP2019 throw (lines 67-70);
  - count block `n` when `n % signInterval === 0 || !forkActive(tip2019Block, n)` (`reward.go:155`);
  - de-duplicate voters only when TIP2019 is active at the checkpoint (`reward.go:241-244`).

  Without this, the monitor on `forks` reports "10 consecutive failed checks".
- `src/oracle/pairs.ts`: `pairOffset` / `expectedPairs` take the chain config (or a `randomizeActive` flag).
  - Return offset 0 before TIPRandomize (`internal/victionapi/validator.go:125-127`).
  - The default keeps today's behaviour.
- `src/oracle/fees.ts:22`: change `tipGasPrice <= n` to `tipGasPrice < n`.
  - vic-geth's `IsTIPGasPrice` uses `isForkedExclusive` (`params/config.go:593-596, 873-879`).
  - Note that `state_processor_viction.go:514` uses `>`, which is consistent with this.
  - The change does nothing while the fork is at 0.
- `src/invariants/index.ts` (supply): between Atlas and AtlasRefresh, with a registry configured, subtract
  Σ `(tx.gas − receipt.gasUsed) × gasPrice` over the block's unsponsored transactions
  (`state_transition_viction.go:104-108`, `state_transition.go:363-376`).
  - Fetch transactions and receipts only for those blocks.
  - Add a unit test in `tests/unit/invariants.test.ts`.

**Unit tests**

- A reward window before and after TIP2019.
- The pair offset before and after TIPRandomize.
- TIPGasPrice at blocks G and G + 1.

**Optional**

- Typed wrappers for `posvdebug_getValidators` and `posvdebug_getValidatorPairsByNumber` in
  `src/client/posv.ts`.

**Oracles CON-11 doesn't use, which still assume forks at 0**

- `penalties.ts:75-78`: CON-11 checks "no penalties" plus `expectedNextValidators`.
- `finality.ts:77-79`: CON-11 asserts no finality.
- `src/chain/header.ts:44-47` expects 15 or 18 RLP items, so keep London unset.

**Spec edits**

- §4.4's mid-epoch wording is already done.
- §6: the supply invariant counts gas burned in the Atlas window.
- §11: the Prometheus question is partly answered.

**Can-fail check:** the pre-TIP2019 reward counts sign blocks only.

**After this step:** rerun smoke, EXE-6, EXE-8 and RPC-1 (they use rewards, fees, pairs and the
invariant), one at a time.

### 5. RPC-5: GraphQL agrees with JSON-RPC

About 2 minutes.

**What already works**

- `--graphql` is already on for the full node (`src/network/network.ts`), so `gethArgs` needs no change.
- Requests to `127.0.0.1` pass vhost checks, because IP hosts are always allowed (`node/rpcstack.go:415-419`).

**New files**

- `src/client/graphql.ts`, about 25 lines: `graphql<T>(node, query, variables?)`.
- `tests/rpc/RPC-5.test.ts`:
  - a small normaliser, so GraphQL `Long` values and hex strings compare as integers;
  - `signTx` for the `sendRawTransaction` mutation;
  - the `LOG_RUNTIME` / `REVERT_RUNTIME` fixtures in `src/contracts/fixtures.ts`.

**Can-fail check:** compare against block n + 1.

## After All Five

1. Have a fresh subagent review the full uncommitted diff against the specs and AGENTS.md (read-only, no
   network runs while one is running). Fix confirmed findings and rerun the affected tests.
2. Run the final round on one fixed build: every tier 5 in a row, no retries, one network at a time.
   That is about 3.5-4 hours.
   - A tier with a test blocked by a known vic-geth bug can't pass. Report it with the bug's name instead.
3. Update the SPEC §5 catalog and `.agents/status.md`.
4. Report to the user: what changed, the commands run and their results, and what is still open.

## Known Issues That Can Affect Runs

- **Blocker 2:** the chain sometimes never starts. Report it; don't retry silently.
- **Blocker 3:** a node catching up across a checkpoint waits about 20 minutes. Milestone 5 scenarios have no
  restarts, so they should avoid it.
- **Blocker 5:** a penalized validator's sign transactions are never mined. It doesn't matter for CON-6 as
  designed.
- **Bug G:** NextNonce skips a nonce, so a validator's special transactions can be delayed by a sign
  interval or more.
- **Startup peer links:** `waitReady` repairs missing links by having the earlier node dial after 2 s
  (`linkRepairDialer`). If startup times out at 120 s, check the node logs for "Dial error".
