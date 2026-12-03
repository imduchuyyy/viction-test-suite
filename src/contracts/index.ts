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

/** Validator contract functions used by tests and oracles: views, and the calls scenarios send. */
export const validatorAbi = parseAbi([
  "function resign(address _candidate)",
  "function getCandidates() view returns (address[])",
  "function getCandidateCap(address _candidate) view returns (uint256)",
  "function getCandidateOwner(address _candidate) view returns (address)",
  "function getVoters(address _candidate) view returns (address[])",
  "function getVoterCap(address _candidate, address _voter) view returns (uint256)",
]);

/** Block signer contract: the `sign` call validators send, and its views. */
export const blockSignerAbi = parseAbi([
  "function sign(uint256 _blockNumber, bytes32 _blockHash)",
  "function getSigners(bytes32 _blockHash) view returns (address[])",
  "function epochNumber() view returns (uint256)",
]);
