import { type Address, type Hex, type PublicClient, getAddress } from "viem";
import { isSignBlock } from "../chain/epoch.ts";
import { type PosvHeader, penaltiesFrom, recoverCreator, validatorsFromExtra } from "../chain/header.ts";
import { getPosvHeader } from "../client/blocks.ts";
import type { Genesis } from "../genesis/index.ts";
import { forkActive } from "./gas.ts";
import { collectSignatures } from "./signatures.ts";
import { expectedNextValidators } from "./validators.ts";

/**
 * Expected `Penalties` and validator list of a checkpoint. From TIPSigning on (with TIPRandomize active):
 * PenalizeValidatorsTIPSigning in internal/victionapi/penalty.go; before it: PenalizeValidatorsDefault.
 * The validator list follows the checkpoint branch of Prepare in consensus/posv/posv.go under both rules.
 */

export interface PenaltyInputs {
  /** Validators listed in the previous checkpoint (C − epoch). */
  prevValidators: Address[];
  /** Creators of blocks C − epoch + 1 … C − 1: the blocks vic-geth counts. */
  creators: Address[];
  /** viction.validatorMinBlockPerEpochCount. */
  minBlocks: number;
  /** The set elected at the gap block before C (the snapshot's signersNext). */
  candidates: Address[];
  /** Penalties of checkpoint C − (penaltyEpochCount + 1) × epoch; empty when that block is not after the genesis. */
  comebackPenalties: Address[];
  /** Validators with a successful sign transaction in the comeback window, for a sign block in that window. */
  comebackSigners: ReadonlySet<Address>;
}

/**
 * Penalties written into checkpoint C, in vic-geth's order: previous validators that created no
 * block, then creators below the minimum, then comeback validators that did not sign recently.
 * vic-geth collects the creators below the minimum by ranging over a Go map, so their order is random;
 * the oracle throws when two or more of them would make the order ambiguous.
 * The first checkpoint never has penalties; callers pass inputs only for later ones.
 */
export function expectedPenalties(inputs: PenaltyInputs): Address[] {
  const counts = new Map<Address, number>();
  for (const creator of inputs.creators) counts.set(creator, (counts.get(creator) ?? 0) + 1);
  const penalties: Address[] = inputs.prevValidators.filter((v) => !counts.has(v));
  const belowMinimum = [...counts].filter(([, count]) => count < inputs.minBlocks).map(([creator]) => creator);
  if (belowMinimum.length > 1) throw new Error(`creators ${belowMinimum.join(", ")} are below the minimum: vic-geth orders them at random`);
  penalties.push(...belowMinimum);
  const comebacks = inputs.comebackPenalties.filter((p) => inputs.candidates.includes(p) && !inputs.comebackSigners.has(p));
  return [...penalties, ...comebacks];
}

/** Inputs of the pre-TIPSigning penalty rule for checkpoint C. */
export interface DefaultPenaltyInputs {
  /** Validators listed in the previous checkpoint (C − epoch), in extraData order. */
  prevValidators: Address[];
  /** The checkpoint C. */
  checkpoint: number;
  epoch: number;
  /** viction.validatorSignInterval. */
  signInterval: number;
  /** Chain config tip2019Block (undefined when unset). */
  tip2019Block: unknown;
  /** Senders of successful sign transactions, by the number of the block they sign (blocks C − epoch … C − 1). */
  signersByNumber: ReadonlyMap<number, readonly Address[]>;
}

/**
 * Penalties written into checkpoint C before TIPSigning: every validator of checkpoint C − epoch with no
 * block-sign entry for any block C − epoch … C − 1 that counts (every block before TIP2019, from then on only
 * blocks with number % signInterval == 0), in extraData order. Blocks created do not matter. The first
 * checkpoint never has penalties. Mirrors PenalizeValidatorsDefault in internal/victionapi/penalty.go.
 */
export function expectedPenaltiesDefault(inputs: DefaultPenaltyInputs): Address[] {
  const prev = inputs.checkpoint - inputs.epoch;
  if (prev <= 0) return [];
  const signed = new Set<Address>();
  for (let n = prev; n < inputs.checkpoint; n++) {
    if (n % inputs.signInterval !== 0 && forkActive(inputs.tip2019Block, n)) continue;
    for (const signer of inputs.signersByNumber.get(n) ?? []) signed.add(signer);
  }
  return inputs.prevValidators.filter((v) => !signed.has(v));
}

/**
 * Validators written into checkpoint C's extraData: the candidates without C's penalties and without
 * the penalties of the `penaltyEpochCount` checkpoints before it, in ascending address order
 * (Snapshot.signersNext sorts them).
 */
export function expectedCheckpointValidators(candidates: Address[], penalties: Address[], earlierPenalties: Address[][]): Address[] {
  const excluded = new Set<Address>([...penalties, ...earlierPenalties.flat()]);
  return candidates.filter((c) => !excluded.has(c)).sort((a, b) => (a.toLowerCase() < b.toLowerCase() ? -1 : 1));
}

