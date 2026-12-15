import type { NetworkNode } from "../network/network.ts";
import { parseJsonKeepingBigInts } from "../rpc.ts";

/** A GraphQL request that failed: a non-200 status or an `errors` entry (geth answers errors with HTTP 400). */
export class GraphqlError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(`graphql: HTTP ${status}: ${message}`);
  }
}

/** POST `query` to the node's /graphql endpoint (served on its HTTP RPC port with --graphql) and return `data`. */
export async function graphql<T>(node: NetworkNode, query: string, variables?: Record<string, unknown>): Promise<T> {
  const res = await fetch(new URL("/graphql", node.rpcUrl), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ query, variables }),
  });
  const text = await res.text();
  let body: { data?: T; errors?: { message: string }[] };
  try {
    body = parseJsonKeepingBigInts(text) as typeof body;
  } catch {
    throw new GraphqlError(res.status, text.slice(0, 500));
  }
  if (res.status !== 200 || body.errors?.length) throw new GraphqlError(res.status, body.errors?.map((e) => e.message).join("; ") ?? text.slice(0, 500));
  if (body.data === undefined || body.data === null) throw new GraphqlError(res.status, "no data");
  return body.data;
}
