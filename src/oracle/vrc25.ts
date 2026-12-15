import { type Address, type Hex, type PublicClient, getAddress, hexToBigInt, toFunctionSelector, zeroAddress } from "viem";
import { VRC25_SLOTS, ZERO_GAS_SLOTS, allowanceSlot, arraySlot, mappingSlot, slotKey } from "../contracts/vrc25.ts";
import type { Genesis } from "../genesis/index.ts";
import { forkActive } from "./gas.ts";

/** A VRC25 token's fee-related state at one block, read from raw storage. */
export interface Vrc25State {
  issuer: Address;
  minFee: bigint;
  holderBalance: bigint;
  issuerBalance: bigint;
  /** The token's remaining capacity in the registry (`tokensState[token]`). */
  capacity: bigint;
}

async function readWord(client: PublicClient, address: Address, slot: `0x${string}`, blockNumber: bigint): Promise<bigint> {
  const value = await client.getStorageAt({ address, slot, blockNumber });
  return value === undefined || value === "0x" ? 0n : hexToBigInt(value);
}

/** Read the token's issuer, minFee, the holder's and issuer's balances, and its registry capacity at `blockNumber`. */
export async function readVrc25State(client: PublicClient, registry: Address, token: Address, holder: Address, blockNumber: bigint): Promise<Vrc25State> {
  const issuerWord = await readWord(client, token, slotKey(VRC25_SLOTS.issuer), blockNumber);
  const issuer = getAddress(`0x${issuerWord.toString(16).padStart(40, "0")}`);
  return {
    issuer,
    minFee: await readWord(client, token, slotKey(VRC25_SLOTS.minFee), blockNumber),
    holderBalance: await readWord(client, token, mappingSlot(holder, VRC25_SLOTS.balances), blockNumber),
    issuerBalance: await readWord(client, token, mappingSlot(issuer, VRC25_SLOTS.balances), blockNumber),
    capacity: await readWord(client, registry, mappingSlot(token, ZERO_GAS_SLOTS.tokensState), blockNumber),
  };
}

/**
 * Token fee a failed sponsored transaction moves from the sender to the issuer, given the state
 * before it. Follows vic-geth's `PayTxFeeUsingToken` (core/zero_gas.go): nothing without an issuer
 * or with a zero sender balance, otherwise minFee capped at the sender's balance.
 * Assumes vic-geth's `processZeroGas` charges at all: the transaction failed and the token's
 * capacity after it still exceeds gasUsed × vrc25GasPrice. Not modelled here; a caller must ensure
 * it (EXE-8 does, with a capacity of 1e19 wei against about 6e12 per call).
 */
export function expectedTokenFee(before: Vrc25State): bigint {
  if (before.issuer === zeroAddress || before.holderBalance === 0n) return 0n;
  return before.minFee < before.holderBalance ? before.minFee : before.holderBalance;
}

/** A token's capacity in the registry (`tokensState[token]`) at `block`. */
export function readCapacity(client: PublicClient, registry: Address, token: Address, block: bigint): Promise<bigint> {
  return readWord(client, registry, mappingSlot(token, ZERO_GAS_SLOTS.tokensState), block);
}

/** The registry's `tokens` array at `block`, from raw storage. */
export async function readTokensArray(client: PublicClient, registry: Address, block: bigint): Promise<Address[]> {
  const length = Number(await readWord(client, registry, slotKey(ZERO_GAS_SLOTS.tokens), block));
  const out: Address[] = [];
  for (let i = 0; i < length; i++) {
    const word = await readWord(client, registry, arraySlot(ZERO_GAS_SLOTS.tokens, i), block);
    out.push(getAddress(`0x${word.toString(16).padStart(40, "0")}`));
  }
  return out;
}

/** `holder`'s balance of `token` at `block`, from raw storage. */
export function readTokenBalance(client: PublicClient, token: Address, holder: Address, block: bigint): Promise<bigint> {
  return readWord(client, token, mappingSlot(holder, VRC25_SLOTS.balances), block);
}

/** A token's minFee at `block`, from raw storage. */
export function readMinFee(client: PublicClient, token: Address, block: bigint): Promise<bigint> {
  return readWord(client, token, slotKey(VRC25_SLOTS.minFee), block);
}

/** `allowed[owner][spender]` of `token` at `block`, from raw storage. */
export function readAllowance(client: PublicClient, token: Address, owner: Address, spender: Address, block: bigint): Promise<bigint> {
  return readWord(client, token, allowanceSlot(owner, spender), block);
}

/**
 * Whether a call to a token with `capacity` (before the transaction) is sponsored from Atlas on: only when the
 * capacity is strictly above gasLimit × vrc25GasPrice. Mirrors buyGasZG in core/state_transition_viction.go.
 */