export interface ExpectedCheckpoint {
  checkpoint: number;
  penalties: Address[];
  validators: Address[];
  /** Inputs the expectation was computed from, for failure messages. */
  inputs?: PenaltyInputs;
  earlierPenalties: Address[][];
}

/**
 * Expected penalties and validators of `checkpoint`, from headers, blocks, receipts, and the
 * validator contract's state at the gap block. `client` must serve state at that gap block.
 */
export async function expectedCheckpoint(client: PublicClient, genesis: Genesis, checkpoint: number): Promise<ExpectedCheckpoint> {
  const { epoch, gap } = genesis.config.posv;
  const viction = genesis.config.viction;
  if (checkpoint % epoch !== 0 || checkpoint === 0) throw new Error(`${checkpoint} is not a checkpoint after the genesis`);
  // vic-geth picks the rule by IsTIPSigning(checkpoint) (eth/backend_viction.go PosvGetPenalties).
  const tipSigning = forkActive(genesis.config.tipSigningBlock, checkpoint);
  if (tipSigning) {
    // The TIPSigning rule is modelled only for an epoch entirely after TIPSigning, TIPRandomize, and TIP2019.
    for (const fork of ["tipSigningBlock", "tipRandomizeBlock", "tip2019Block"]) {
      const at = genesis.config[fork];
      if (typeof at !== "number" || at > checkpoint - epoch) throw new Error(`penalty oracle models the TIPSigning rule only for epochs after the fork; ${fork} is ${at}`);
    }
  }
  const penaltyEpochs = Number(viction.penaltyEpochCount);
  const comebackBlocks = Number(viction.penaltyComebackBlockCount);
  const minBlocks = Number(viction.validatorMinBlockPerEpochCount);

  const candidates = await expectedNextValidators(client, genesis, checkpoint - gap);
  const earlierPenalties: Address[][] = [];
  for (let i = 1; i <= penaltyEpochs; i++) {
    if (checkpoint > i * epoch) earlierPenalties.push(penaltiesFrom((await getPosvHeader(client, checkpoint - i * epoch)).penalties));
  }
  if (checkpoint === epoch) {
    return { checkpoint, penalties: [], validators: expectedCheckpointValidators(candidates, [], earlierPenalties), earlierPenalties };
  }

  const prevValidators = validatorsFromExtra((await getPosvHeader(client, checkpoint - epoch)).extraData);
  if (!tipSigning) {
    const signersByNumber = await signersByBlockNumber(client, getAddress(viction.validatorBlockSignContract), checkpoint - epoch, checkpoint - 1);
    const penalties = expectedPenaltiesDefault({
      prevValidators,
      checkpoint,
      epoch,
      signInterval: viction.validatorSignInterval,
      tip2019Block: genesis.config.tip2019Block,
      signersByNumber,
    });
    return { checkpoint, penalties, validators: expectedCheckpointValidators(candidates, penalties, earlierPenalties), earlierPenalties };
  }
  const creators: Address[] = [];
  for (let n = checkpoint - epoch + 1; n < checkpoint; n++) creators.push(await recoverCreator(await getPosvHeader(client, n)));

  const comebackCheckpoint = checkpoint - (penaltyEpochs + 1) * epoch;
  const comebackPenalties = comebackCheckpoint > 0 ? penaltiesFrom((await getPosvHeader(client, comebackCheckpoint)).penalties) : [];
  const comebackSigners = new Set<Address>();
  if (comebackPenalties.length > 0) {
    const from = checkpoint - comebackBlocks;
    const { hashes, entries } = await collectSignatures(client, getAddress(viction.validatorBlockSignContract), from, checkpoint - 1);
    const signBlockHashes = new Set<Hex>([...hashes].filter(([n]) => isSignBlock(n, viction.validatorSignInterval)).map(([, h]) => h));
    for (const entry of entries) if (signBlockHashes.has(entry.signed)) comebackSigners.add(entry.signer);
  }

  const inputs: PenaltyInputs = { prevValidators, creators, minBlocks, candidates, comebackPenalties, comebackSigners };
  const penalties = expectedPenalties(inputs);
  return { checkpoint, penalties, validators: expectedCheckpointValidators(candidates, penalties, earlierPenalties), inputs, earlierPenalties };
}

/**
 * Senders of successful sign transactions for each block `from`..`to`, by the signed block's number, from
 * blocks and receipts. A sign for block s is mined after s, so the scan runs from `from` to `to`: signs of
 * blocks s ≤ `to` mined after `to` are not counted, as vic-geth reads the contract state at `to`.
 */
export async function signersByBlockNumber(client: PublicClient, blockSigner: Address, from: number, to: number): Promise<Map<number, Address[]>> {
  const { hashes, signersByHash } = await collectSignatures(client, blockSigner, from, to);
  const out = new Map<number, Address[]>();
  for (const [n, hash] of hashes) out.set(n, signersByHash.get(hash) ?? []);
  return out;
}

/** Penalties and validators a checkpoint header actually carries. */
export function checkpointContent(header: PosvHeader): { penalties: Address[]; validators: Address[] } {
  return { penalties: penaltiesFrom(header.penalties), validators: validatorsFromExtra(header.extraData) };
}
