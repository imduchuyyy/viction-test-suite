import { type Hex, type PublicClient, hexToBytes, numberToHex } from "viem";
import { isCheckpoint } from "../chain/epoch.ts";
import { EXTRA_SEAL, EXTRA_VANITY, validatorsFromExtra } from "../chain/header.ts";
import { publicClientFor } from "../client/clients.ts";
import type { Genesis } from "../genesis/index.ts";
import { type Network, type NetworkNode, runningNodes } from "../network/network.ts";
import { expectedReward } from "../oracle/rewards.ts";
import { CHECKPOINT_OUT_OF_TURN_WAIT_SECONDS } from "../oracle/turn.ts";
import { atlasBurnedFees } from "../oracle/vrc25.ts";
import { rpc } from "../rpc.ts";

/** Longest one-hop out-of-turn wait in the PoSV miner (at checkpoints). */
const MAX_OUT_OF_TURN_WAIT_MS = CHECKPOINT_OUT_OF_TURN_WAIT_SECONDS * 1000;
/** Blocks below the lowest head that are left unchecked, so a short reorg isn't reported as disagreement. */
const CONFIRMATIONS = 3;
/** Consecutive failed ticks (RPC errors) before the monitor reports them as a violation. */
const MAX_CONSECUTIVE_ERRORS = 10;
/** debug_dumpBlock returns at most this many accounts (eth/api.go DumpBlock). */
const DUMP_ACCOUNT_LIMIT = 256;

interface BlockSummary {
  hash: Hex;
  stateRoot: Hex;
  extraData: Hex;
}

/** Native tokens minted outside rewards at block n: the Saigon eco-system fund (consensus/misc/viction.go). */
export function saigonFundAt(genesis: Genesis, n: number): bigint {
  const { saigonBlock, viction } = genesis.config;
  const interval = Number(viction.saigonFundInterval ?? 0);
  const amount = viction.saigonFundAmount;
  if (saigonBlock === undefined || interval === 0 || amount === undefined) return 0n;
  const repeat = Number(viction.saigonFundRepeat ?? 0);
  const end = saigonBlock + interval * (repeat - 1);
  if (n < saigonBlock || n > end || (n - saigonBlock) % interval !== 0) return 0n;
  return BigInt(String(amount));
}

/**
 * Checks spec §6 in the background while scenarios run, on the nodes not stopped with stopNode:
 * - agreement: every node has the same block hash and state root at every height all have reached
 *   (minus a few confirmations);
 * - liveness: the head advances at least once every period × validators + the out-of-turn wait;
 * - supply: total balance changes only by the oracle's reward at rewarded checkpoints, by Saigon
 *   fund events, and by the unused gas burned between Atlas and AtlasRefresh;
 * - checkpoint shape: checkpoints list validators in extraData, other blocks carry vanity + seal only.
 *
 * Nodes excluded with exclude() are left out of every check until include(); the scenario re-checks them
 * itself (for example a partitioned node, which disagrees on purpose). While the archive node is stopped
 * or excluded, only liveness is checked: the supply check reads its state.
 *
 * A block is judged only after all of its data was fetched, so a transient RPC error retries the
 * block instead of producing false or duplicate violations.
 */
export class InvariantMonitor {
  readonly violations: string[] = [];
  /** Highest block checked on every node. */
  checkedUpTo = 0;

  private running = false;
  private loop?: Promise<void>;
  private maxHead = 0;
  private lastAdvanceAt = Date.now();
  private stalled = false;
  private consecutiveErrors = 0;
  /** Total supply at `checkedUpTo`. */
  private supplyAtChecked?: bigint;
  private readonly archive: PublicClient;
  private readonly livenessLimitMs: number;
  private readonly excluded = new Set<NetworkNode>();

  constructor(private readonly network: Network) {
    this.archive = publicClientFor(network.archiveNode, network.profile.chainId);
    this.livenessLimitMs = network.profile.posv.period * network.validators.length * 1000 + MAX_OUT_OF_TURN_WAIT_MS;
  }

  start(intervalMs = 1000): this {
    this.running = true;
    this.lastAdvanceAt = Date.now();
    this.loop = (async () => {
      while (this.running) {
        try {
          await this.tick();
          this.consecutiveErrors = 0;
        } catch (err) {
          this.consecutiveErrors++;
          if (this.consecutiveErrors === MAX_CONSECUTIVE_ERRORS) {
            this.violation(`monitor: ${MAX_CONSECUTIVE_ERRORS} consecutive failed checks, last: ${err instanceof Error ? err.message : err}`);
          }
        }
        await Bun.sleep(intervalMs);
      }
    })();
    return this;
  }

