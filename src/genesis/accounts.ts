import { type Address, type Hex, bytesToHex, keccak256, stringToHex } from "viem";
import { mnemonicToAccount, privateKeyToAccount } from "viem/accounts";

/** Well-known test mnemonic: every run derives the same accounts. Never use it on a public network. */
export const MNEMONIC = "test test test test test test test test test test test junk";

export interface KeyedAccount {
  address: Address;
  privateKey: Hex;
}

export interface Accounts {
  /** Owner of every genesis candidate in the validator contract. */
  owner: KeyedAccount;
  /** Genesis validators (block creators and signers). */
  validators: KeyedAccount[];
  /** Funded accounts free for scenarios to use. */
  testAccounts: KeyedAccount[];
}

const OWNER_INDEX = 0;
const VALIDATOR_INDEX_BASE = 1;
const TEST_ACCOUNT_INDEX_BASE = 100;
const TEST_ACCOUNT_COUNT = 5;

function deriveAccount(addressIndex: number): KeyedAccount {
  const account = mnemonicToAccount(MNEMONIC, { addressIndex });
  const key = account.getHdKey().privateKey;
  if (!key) throw new Error(`no private key for address index ${addressIndex}`);
  return { address: account.address, privateKey: bytesToHex(key) };
}

export function deriveAccounts(validatorCount: number): Accounts {
  return {
    owner: deriveAccount(OWNER_INDEX),
    validators: Array.from({ length: validatorCount }, (_, i) => deriveAccount(VALIDATOR_INDEX_BASE + i)),
    testAccounts: Array.from({ length: TEST_ACCOUNT_COUNT }, (_, i) => deriveAccount(TEST_ACCOUNT_INDEX_BASE + i)),
  };
}

export interface NodeKey {
  /** devp2p private key, for --nodekeyhex (without 0x). */
  keyHex: string;
  /** devp2p node ID: the uncompressed public key without its 0x04 prefix. */
  id: string;
}

/** Fixed devp2p identity of the node at `index`. */
export function deriveNodeKey(index: number): NodeKey {
  const key = keccak256(stringToHex(`viction-test-suite/nodekey/${index}`));
  return { keyHex: key.slice(2), id: privateKeyToAccount(key).publicKey.slice(4) };
}
