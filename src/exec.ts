import { execFile, spawn } from 'node:child_process';
import os from 'node:os';
import { promisify } from 'node:util';

export type CommandResult = {
  clockJumpMs: number;
  cpuBusyPercent: number;
  cpus: number;
  durationMs: number;
  exitCode: number;
  lastStream: 'stderr' | 'stdout' | undefined;
  loadEnd: number;
  loadStart: number;
  stderr: string;
  stdout: string;
  timedOut: boolean;
};

/** Busy (user + nice + sys + irq) and total CPU time, in ms, summed over all CPUs. */
function cpuTimes() {
  let busy = 0;
  let total = 0;
  for (const { times } of os.cpus()) {
    busy += times.user + times.nice + times.sys + times.irq;
    total += times.user + times.nice + times.sys + times.irq + times.idle;
  }
  return { busy, total };
}

/** Bytes kept per stream. The tail is kept because failure summaries print last. */
const MAX_CAPTURE_BYTES = 1_000_000;
const KILL_GRACE_MS = 5_000;
/** After the shell exits, how long a background process may keep its pipes open before they are closed. */
const PIPE_DRAIN_MS = 1_000;

/** Keeps the last `MAX_CAPTURE_BYTES` of a stream. Decoding happens once at the end, so no character is split. */
class Tail {
  #chunks: Buffer[] = [];
  #bytes = 0;

  push(chunk: Buffer) {
    this.#chunks.push(chunk);
    this.#bytes += chunk.byteLength;
    while (this.#bytes - (this.#chunks[0]?.byteLength ?? 0) >= MAX_CAPTURE_BYTES) {
      this.#bytes -= this.#chunks.shift()?.byteLength ?? 0;
    }
  }

  text() {
    const all = Buffer.concat(this.#chunks);
    return all.subarray(Math.max(0, all.byteLength - MAX_CAPTURE_BYTES)).toString('utf8');
  }
}

/** True when `chunk` holds a byte other than ASCII whitespace (0x20, 0x09-0x0d). Scans bytes; nothing is decoded or allocated. */
function hasNonWhitespaceByte(chunk: Buffer) {
  for (let i = 0; i < chunk.length; i++) {
    const byte = chunk[i]!;
    if (byte !== 0x20 && (byte < 0x09 || byte > 0x0d)) return true;
  }
  return false;
}

/**
 * Runs `command` through `sh -c` (with `env`, default the process environment) in its own process group, so a timeout or `signal` abort kills the whole tree.
 * `clockJumpMs` is the absolute difference between the command's wall-clock and monotonic elapsed times: a host sleep or clock change while it ran.
 * `loadStart` and `loadEnd` are the host's 1-minute load average when the command started and ended, `cpus` the host CPU count, and `cpuBusyPercent` the whole-number share of host CPU time spent busy while it ran (all processes, not only the command).
 * `onStdout`, when given, is called synchronously with each stdout chunk after the chunk is recorded and lastStream is updated.
 */
export function runShell(command: string, cwd: string, timeoutMs: number, signal?: AbortSignal, env?: NodeJS.ProcessEnv, onStdout?: (chunk: Buffer) => void): Promise<CommandResult> {
  const started = Date.now();
  const startedMonotonic = performance.now();
  const loadStart = os.loadavg()[0] ?? 0;
  const cpuStart = cpuTimes();
  const { promise, resolve } = Promise.withResolvers<CommandResult>();
  const stdout = new Tail();
  const stderr = new Tail();
  let lastStream: CommandResult['lastStream'];
  let timedOut = false;
  let settled = false;
  const child = spawn('sh', ['-c', command], { cwd, detached: true, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const killGroup = (killSignal: NodeJS.Signals) => {
    if (child.pid === undefined) return;
    try {
      process.kill(-child.pid, killSignal);
    } catch {
      // The group already exited.
    }
  };
  let forceKill: NodeJS.Timeout | undefined;
  let drain: NodeJS.Timeout | undefined;
  const stop = () => {
    killGroup('SIGTERM');
    forceKill ??= setTimeout(() => killGroup('SIGKILL'), KILL_GRACE_MS);
  };
  const timer = setTimeout(() => {
    timedOut = true;
    stop();
  }, timeoutMs);
  signal?.addEventListener('abort', stop, { once: true });
  child.stdout.on('data', (chunk: Buffer) => {
    stdout.push(chunk);
    if (hasNonWhitespaceByte(chunk)) lastStream = 'stdout';
    onStdout?.(chunk);
  });
  child.stderr.on('data', (chunk: Buffer) => {
    stderr.push(chunk);
    if (hasNonWhitespaceByte(chunk)) lastStream = 'stderr';
  });
  const finish = (exitCode: number, extraError = '') => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    clearTimeout(forceKill);
    clearTimeout(drain);
    signal?.removeEventListener('abort', stop);
    const wallMs = Date.now() - started;
    const cpuEnd = cpuTimes();
    const totalDelta = cpuEnd.total - cpuStart.total;
    const cpuBusyPercent = totalDelta > 0 ? Math.min(100, Math.max(0, Math.round(((cpuEnd.busy - cpuStart.busy) / totalDelta) * 100))) : 0;
    resolve({
      clockJumpMs: Math.round(Math.abs(wallMs - (performance.now() - startedMonotonic))),
      cpuBusyPercent,
      cpus: Math.max(1, os.availableParallelism()),
      durationMs: wallMs,
      exitCode,
      lastStream,
      loadEnd: os.loadavg()[0] ?? 0,
      loadStart,
      stderr: stderr.text() + extraError,
      stdout: stdout.text(),
      timedOut,
    });
  };
  child.on('error', error => finish(127, error.message));
  child.on('exit', () => {
    drain = setTimeout(() => {
      child.stdout.destroy();
      child.stderr.destroy();
    }, PIPE_DRAIN_MS);
  });
  child.on('close', code => finish(code ?? 1));
  if (signal?.aborted) stop();
  return promise;
}

const execFileAsync = promisify(execFile);
/** git and gh never wait on a credential or confirmation prompt. Read per call, so a changed PATH reaches them. */
const nonInteractive = () => ({ ...process.env, GH_PROMPT_DISABLED: '1', GIT_TERMINAL_PROMPT: '0' });

export async function git(cwd: string, ...args: string[]) {
  const { stdout } = await execFileAsync('git', args, { cwd, env: nonInteractive(), maxBuffer: 64 * 1024 * 1024, timeout: 60_000 });
  return stdout;
}

export async function gh(cwd: string, ...args: string[]) {
  const { stdout } = await execFileAsync('gh', args, { cwd, env: nonInteractive(), maxBuffer: 16 * 1024 * 1024, timeout: 300_000 });
  return stdout;
}

/** Like `git`, but returns the raw bytes of stdout. */
export async function gitBytes(cwd: string, ...args: string[]) {
  const { stdout } = await execFileAsync('git', args, { cwd, encoding: 'buffer', env: nonInteractive(), maxBuffer: 64 * 1024 * 1024, timeout: 60_000 });
  return stdout;
}
