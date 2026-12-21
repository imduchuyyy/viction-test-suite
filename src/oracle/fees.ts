import { type Address, type PublicClient, getAddress, isAddressEqual, zeroAddress } from "viem";
import { recoverCreator } from "../chain/header.ts";
import { getPosvHeader } from "../client/blocks.ts";
import { validatorAbi } from "../contracts/index.ts";
import type { Genesis } from "../genesis/index.ts";
import { blockFees } from "./vrc25.ts";

/**
 * Whether block `n`'s fees go to its creator's owner rather than the creator: a VRC25 registry is configured
 * and TIPGasPrice is active. IsTIPGasPrice is exclusive (isForkedExclusive, params/config.go): it holds from
 * the block after tipGasPriceBlock.
 */
export function feesGoToOwner(config: Genesis["config"], n: number): boolean {
  const registry = config.viction.vrc25RegistryContract;
  const tipGasPrice = config.tipGasPriceBlock;
  return !!registry && !isAddressEqual(registry, zeroAddress) && typeof tipGasPrice === "number" && tipGasPrice < n;
}

/**
 * Account that receives the transaction fees of block `n`: with the VRC25 registry configured and
 * TIPGasPrice active (from the block after tipGasPriceBlock), the owner of the block's creator in the validator contract (none when the
 * creator has no owner); otherwise the creator itself. The EVM's coinbase is the creator recovered from
 * the seal (core/evm.go NewEVMBlockContext), not header.Coinbase, which PoSV's Prepare zeroes.
 * Mirrors rewardValidatorOwner and isZeroGasSupported in vic-geth's core/state_transition_viction.go.
 * The recipient does not depend on sponsorship; what it receives does (feesCreditedTo).
 */
export async function feeRecipientOf(client: PublicClient, genesis: Genesis, n: number): Promise<Address | undefined> {
  const creator = await recoverCreator(await getPosvHeader(client, n));
  const { viction } = genesis.config;
  if (!feesGoToOwner(genesis.config, n)) return creator;
  const owner = getAddress(
    await client.readContract({
      address: getAddress(viction.validatorContract),
      abi: validatorAbi,
      functionName: "getCandidateOwner",
      args: [creator],
      blockNumber: BigInt(n - 1),
    }),
  );
  return isAddressEqual(owner, zeroAddress) ? undefined : owner;
}

/**
 * Fees of block `n` credited to `account`: the sum of gasUsed × gas price of its transactions when `account`
 * receives them. With registry code deployed, sponsored VRC25 transactions are priced at vrc25GasPrice rather
 * than their own price, so the total comes from the VRC25 fee model (blockFees).
 */
export async function feesCreditedTo(client: PublicClient, genesis: Genesis, n: number, account: Address): Promise<bigint> {
  const recipient = await feeRecipientOf(client, genesis, n);
  if (!recipient || !isAddressEqual(recipient, account)) return 0n;
  const registry = genesis.config.viction.vrc25RegistryContract;
  if (registry && genesis.alloc[getAddress(registry)]?.code) return (await blockFees(client, genesis, n)).total;
  const block = await client.getBlock({ blockNumber: BigInt(n), includeTransactions: true });
  let total = 0n;
  for (const tx of block.transactions) {
    const receipt = await client.getTransactionReceipt({ hash: tx.hash });
    total += receipt.gasUsed * receipt.effectiveGasPrice;
  }
  return total;
}
