# CON-11 Fork transitions

Tier: Consensus · Milestone: 5 · Test: [tests/consensus/CON-11.test.ts](../../../tests/consensus/CON-11.test.ts)

## Purpose

`profiles/forks.json` activates vic-geth's Viction forks one at a time, each at its own block, instead of all at
0. At each fork block the chain keeps producing, every node agrees, the old rule holds up to the block before
the fork, and the new rule holds from the fork block on. TIPGasPrice is the exception: its rule starts one
block after its fork block (`IsTIPGasPrice` is exclusive). The fork-order check makes Constantinople,
Petersburg, and Istanbul move with the Viction forks, so their boundary is checked here too.

Forks and what a black-box test can observe at each one:

| Fork (`forks.json` key) | Block (position in epoch) | What changes | Criterion |
|---|---|---|---|
| `tip2019Block` | 45 (15) | Validators send block-sign transactions only for blocks with `number % validatorSignInterval == 0`, not for every block. Rewards and the Default penalty rule count only those blocks from here on. | 2 |
| `tipSigningBlock` | 65 (5) | At the fork block the block signer contract is deleted. Sign transactions are applied natively: gas 0, one log with no topics. Before the fork they run in the EVM and emit a `Sign` event. Checkpoint penalties move from the Default rule (contract storage) to the TIPSigning rule (blocks created and comebacks). | 3 |
| `tipRandomizeBlock` | 73 (13) | Validators start sending randomize transactions. The creator-to-attestor pairing gets its rotation offset `((n % epoch) / N) % N`; before the fork the offset is 0. | 4 |
| `tipGasPriceBlock` | 95 (5), rule from 96 | Fees go to the owner of the block's creator instead of the creator. | 5 |
| `tip2021Block` | 100 (10) | Enables the EVM's zero-value touch of the callee. Nothing changes on this network apart from liveness and agreement. | 1 |
| `constantinopleBlock`, `petersburgBlock`, `istanbulBlock` | 110 (20) | New opcodes (SHL, CHAINID, ...). Calldata gas does **not** change, because on Viction EIP-2028 waits for Prometheus. | 6 |
| `saigonBlock` | 125 (5) | `saigonFundAmount` is minted to `saigonFundAddress` at exactly this block. Checkpoints at or after it add `saigonRewardPerEpoch` to the epoch reward. | 7 |
| `atlasBlock` | 140 (20) | `posvdebug_getValidators` `sortType` changes from `legacy` to `stable`. A normal transaction's unused gas is no longer refunded: the sender pays `gasLimit × gasPrice` and the unused part is burned. | 8 |
| `atlasRefreshBlock` | 160 (10) | Refunds of unused gas come back. | 8 |
| `prometheusBlock` | 170 (20) | EIP-2028 calldata price: 16 instead of 68 gas per non-zero byte. The state journal switches to geth's revert behaviour (not observable here). | 9 |

## Setup

- Network: the new `forks` profile, which is `default` with the fork blocks in the table above.
  - Homestead, EIP-150, EIP-155, EIP-158, and Byzantium stay at 0.
  - `tipNativeTradingBlock`, `tipNativeLendingBlock`, `muirGlacierBlock`, `berlinBlock`, and `londonBlock` are
    left out (unset).
  - Parameters keep their default values: `posv.epoch` (30), `posv.gap` (5), `validatorSignInterval` (5),
    `randomizerCommitNthBlock` / `RevealNthBlock` / `FinaleNthBlock` (18 / 24 / 30), 3 validators.
