import type { Hex, PublicClient } from "viem";
import { type PosvHeader, decodeBlockRlp } from "../chain/header.ts";

/** Full PoSV header of block `n`, including the fields eth_getBlock* omits, via debug_getBlockRlp. */
export async function getPosvHeader(client: PublicClient, n: number): Promise<PosvHeader> {
  const raw = (await client.request({ method: "debug_getBlockRlp", params: [n] } as never)) as string;
  return decodeBlockRlp(`0x${raw.replace(/^0x/, "")}` as Hex);
}