export function isSponsored(capacity: bigint, gasLimit: bigint, vrc25GasPrice: bigint): boolean {
  return capacity > 0n && capacity > gasLimit * vrc25GasPrice;
}

/** A mined transaction, as the fee model needs it. */
export interface FeeModelTx {
  hash: Hex;
  from: Address;
  to: Address | null;
  gas: bigint;
  gasPrice: bigint;
  gasUsed: bigint;
  value: bigint;
  input: Hex;
  success: boolean;
}

export interface FeeModelInputs {
  txs: FeeModelTx[];
  registry: Address;
  vrc25GasPrice: bigint;
  /** Capacity of `token` at the parent block (read on demand, then tracked through the block). */
  capacityBefore: (token: Address) => bigint;
  /** Atlas active and AtlasRefresh not: an unsponsored sender pays gasLimit × gasPrice, the unused part is burned. */
  noRefund: boolean;
}

export interface TxFee {
  hash: Hex;
  sponsored: boolean;
  /** The registry for a sponsored transaction, else the sender. */
  payer: Address;
  /** Price the fee is charged at: vrc25GasPrice when sponsored, the transaction's own price otherwise. */
  price: bigint;
  /** What the fee recipient gains from it: gasUsed × price. */
  fee: bigint;
  /** What the sender's VIC balance pays for gas (0 when sponsored). */
  senderCost: bigint;
}

export interface BlockFees {
  txs: TxFee[];
  /** Change of each touched token's capacity over the block. */
  capacityDelta: Map<Address, bigint>;
  /** Change of the registry's VIC balance from fees and apply/charge deposits. */
  registryDelta: bigint;
  /** Total the fee recipient gains. */
  total: bigint;
}

const APPLY_SELECTOR = toFunctionSelector("apply(address)");
const CHARGE_SELECTOR = toFunctionSelector("charge(address)");

/**
 * Fees of one block from Atlas on, transaction by transaction, with capacities tracked through the block:
 * a sponsored call costs its sender nothing and takes gasUsed × vrc25GasPrice from the registry's balance and
 * the token's capacity; an unsponsored transaction costs gasUsed × its own price (gasLimit × price in the
 * Atlas no-refund window). A successful apply/charge adds its value to the token's capacity and the registry's
 * balance. Mirrors buyGasZG, refundGasZG, and rewardValidatorOwner (core/state_transition_viction.go) and the
 * registry's apply/charge.
 */
export function modelBlockFees(inputs: FeeModelInputs): BlockFees {
  const capacity = new Map<Address, bigint>();
  const delta = new Map<Address, bigint>();
  const current = (token: Address) => {
    if (!capacity.has(token)) capacity.set(token, inputs.capacityBefore(token));
    return capacity.get(token)!;
  };
  const add = (token: Address, amount: bigint) => {
    capacity.set(token, current(token) + amount);
    delta.set(token, (delta.get(token) ?? 0n) + amount);
  };
  const registry = getAddress(inputs.registry);
  const txs: TxFee[] = [];
  let registryDelta = 0n;
  let total = 0n;
  for (const tx of inputs.txs) {
    const to = tx.to ? getAddress(tx.to) : null;
    const sponsored = to !== null && isSponsored(current(to), tx.gas, inputs.vrc25GasPrice);
    if (sponsored) {
      const fee = tx.gasUsed * inputs.vrc25GasPrice;
      add(to, -fee);
      registryDelta -= fee;
      total += fee;
      txs.push({ hash: tx.hash, sponsored, payer: registry, price: inputs.vrc25GasPrice, fee, senderCost: 0n });
    } else {
      const fee = tx.gasUsed * tx.gasPrice;
      total += fee;
      const senderCost = (inputs.noRefund ? tx.gas : tx.gasUsed) * tx.gasPrice;
      txs.push({ hash: tx.hash, sponsored, payer: getAddress(tx.from), price: tx.gasPrice, fee, senderCost });
    }
    const selector = tx.input.slice(0, 10).toLowerCase();
    if (to === registry && tx.success && (selector === APPLY_SELECTOR || selector === CHARGE_SELECTOR) && tx.input.length >= 10 + 64) {
      add(getAddress(`0x${tx.input.slice(10 + 24, 10 + 64)}`), tx.value);
      registryDelta += tx.value;
    }
  }
  return { txs, capacityDelta: delta, registryDelta, total };
}

