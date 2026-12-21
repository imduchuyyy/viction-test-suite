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
  /** Etherbases of standby validator nodes: funded and mining, but not genesis candidates. */
  standby: KeyedAccount[];
}

const OWNER_INDEX = 0;
const VALIDATOR_INDEX_BASE = 1;
const TEST_ACCOUNT_INDEX_BASE = 100;
const TEST_ACCOUNT_COUNT = 5;
/** Apart from the validators, so standby addresses don't depend on the validator count. */
const STANDBY_INDEX_BASE = 50;

function deriveAccount(addressIndex: number): KeyedAccount {
  const account = mnemonicToAccount(MNEMONIC, { addressIndex });
  const key = account.getHdKey().privateKey;
  if (!key) throw new Error(`no private key for address index ${addressIndex}`);
  return { address: account.address, privateKey: bytesToHex(key) };
}

export function deriveAccounts(validatorCount: number, standbyCount = 0): Accounts {
  return {
    owner: deriveAccount(OWNER_INDEX),
    validators: Array.from({ length: validatorCount }, (_, i) => deriveAccount(VALIDATOR_INDEX_BASE + i)),
    testAccounts: Array.from({ length: TEST_ACCOUNT_COUNT }, (_, i) => deriveAccount(TEST_ACCOUNT_INDEX_BASE + i)),
    standby: Array.from({ length: standbyCount }, (_, i) => deriveAccount(STANDBY_INDEX_BASE + i)),
  };
}

/**
 * The account of private key keccak256(`label`): a fixed key outside the mnemonic, for an account a scenario
 * needs without VIC (EXE-2, EXE-4, EXE-5).
 */
export function labelAccount(label: string): KeyedAccount {
  const privateKey = keccak256(stringToHex(label));
  return { address: privateKeyToAccount(privateKey).address, privateKey };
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
