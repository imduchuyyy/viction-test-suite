import { build } from "./build/index.ts";
import { startNetwork, stopCurrentNetwork } from "./network/network.ts";

const usage = "usage: bun run src/cli.ts <build | up [--profile <name>] | down>";

async function main(argv: string[]): Promise<void> {
  const [command, ...rest] = argv;
  switch (command) {
    case "build":
      await build();
      return;
    case "up": {
      const profileIdx = rest.indexOf("--profile");
      const profile = profileIdx >= 0 ? rest[profileIdx + 1] : "default";
      if (!profile) throw new Error(usage);
      const network = await startNetwork(profile, { stopOnExit: false });
      for (const node of network.nodes) {
        console.log(`  ${node.name.padEnd(12)} ${node.rpcUrl}  ${node.wsUrl}  log: ${node.logPath}`);
      }
      console.log("network left running; stop it with `bun run down`");
      return;
    }
    case "down":
      await stopCurrentNetwork();
      return;
    default:
      throw new Error(usage);
  }
}

main(process.argv.slice(2)).then(
  () => process.exit(0),
  (err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  },
);
