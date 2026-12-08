import { type Address, type PublicClient, getAddress, isAddressEqual, zeroAddress } from "viem";
import { recoverCreator } from "../chain/header.ts";
import { getPosvHeader } from "../client/blocks.ts";
import { validatorAbi } from "../contracts/index.ts";
import type { Genesis } from "../genesis/index.ts";

/**
 * Account that receives the transaction fees of block `n`: with the VRC25 registry configured and
 * TIPGasPrice active, the owner of the block's creator in the validator contract (none when the
 * creator has no owner); otherwise the creator itself. The EVM's coinbase is the creator recovered from
 * the seal (core/evm.go NewEVMBlockContext), not header.Coinbase, which PoSV's Prepare zeroes.
 * Mirrors rewardValidatorOwner and isZeroGasSupported in vic-geth's core/state_transition_viction.go.
 * Sponsored (VRC25) transactions, whose fee is priced differently after Atlas, are not modelled, so
 * the oracle refuses genesis files with registry code deployed, where they can occur.
 */
export async function feeRecipientOf(client: PublicClient, genesis: Genesis, n: number): Promise<Address | undefined> {
  const creator = await recoverCreator(await getPosvHeader(client, n));
  const { viction } = genesis.config;
  const registry = viction.vrc25RegistryContract;
  const tipGasPrice = genesis.config.tipGasPriceBlock;
  if (registry && genesis.alloc[getAddress(registry)]?.code) throw new Error("fee oracle does not model sponsored VRC25 transactions");
  const ownerPaid = !!registry && !isAddressEqual(registry, zeroAddress) && typeof tipGasPrice === "number" && tipGasPrice <= n;
  if (!ownerPaid) return creator;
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

/** Fees of block `n` credited to `account`: the sum of gasUsed × gas price of its transactions when `account` receives them. */
export async function feesCreditedTo(client: PublicClient, genesis: Genesis, n: number, account: Address): Promise<bigint> {
  const recipient = await feeRecipientOf(client, genesis, n);
  if (!recipient || !isAddressEqual(recipient, account)) return 0n;
  const block = await client.getBlock({ blockNumber: BigInt(n), includeTransactions: true });
  let total = 0n;
  for (const tx of block.transactions) {
    const receipt = await client.getTransactionReceipt({ hash: tx.hash });
    total += receipt.gasUsed * receipt.effectiveGasPrice;
  }
  return total;
}
