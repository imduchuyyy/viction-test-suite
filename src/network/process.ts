import { closeSync, openSync } from "node:fs";
import { GETH_BIN } from "../config.ts";
import { run } from "../exec.ts";

/** Start a long-running process with stdout and stderr appended to `logPath`; it outlives this process. */
export function spawnDetached(cmd: string[], logPath: string): number {
  const fd = openSync(logPath, "a");
  try {
    const proc = Bun.spawn(cmd, { stdin: "ignore", stdout: fd, stderr: fd });
    proc.unref();
    return proc.pid;
  } finally {
    closeSync(fd);
  }
}

export function isAlive(pid: number): boolean {
  // kill(0, 0) signals the whole process group: a node never spawned (pid 0) is not alive.
  if (pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** True if `pid` is alive and runs this suite's geth binary (guards against PID reuse). */
export async function isOurGeth(pid: number): Promise<boolean> {
  if (pid <= 0 || !isAlive(pid)) return false;
  const command = await run(["ps", "-p", String(pid), "-o", "command="]).catch(() => "");
  return command.trim().startsWith(GETH_BIN);
}

/** Synchronous isOurGeth, for process exit handlers. */
export function isOurGethSync(pid: number): boolean {
  if (pid <= 0 || !isAlive(pid)) return false;
  const result = Bun.spawnSync(["ps", "-p", String(pid), "-o", "command="]);
  return result.stdout.toString().trim().startsWith(GETH_BIN);
}

/** SIGTERM, wait up to `timeoutMs` for exit, then SIGKILL. Only acts on this suite's geth processes. */
export async function stopProcess(pid: number, timeoutMs = 20_000): Promise<void> {
  if (!(await isOurGeth(pid))) return;
  process.kill(pid, "SIGTERM");
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isAlive(pid)) return;
    await Bun.sleep(200);
  }
  if (await isOurGeth(pid)) process.kill(pid, "SIGKILL");
}

/** Last `lines` lines of a log file, for error messages. */
export async function tail(path: string, lines = 30): Promise<string> {
  const text = await Bun.file(path)
    .text()
    .catch(() => "");
  return text.split("\n").slice(-lines).join("\n");
}