- Why the forks sit where they do:
  - Each fork is placed mid-epoch, off every checkpoint (`n % 30 == 0`) and every gap block (`n % 30 == 25`),
    so checkpoint and election logic never coincides with a switch.
  - `tip2019Block` (45) puts the reward window of checkpoint 60 (blocks 1–30) entirely before TIP2019, and
    the window of checkpoint 90 (blocks 31–60) across it.
  - `tipSigningBlock` (65) comes after checkpoint 60, so checkpoint 60 is the first checkpoint with a previous
    checkpoint and is judged by the Default penalty rule (`penalty.go:53-56`).
  - `tipRandomizeBlock` (73) has offset 1 at the fork block itself, and is followed by checkpoint 90 and a
    full randomize commit phase (blocks 78–83).
  - The fork order (`CheckConfigForkOrder`, enforced by `geth init`) requires
    `tip2019 ≤ tipSigning ≤ tipRandomize ≤ tipGasPrice ≤ tip2021 ≤ constantinople ≤ petersburg ≤ istanbul ≤ saigon ≤ atlas ≤ atlasRefresh ≤ prometheus ≤ berlin ≤ london`.
    So Constantinople, Petersburg, and Istanbul cannot stay at 0 once the TIPs move.
- Before Istanbul (blocks 0–109) the EVM runs Byzantium rules. The fixtures' Istanbul gas constants
  (`src/contracts/fixtures.ts`) do not apply there. CON-11 sends only plain transfers.
- Traffic: from the first block after `startNetwork` returns (at the latest block 20) until block 175, test
  account `A` sends one transaction to the full node every `period / 2` seconds (1 s), on a timer rather than
  per new head. A validator builds block n + 1 as soon as it imports block n and adds no transaction after
  that, while the full node can see block n up to about 0.6 s later; a transaction sent per full-node head then
  misses n + 1, and a boundary block can be left empty (seen in `run-2026-12-14T09-49-46-375Z`, block 160). On
  a timer, every block's build window holds at least one send (agreed with the user on 2026-12-14). Each
  transaction is:
  - a legacy transfer of 1 wei to a fixed EOA `R`;
  - data `0xdeadbeef` (4 non-zero bytes);
  - gas limit 30,000 and gas price 1 gwei.

  Its gas use (21,272, or 21,064 after Prometheus) is always below the gas limit, so the Atlas no-refund window
  is visible on every transaction.
- Oracle changes this scenario needs: see section 2.
- Run length: about 185 blocks, about 7 minutes.

## Steps

1. Start the network and the `InvariantMonitor`. Start the traffic.
2. Wait until every node has passed block `6 × epoch + validatorSignInterval` (185). Stop the traffic after
   block 175.
3. From the archive node, at fixed block numbers:
   - every block 0–185 with transactions, receipts, and `debug_getBlockRlp` headers;
   - the balances of `A`, every validator, the owner, and `saigonFundAddress` at the blocks the criteria name;
   - `eth_getCode`, `eth_getStorageAt`, `eth_getBalance`, and `eth_getTransactionCount` of `validatorBlockSignContract` at 64 and 65;
   - `eth_call` probes at 109 and 110;
   - `posvdebug_getValidators` at 139 and 140;
   - `posvdebug_getValidatorPairsByNumber` at 72 and 73;
   - `posv_getRewardByNumber` at every checkpoint from 60 to 180.
4. Read every node's log.

## Pass criteria

1. **Whole run**
   - Every node passes block 185.
   - The SPEC §6 invariants hold throughout. The supply invariant also counts the gas burned in the Atlas
     window (criterion 8).
   - Every checkpoint 30–180 lists exactly the validators `expectedNextValidators` gives at its gap block
     (order ignored), with no penalties.
   - Every checkpoint's `NewAttestors` is a permutation of 0…N−1.
   - `posv_getRewardByNumber(C)` equals `expectedReward(C)` for C = 60, 90, …, 180.
   - No node logs `BAD BLOCK`, `invalid attestor`, `penalties mismatch`, `validators mismatch`, or
     `new attestors mismatch`.
