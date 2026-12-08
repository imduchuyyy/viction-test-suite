import { type Address, type PublicClient, getAddress } from "viem";
import { checkpointOf } from "../chain/epoch.ts";
import { recoverAttestor, recoverCreator, validatorsFromExtra } from "../chain/header.ts";
import { getPosvHeader } from "../client/blocks.ts";
import type { Genesis } from "../genesis/index.ts";
import { type Signature, collectSignatures } from "./signatures.ts";

/**
 * Expected block finality, with TIP2019 and TIPSigning active. Mirrors getBlockFinalityByHeader,
 * getSignerFinalityOfHeader, findNearestSignedBlock, getGoverningValidators, getSigners, and
 * findClosestFinalizedBlock in vic-geth's eth/api_posv.go.
 */

/**
 * Block whose signers decide the signer finality of block `n`: the next multiple of `signInterval`
 * strictly after `n` (a sign block itself maps to the one after it), or `n` when that block is not
 * below the head.
 */
export function signedBlockOf(n: number, signInterval: number, head: number): number {
  const next = n + (signInterval - (n % signInterval));
  return next >= head ? n : next;
}

/** First block of the forward scan for a finalized block: `n` rounded up to a multiple of `signInterval`. */
export function scanStartOf(n: number, signInterval: number): number {
  const rem = n % signInterval;
  return rem === 0 ? n : n + (signInterval - rem);
}

/** Share of `validators` that signed, in whole percent, rounded down. */
export function finalityPercent(signers: number, validators: number): number {
  return validators === 0 ? 0 : Math.floor((100 * signers) / validators);
}

export interface Finality {
  finality: number;
  signerFinality: number;
  /** Highest-finality sign block found scanning forward, when one was found. */
  closest?: { number: number; finality: number };
}

/**
 * Combine a block's signer finality with the forward scan: 100 is final at once; otherwise the scan
 * keeps the first block with the highest finality (stopping at 100), and that finality wins when it
 * is higher. `scan` lists sign blocks from scanStartOf(n) upwards with their signer finality.
 */
export function reconcileFinality(signerFinality: number, scan: { number: number; finality: number }[]): Finality {
  if (signerFinality === 100) return { finality: 100, signerFinality };
  let closest: { number: number; finality: number } | undefined;
  for (const entry of scan) {
    if (entry.finality > (closest?.finality ?? 0)) closest = entry;
    if (entry.finality === 100) break;
  }
  const finality = closest && closest.finality > signerFinality ? closest.finality : signerFinality;
  return { finality, signerFinality, closest };
}

/**
 * Computes expected finality from blocks and receipts for a fixed head. Every block whose signers
 * it needs must be at least `consensusLimitTimeFinality` blocks below the head, so the answer does not
 * depend on how far the chain has moved; otherwise it throws.
 */
export class FinalityOracle {
  private readonly signInterval: number;
  private readonly limit: number;
  private readonly epoch: number;
  private readonly blockSigner: Address;
  private readonly signerFinalities = new Map<number, number>();
  private signatures?: { from: number; to: number; entries: Signature[] };

  constructor(
    private readonly client: PublicClient,
    genesis: Genesis,
    private readonly head: number,
  ) {
    const { config } = genesis;
    for (const fork of ["tip2019Block", "tipSigningBlock"]) {
      if (config[fork] !== 0) throw new Error(`finality oracle models TIP2019 and TIPSigning from the genesis only; ${fork} is ${config[fork]}`);
    }
    this.signInterval = config.viction.validatorSignInterval;
    this.limit = Number(config.viction.consensusLimitTimeFinality);
    this.epoch = config.posv.epoch;
    this.blockSigner = getAddress(config.viction.validatorBlockSignContract);
  }

  /** Expected posv_getBlockFinality* result for block `n`, with its parts. */
  async finality(n: number): Promise<Finality> {
    if (n === 0) return { finality: 100, signerFinality: 100 };
    const signerFinality = await this.signerFinality(n);
    if (signerFinality === 100) return { finality: 100, signerFinality };
    const scan: { number: number; finality: number }[] = [];
    for (let m = scanStartOf(n, this.signInterval); m <= this.head; m += this.signInterval) {
      const finality = await this.signerFinality(m);
      scan.push({ number: m, finality });
      if (finality === 100) break;
    }
    return reconcileFinality(signerFinality, scan);
  }

  /** Share of the governing validators among the creator, attestor, and block-sign senders of n's signed block. */
  async signerFinality(n: number): Promise<number> {
    const cached = this.signerFinalities.get(n);
    if (cached !== undefined) return cached;
    const signed = signedBlockOf(n, this.signInterval, this.head);
    if (signed + this.limit > this.head) {
      throw new Error(`block ${n}: its signed block ${signed} is within ${this.limit} blocks of head ${this.head}, so its finality depends on the head`);
    }
    const validators = validatorsFromExtra((await getPosvHeader(this.client, checkpointOf(signed, this.epoch))).extraData);
    const header = await getPosvHeader(this.client, signed);
    const signers = new Set<Address>([await recoverCreator(header)]);
    const attestor = await recoverAttestor(header);
    if (attestor) signers.add(attestor);
    for (const entry of await this.signaturesIn(signed + 1, signed + this.limit)) if (entry.signed === header.hash) signers.add(entry.signer);
    const finality = finalityPercent(validators.filter((v) => signers.has(v)).length, validators.length);
    this.signerFinalities.set(n, finality);
    return finality;
  }

  /** Successful sign transactions included in blocks from..to, scanning each block once. */
  private async signaturesIn(from: number, to: number): Promise<Signature[]> {
    if (!this.signatures) {
      this.signatures = { from, to, entries: (await collectSignatures(this.client, this.blockSigner, from, to)).entries };
    }
    const s = this.signatures;
    if (from < s.from) {
      s.entries = [...(await collectSignatures(this.client, this.blockSigner, from, s.from - 1)).entries, ...s.entries];
      s.from = from;
    }
    if (to > s.to) {
      s.entries = [...s.entries, ...(await collectSignatures(this.client, this.blockSigner, s.to + 1, to)).entries];
      s.to = to;
    }
    return s.entries.filter((e) => e.includedIn >= from && e.includedIn <= to);
  }
}
