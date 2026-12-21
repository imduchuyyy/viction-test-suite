import { resolve } from "node:path";
import { type Abi, type Hex, parseAbi } from "viem";
import { VIC_GETH_PATH } from "../config.ts";

/** A system contract artifact shipped in vic-geth (contracts/<dir>/contract/build/<name>.{abi,bin}). */
export interface Artifact {
  abi: Abi;
  bytecode: Hex;
}

async function loadArtifact(dir: string, name: string): Promise<Artifact> {
  const base = resolve(VIC_GETH_PATH, "contracts", dir, "contract", "build", name);
  const abi = (await Bun.file(`${base}.abi`).json()) as Abi;
  const bin = (await Bun.file(`${base}.bin`).text()).trim().replace(/^0x/, "");
  return { abi, bytecode: `0x${bin}` };
}

export const loadValidatorArtifact = () => loadArtifact("validator", "Validator");
export const loadBlockSignerArtifact = () => loadArtifact("blocksigner", "BlockSigner");
export const loadRandomizeArtifact = () => loadArtifact("randomize", "Randomize");
export const loadZeroGasArtifact = () => loadArtifact("zerogas", "ZeroGas");
export const loadFungibleTokenArtifact = () => loadArtifact("token", "FungibleToken");

/**
 * VRC25 registry (vic-geth's ZeroGas contract): issuers register tokens and fund their capacity.
 * JSON form: abitype's human-readable parser rejects a function named `apply`.
 */
export const zeroGasAbi = [
  { type: "function", name: "apply", stateMutability: "payable", inputs: [{ name: "token", type: "address" }], outputs: [] },
  { type: "function", name: "charge", stateMutability: "payable", inputs: [{ name: "token", type: "address" }], outputs: [] },
  { type: "function", name: "tokens", stateMutability: "view", inputs: [], outputs: [{ name: "", type: "address[]" }] },
  { type: "function", name: "getTokenCapacity", stateMutability: "view", inputs: [{ name: "token", type: "address" }], outputs: [{ name: "", type: "uint256" }] },
  { type: "function", name: "minCap", stateMutability: "view", inputs: [], outputs: [{ name: "", type: "uint256" }] },
] as const;

/** The fixture VRC25 token's one working call, plus the call scenarios send to make it fail. */
export const vrc25FixtureAbi = parseAbi([
  "function issuer() view returns (address)",
  "function transfer(address to, uint256 value) returns (bool)",
]);

/** A working VRC25 token (vic-geth's FungibleToken): the calls scenarios send and the events they check. */
export const fungibleTokenAbi = parseAbi([
  "function transfer(address to, uint256 value) returns (bool)",
  "function approve(address spender, uint256 value) returns (bool)",
  "function transferFrom(address from, address to, uint256 value) returns (bool)",
  "function balanceOf(address owner) view returns (uint256)",
  "function issuer() view returns (address)",
  "function minFee() view returns (uint256)",
  "event Transfer(address indexed from, address indexed to, uint256 value)",
  "event Approval(address indexed owner, address indexed spender, uint256 value)",
  "event Fee(address indexed from, address indexed to, address indexed issuer, uint256 value)",
]);

/**
 * Validator contract functions used by tests and oracles: views, and the calls scenarios send.
 * getWithdrawBlockNumbers and getWithdrawCap read the caller's withdrawals (msg.sender).
 */
export const validatorAbi = parseAbi([
  "function propose(address _candidate) payable",
  "function vote(address _candidate) payable",
  "function unvote(address _candidate, uint256 _cap)",
  "function resign(address _candidate)",
  "function withdraw(uint256 _blockNumber, uint256 _index)",
  "function isCandidate(address _candidate) view returns (bool)",
  "function getWithdrawBlockNumbers() view returns (uint256[])",
  "function getWithdrawCap(uint256 _blockNumber) view returns (uint256)",
  "function getCandidates() view returns (address[])",
  "function getCandidateCap(address _candidate) view returns (uint256)",
  "function getCandidateOwner(address _candidate) view returns (address)",
  "function getVoters(address _candidate) view returns (address[])",
  "function getVoterCap(address _candidate, address _voter) view returns (uint256)",
]);

/** Randomize contract: the calls validators send, and the views of a validator's secrets and opening. */
export const randomizeAbi = parseAbi([
  "function setSecret(bytes32[] _secret)",
  "function setOpening(bytes32 _opening)",
  "function getSecret(address _validator) view returns (bytes32[])",
  "function getOpening(address _validator) view returns (bytes32)",
]);

/** Block signer contract: the `sign` call validators send, and its views. */
export const blockSignerAbi = parseAbi([
  "function sign(uint256 _blockNumber, bytes32 _blockHash)",
  "function getSigners(bytes32 _blockHash) view returns (address[])",
  "function epochNumber() view returns (uint256)",
]);