2. **TIP2019** (`tip2019Block`, 45)
   - Every block 1–44 is signed by at least one successful sign transaction.
   - No sign transaction anywhere in the run signs a block `b ≥ 45` with `b % validatorSignInterval ≠ 0`.
   - For checkpoint 60, the oracle counts more than `epoch / validatorSignInterval` (6) signatures for at
     least one validator. This shows the pre-TIP2019 every-block rule was applied. The node's reward equals
     the oracle's (criterion 1).
3. **TIPSigning** (`tipSigningBlock`, 65)
   - **Contract deletion.** At block 64, `eth_getCode(validatorBlockSignContract)` is the genesis runtime code
     and storage slot 2 (`epochNumber`) is `posv.epoch`. At block 65 the code is `0x`, slot 2 is 0, and the
     balance and nonce are 0.
   - **Before the fork.** Every successful sign transaction mined in a block below 65:
     - has `gasUsed > 0`;
     - has exactly one log from the block signer, with `topics[0] = keccak256("Sign(address,uint256,bytes32)")`
       and data `abi.encode(sender, number, hash)` taken from its calldata.
   - **From the fork on.** Every sign transaction mined in block 65 or later:
     - has status 1 and `gasUsed` 0;
     - has exactly one log from the block signer, with no topics and data `0x`.
   - **Coverage.** There is at least one sign transaction on each side.
   - **Contract state before deletion.** For every block `b` from 31 to 60 that rule 2 lets be signed, the
     contract view `getSigners(hash(b))`, called with `eth_call` at block 64, returns the senders of the
     successful sign transactions for `b` mined up to block 64, in inclusion order.
   - **Penalties.** Checkpoint 60 (Default rule) and checkpoint 90 (TIPSigning rule) carry no penalties.
4. **TIPRandomize** (`tipRandomizeBlock`, 73)
   - **No randomize before the fork.** No transaction to `randomizerContract` is mined in a block below 73.
   - **Randomize from the fork on.** In each of epochs 3 to 6 (blocks 61–180), every validator sends at least
     one `setSecret` (selector `0x34d38600`) and one `setOpening` (selector `0xe11f5ba2`). Each is mined with
     gas price 0 and status 0. The status is 0 because the contract accepts `setSecret` only when
     `block.number % 900` is 800–849 and `setOpening` only from 850, which this run never reaches.
   - **Attestors.** For every block from 31 to 72, the attestor recovered from the header is the attestor the
     fork-aware pair oracle gives with offset 0. For every block from 73 to 185, it is the attestor with offset
     `((n % epoch) / N) % N`. Among blocks 61–90 there is at least one on each side where the two rules name
     different attestors; blocks 63–65, 72, 73, and 74 qualify.
   - **Debug pairs.** `posvdebug_getValidatorPairsByNumber(72).offset` is 0 and `…(73).offset` is 1, as the
     oracle expects.
   - **Unchanged attestors.** `NewAttestors` is identical at every checkpoint 30–180. Every secret transaction
     reverts, so no secret reaches state and the attestor seed does not change.
5. **TIPGasPrice** (`tipGasPriceBlock`, 95; rule from 96)
   - Checked for every non-checkpoint block `n` in 85–105 that holds traffic transactions.
   - If `n ≤ 95`: the balance of `n`'s creator rises by the block's fees (Σ `gasUsed × gasPrice`) and the
     owner's balance is unchanged.
   - If `n ≥ 96`: the creator's balance is unchanged and the owner's rises by the fees.
   - The other validators' balances are unchanged in both cases.
   - Precondition, reported as a setup failure: blocks 95 and 96 each hold a traffic transaction.
6. **Constantinople, Petersburg, Istanbul** (110). On the archive node, using `eth_call` with no `to`:
   - Init code `0x600160011b60005260206000f3` (`1 SHL 1`) fails with an invalid-opcode error at block 109.
     At block 110 it returns the 32-byte word 2.
   - Init code `0x4660005260206000f3` (`CHAINID`) fails at 109. At 110 it returns `chainId` (8989).
   - Every traffic transaction in blocks 100–120 uses `intrinsicGas(data, eip2028 = false)` (21,272).
     Istanbul does not bring EIP-2028 on Viction.