/** modelBlockFees for block `n`, from its transactions and receipts and the capacities at n − 1 (an archive node). */
export async function blockFees(client: PublicClient, genesis: Genesis, n: number): Promise<BlockFees> {
  const { viction } = genesis.config;
  if (!viction.vrc25RegistryContract) throw new Error("blockFees: the chain config has no vrc25RegistryContract");
  if (!forkActive(genesis.config.atlasBlock, n)) throw new Error(`blockFees models Atlas fee rules only; block ${n} is before atlasBlock ${genesis.config.atlasBlock}`);
  const registry = getAddress(viction.vrc25RegistryContract);
  const block = await client.getBlock({ blockNumber: BigInt(n), includeTransactions: true });
  const txs: FeeModelTx[] = [];
  const capacities = new Map<Address, bigint>();
  for (const tx of block.transactions) {
    const receipt = await client.getTransactionReceipt({ hash: tx.hash });
    const to = tx.to ? getAddress(tx.to) : null;
    if (to && !capacities.has(to)) capacities.set(to, await readCapacity(client, registry, to, BigInt(n - 1)));
    // apply/charge credit a token named in calldata; read its capacity too.
    if (to === registry && tx.input.length >= 10 + 64) {
      const token = getAddress(`0x${tx.input.slice(10 + 24, 10 + 64)}`);
      if (!capacities.has(token)) capacities.set(token, await readCapacity(client, registry, token, BigInt(n - 1)));
    }
    txs.push({ hash: tx.hash, from: getAddress(tx.from), to, gas: tx.gas, gasPrice: tx.gasPrice ?? 0n, gasUsed: receipt.gasUsed, value: tx.value, input: tx.input, success: receipt.status === "success" });
  }
  return modelBlockFees({
    txs,
    registry,
    vrc25GasPrice: BigInt(String(viction.vrc25GasPrice)),
    capacityBefore: (token) => capacities.get(token) ?? 0n,
    noRefund: forkActive(genesis.config.atlasBlock, n) && !forkActive(genesis.config.atlasRefreshBlock, n),
  });
}

/** Token balance changes of a successful `transfer(to, v)`: v to the recipient, then minFee to the issuer when minFee > 0. */
export function expectedTransferEffects(minFee: bigint, v: bigint): { sender: bigint; recipient: bigint; issuer: bigint } {
  return { sender: -(v + minFee), recipient: v, issuer: minFee };
}

const TRANSFER_SELECTOR = "0xa9059cbb";
const TRANSFER_FROM_SELECTOR = "0x23b872dd";

/**
 * Whether a validator's txpool admits a non-special transaction under its minimum price: price exactly 0, a
 * `to` whose registry capacity at the head is above 0, and ValidateSponsoredTx passing (token balance ≥ minFee + v
 * for `transfer(_, v)` and for `transferFrom(sender, _, v)`, ≥ minFee for any other call, and a zero balance
 * refused when minFee > 0). Empty calldata is treated as present but empty (vic-geth refuses nil calldata, which
 * an RLP-decoded transaction never has). Mirrors posvExemptUnderpriced (core/tx_pool_posv.go) and
 * ValidateSponsoredTx (core/zero_gas.go).
 */
export function zeroPriceExempt(tx: { gasPrice: bigint; to: Address | null; data: Hex; sender: Address }, capacity: bigint, tokenBalance: bigint, minFee: bigint): boolean {
  if (tx.gasPrice !== 0n || tx.to === null || capacity <= 0n) return false;
  if (tokenBalance === 0n) return minFee === 0n;
  const data = tx.data.toLowerCase();
  const bytes = (data.length - 2) / 2;
  let value = 0n;
  if (bytes > 4) {
    const selector = data.slice(0, 10);
    if (selector === TRANSFER_SELECTOR && bytes >= 68) value = BigInt(`0x${data.slice(2 + 72, 2 + 136)}`);
    else if (selector === TRANSFER_FROM_SELECTOR && bytes >= 100 && getAddress(`0x${data.slice(2 + 32, 2 + 72)}`) === getAddress(tx.sender)) {
      value = BigInt(`0x${data.slice(2 + 136, 2 + 200)}`);
    }
  }
  return tokenBalance >= minFee + value;
}

/**
 * VIC destroyed by a block's fees: in the Atlas no-refund window an unsponsored transaction pays gasLimit × price
 * while the fee recipient gets gasUsed × price, so (gasLimit − gasUsed) × price disappears.
 */
export function burnedFees(fees: BlockFees): bigint {
  return fees.txs.reduce((sum, t) => (t.sponsored ? sum : sum + t.senderCost - t.fee), 0n);
}

/**
 * VIC burned by block `n`'s transactions: non-zero only from atlasBlock until atlasRefreshBlock, and only with
 * a VRC25 registry configured (isZeroGasSupported). Mirrors refundGasZG (core/state_transition_viction.go),
 * which then skips the sender's refund of remaining gas (core/state_transition.go refundGas).
 */
export async function atlasBurnedFees(client: PublicClient, genesis: Genesis, n: number): Promise<bigint> {
  const { config } = genesis;
  const registry = config.viction.vrc25RegistryContract;
  if (!registry || getAddress(registry) === zeroAddress) return 0n;
  if (!forkActive(config.atlasBlock, n) || forkActive(config.atlasRefreshBlock, n)) return 0n;
  return burnedFees(await blockFees(client, genesis, n));
}
