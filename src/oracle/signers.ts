import { type Address, type PublicClient, getAddress } from "viem";
import { checkpointOf } from "../chain/epoch.ts";
import { recoverAttestor, recoverCreator, validatorsFromExtra } from "../chain/header.ts";
import { getPosvHeader } from "../client/blocks.ts";
import type { Genesis } from "../genesis/index.ts";
import { collectSignatures } from "./signatures.ts";

/**
 * Expected signers of block `signed`, as posv_getBlockSigners* reports them once the chain has
 * passed `signed + consensusLimitTimeFinality`: the validators of its epoch (in checkpoint order)
 * that sent a successful sign transaction for it within that many blocks, or created or attested it.
 * Mirrors getSigners / getSignersFromBlocks in eth/api_posv.go.
 */
export async function expectedBlockSigners(client: PublicClient, genesis: Genesis, signed: number): Promise<Address[]> {
  const { posv, viction } = genesis.config;
  const limit = Number(viction.consensusLimitTimeFinality);
  const validators = validatorsFromExtra((await getPosvHeader(client, checkpointOf(signed, posv.epoch))).extraData);
  const header = await getPosvHeader(client, signed);

  const { signersByHash } = await collectSignatures(client, getAddress(viction.validatorBlockSignContract), signed + 1, signed + limit);
  const signers = new Set<Address>(signersByHash.get(header.hash) ?? []);
  signers.add(await recoverCreator(header));
  const attestor = await recoverAttestor(header);
  if (attestor) signers.add(attestor);
  return validators.filter((v) => signers.has(v));
}