7. **Saigon** (`saigonBlock`, 125)
   - The balance of `saigonFundAddress` rises by exactly `saigonFundAmount` (80,000,000 VIC) from 124 to 125.
     It is unchanged from 123 to 124 and from 125 to 126.
   - The oracle's total reward is `rewardPerEpoch` (250 VIC) at checkpoint 120 and
     `rewardPerEpoch + saigonRewardPerEpoch` (500 VIC) at checkpoints 150 and 180. The node's rewards match
     (criterion 1).
8. **Atlas and AtlasRefresh** (`atlasBlock` 140, `atlasRefreshBlock` 160)
   - **Sort type.** `posvdebug_getValidators(139).sortType` is `legacy` and `…(140).sortType` is `stable`.
     Their `sortedCandidates` and `validators` lists are identical. With 3 equal caps, both sorts give the same
     order.
   - **Refunds.**
     - For every traffic transaction in blocks 140–159, `A`'s balance drops by `value + gasLimit × gasPrice`.
     - In blocks 130–139 and 160–170, it drops by `value + gasUsed × gasPrice`.
     - In both windows, the fee recipient gains `gasUsed × gasPrice`.
   - **Supply.** At every block 140–159, total supply changes by the checkpoint reward (block 150) minus
     Σ `(gasLimit − gasUsed) × gasPrice` of that block's transactions with a non-zero gas price.
   - Precondition, reported as a setup failure: blocks 139, 140, 159, and 160 each hold a traffic transaction.
9. **Prometheus** (`prometheusBlock`, 170)
   - Traffic transactions use 21,272 gas below block 170 and 21,064 from block 170 on, as `intrinsicGas` gives.
   - `eth_estimateGas` of the traffic call at 169 and 170 on the archive node returns the same two values.

## Oracle

- Validators: `expectedNextValidators` (`src/oracle/validators.ts`).
- Rewards: `expectedReward` / `totalRewardAt` (`src/oracle/rewards.ts`). Extended with the pre-TIP2019 rule:
  every block counts while TIP2019 is inactive at that block, and voters are deduplicated only when
  `tip2019Block ≤ checkpoint`.
- Pairs: `expectedPairs` (`src/oracle/pairs.ts`). Extended so the offset is 0 before `tipRandomizeBlock`.
- Fee recipient: `feeRecipientOf` (`src/oracle/fees.ts`). Fixed to use an exclusive TIPGasPrice
  (`tipGasPriceBlock < n`).
- Intrinsic gas: `intrinsicGas` / `eip2028Active` (`src/oracle/gas.ts`). Already fork-aware.
- Signatures: `collectSignatures` (`src/oracle/signatures.ts`). Already works on both sides of TIPSigning.
- Saigon fund: `saigonFundAt` (`src/invariants/index.ts`).
- The supply invariant gains the Atlas-window burn.
- Values that come from code reading, not an oracle: the opcode probes, the deleted contract's empty code, and
  the `sortType` labels.

## Related

- [CON-6](CON-6.md) TIPSigning penalties.
- [CON-7](CON-7.md) and [CON-13](CON-13.md) on randomize.
- [EXE-4](../execution/EXE-4.md) VRC25 fees before and after Atlas (not covered here: the `forks` profile
  deploys no registry code).
- [RPC-1](../rpc/RPC-1.md), which expects `sortType` `stable` with Atlas at 0.
- vic-geth #143: block signer deletion at TIPSigning, the geth way.
- vic-geth #152: self-attested blocks. Before TIPRandomize there are none, because the offset is 0 and the
  seed-0 permutation has no fixed point. From the fork on, blocks with offset N−1 are self-attested; the first
  are 75–77.
- `.agents/status.md` blocker 1.
