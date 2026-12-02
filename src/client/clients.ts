import { type Chain, type PublicClient, type WalletClient, createPublicClient, createWalletClient, defineChain, http } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import type { KeyedAccount } from "../genesis/accounts.ts";
import type { NetworkNode } from "../network/network.ts";

export function devnetChain(chainId: number, rpcUrl: string): Chain {
  return defineChain({
    id: chainId,
    name: "viction-devnet",
    nativeCurrency: { name: "Viction", symbol: "VIC", decimals: 18 },
    rpcUrls: { default: { http: [rpcUrl] } },
  });
}

export function publicClientFor(node: NetworkNode, chainId: number): PublicClient {
  return createPublicClient({ chain: devnetChain(chainId, node.rpcUrl), transport: http(node.rpcUrl) });
}

export function walletClientFor(node: NetworkNode, chainId: number, account: KeyedAccount): WalletClient {
  return createWalletClient({
    account: privateKeyToAccount(account.privateKey),
    chain: devnetChain(chainId, node.rpcUrl),
    transport: http(node.rpcUrl),
  });
}