  async stop(): Promise<void> {
    this.running = false;
    await this.loop;
  }

  /** Leave `node` out of every check until include(node). */
  exclude(node: NetworkNode): void {
    this.excluded.add(node);
  }

  /** Check `node` again from the next block checked on; blocks already checked are not revisited. */
  include(node: NetworkNode): void {
    this.excluded.delete(node);
  }

  private monitored(): NetworkNode[] {
    return runningNodes(this.network).filter((n) => !this.excluded.has(n));
  }

  /** Throw if any invariant was violated so far. */
  assertClean(): void {
    if (this.violations.length > 0) {
      throw new Error(`${this.violations.length} invariant violation(s):\n${this.violations.join("\n")}`);
    }
  }

  private violation(message: string): void {
    console.error(`[invariant] ${message}`);
    this.violations.push(message);
  }

  private async tick(): Promise<void> {
    const heads = await Promise.all(this.monitored().map(async (n) => Number(await rpc<Hex>(n.rpcUrl, "eth_blockNumber"))));
    const max = Math.max(...heads);
    if (max > this.maxHead) {
      this.maxHead = max;
      this.lastAdvanceAt = Date.now();
      this.stalled = false;
    } else if (!this.stalled && Date.now() - this.lastAdvanceAt > this.livenessLimitMs) {
      this.stalled = true;
      this.violation(`liveness: head stuck at ${this.maxHead} for more than ${this.livenessLimitMs}ms`);
    }
    // The supply check reads the archive node's state; without it only liveness is checked.
    if (this.network.archiveNode.stopped || this.excluded.has(this.network.archiveNode)) return;
    const confirmed = Math.min(...heads) - CONFIRMATIONS;
    for (let n = this.checkedUpTo + 1; n <= confirmed; n++) await this.checkBlock(n);
  }

  /** Fetch everything about block n first, then judge it; throws (and leaves n unchecked) on fetch errors. */
  private async checkBlock(n: number): Promise<void> {
    const nodes = this.monitored();
    const blocks = await Promise.all(nodes.map((node) => rpc<BlockSummary>(node.rpcUrl, "eth_getBlockByNumber", [numberToHex(n), false])));
    const prevSupply = this.supplyAtChecked ?? (await this.totalSupply(n - 1));
    const supply = await this.totalSupply(n);
    const reward = await expectedReward(this.archive, this.network.genesis, n);
    const burned = await atlasBurnedFees(this.archive, this.network.genesis, n);

    const ref = blocks[0]!;
    blocks.forEach((b, i) => {
      if (b.hash !== ref.hash || b.stateRoot !== ref.stateRoot) {
        this.violation(`agreement: block ${n} on ${nodes[i]!.name} is ${b.hash}/${b.stateRoot}, ${nodes[0]!.name} has ${ref.hash}/${ref.stateRoot}`);
      }
    });

    const extraLength = hexToBytes(ref.extraData).length;
    if (isCheckpoint(n, this.network.profile.posv.epoch)) {
      try {
        if (validatorsFromExtra(ref.extraData).length === 0) this.violation(`checkpoint shape: block ${n} lists no validators`);
      } catch (err) {
        this.violation(`checkpoint shape: block ${n}: ${err instanceof Error ? err.message : err}`);
      }
    } else if (extraLength !== EXTRA_VANITY + EXTRA_SEAL) {
      this.violation(`checkpoint shape: non-checkpoint block ${n} has ${extraLength}-byte extraData`);
    }

    const rewarded = reward ? [...reward.stakeholders.values()].reduce((a, b) => a + b, 0n) : 0n;
    const expected = rewarded + saigonFundAt(this.network.genesis, n) - burned;
    if (supply - prevSupply !== expected) {
      this.violation(`supply: block ${n} changed total balance by ${supply - prevSupply}, expected ${expected}`);
    }

    this.supplyAtChecked = supply;
    this.checkedUpTo = n;
  }

  /** Sum of all balances at block n, from the archive node's state dump (the devnet state is small). */
  private async totalSupply(n: number): Promise<bigint> {
    const dump = await rpc<{ accounts: Record<string, { balance: string }> }>(this.network.archiveNode.rpcUrl, "debug_dumpBlock", [numberToHex(n)]);
    const accounts = Object.values(dump.accounts);
    if (accounts.length >= DUMP_ACCOUNT_LIMIT) {
      throw new Error(`debug_dumpBlock(${n}) returned ${accounts.length} accounts; the supply check only supports fewer than ${DUMP_ACCOUNT_LIMIT}`);
    }
    return accounts.reduce((sum, a) => sum + BigInt(a.balance), 0n);
  }
}
