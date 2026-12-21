/** Minimal JSON-RPC call over HTTP, for methods viem doesn't model (admin_*, posv_*, debug_*). */
export async function rpc<T>(url: string, method: string, params: unknown[] = [], opts: { timeoutMs?: number } = {}): Promise<T> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: opts.timeoutMs === undefined ? undefined : AbortSignal.timeout(opts.timeoutMs),
  });
  if (!res.ok) throw new RpcError(method, `HTTP ${res.status}`);
  const body = parseJsonKeepingBigInts(await res.text()) as { result?: T; error?: { code: number; message: string } };
  if (body.error) throw new RpcError(method, body.error.message, body.error.code);
  return body.result as T;
}

/**
 * JSON.parse that keeps integers with 16 or more digits exact by turning them into decimal strings.
 * vic-geth marshals *big.Int fields (e.g. rewards, capacities) as bare JSON numbers, which lose
 * precision as JS numbers. Only bare numbers in value position are rewritten; JSON-RPC strings
 * (hex quantities, addresses, hashes) never match because they are quoted.
 */
export function parseJsonKeepingBigInts(text: string): unknown {
  return JSON.parse(text.replace(/([[:,]\s*)(-?\d{16,})(?=\s*[,\]}])/g, '$1"$2"'));
}

export class RpcError extends Error {
  constructor(
    readonly method: string,
    message: string,
    readonly code?: number,
  ) {
    super(`${method}: ${message}`);
  }
}
