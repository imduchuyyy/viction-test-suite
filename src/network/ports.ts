import { createServer } from "node:net";

/** Throw if any of the ports is already bound on 127.0.0.1. */
export async function assertPortsFree(ports: number[]): Promise<void> {
  const busy: number[] = [];
  await Promise.all(
    ports.map(
      (port) =>
        new Promise<void>((done) => {
          const server = createServer();
          server.once("error", () => {
            busy.push(port);
            done();
          });
          server.listen(port, "127.0.0.1", () => server.close(() => done()));
        }),
    ),
  );
  if (busy.length > 0) {
    throw new Error(`ports already in use: ${busy.sort().join(", ")} (set PORT_BASE to use another range)`);
  }
}
