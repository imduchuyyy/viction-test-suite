/** Run a command to completion and return its stdout; throws with stderr on a non-zero exit. */
export async function run(cmd: string[], opts: { cwd?: string } = {}): Promise<string> {
  const proc = Bun.spawn(cmd, { cwd: opts.cwd, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code !== 0) {
    throw new Error(`command failed (exit ${code}): ${cmd.join(" ")}\n${stderr || stdout}`);
  }
  return stdout;
}
