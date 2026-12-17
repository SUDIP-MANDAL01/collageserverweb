import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import type * as PtyNamespace from 'node-pty';
import { PROTOCOL_LIMITS } from '@remoteshell/shared';

const require = createRequire(import.meta.url);

export interface PtySessionEvents {
  onReady: (info: { sessionId: string; pid: number; shell: string; cols: number; rows: number }) => void;
  onOutput: (info: { sessionId: string; seq: number; dataBase64: string }) => void;
  onExit: (info: { sessionId: string; exitCode: number | null; signal: number | null }) => void;
  onError: (info: { sessionId: string; code: string; message: string }) => void;
}

interface ManagedPty {
  sessionId: string;
  pty: PtyNamespace.IPty;
  shell: string;
  cols: number;
  rows: number;
  seq: number;
  lastInputSeq: number;
  pendingChunks: Buffer[];
  pendingBytes: number;
  flushTimer: NodeJS.Timeout | null;
  paused: boolean;
  exited: boolean;
}

const MAX_OUTPUT_RAW_BYTES = 24 * 1024; // ~32 KiB base64, well within 64 KiB frame limit
const FLUSH_INTERVAL_MS = 8;

function isExecutableFile(filePath: string): boolean {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return false;
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function resolveShell(requestedShell?: string): string {
  const candidates = [
    requestedShell,
    process.env.REMOTESHELL_SHELL,
    process.env.SHELL,
    '/bin/bash',
    '/bin/zsh',
    '/usr/bin/zsh',
    '/bin/sh',
  ].filter((v): v is string => Boolean(v && v.trim()));

  for (const candidate of candidates) {
    if (isExecutableFile(candidate)) {
      return candidate;
    }
  }

  throw new Error('No supported interactive shell binary found (/bin/bash, /bin/zsh, /bin/sh)');
}

function buildSanitizedPtyEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    // Never leak RemoteShell enrollment tokens or agent config secrets into child shells
    if (key.startsWith('REMOTESHELL_')) continue;
    env[key] = value;
  }
  env.TERM = 'xterm-256color';
  env.COLORTERM = 'truecolor';
  return env;
}

function ensureSpawnHelperExecutable(): void {
  try {
    const pkgPath = require.resolve('node-pty/package.json');
    const prebuildsDir = path.join(path.dirname(pkgPath), 'prebuilds');
    if (!fs.existsSync(prebuildsDir)) return;
    for (const entry of fs.readdirSync(prebuildsDir)) {
      const helper = path.join(prebuildsDir, entry, 'spawn-helper');
      if (fs.existsSync(helper)) {
        const mode = fs.statSync(helper).mode;
        if ((mode & 0o111) === 0) {
          fs.chmodSync(helper, 0o755);
        }
      }
    }
  } catch {
    // Non-fatal: system-built node-pty uses build/Release/spawn-helper
  }
}

export class PtyManager {
  private readonly sessions = new Map<string, ManagedPty>();
  private readonly ptyModule: typeof PtyNamespace;
  private readonly getSocketBufferedAmount: () => number;

  constructor(
    private readonly events: PtySessionEvents,
    getSocketBufferedAmount: () => number = () => 0,
  ) {
    this.ptyModule = require('node-pty') as typeof PtyNamespace;
    this.getSocketBufferedAmount = getSocketBufferedAmount;
    ensureSpawnHelperExecutable();
  }

  get activeSessionIds(): string[] {
    return Array.from(this.sessions.keys());
  }

  get activeCount(): number {
    return this.sessions.size;
  }

  hasSession(sessionId: string): boolean {
    return this.sessions.has(sessionId);
  }

  createSession(params: {
    sessionId: string;
    cols: number;
    rows: number;
    shell?: string;
  }): void {
    if (this.sessions.has(params.sessionId)) {
      return;
    }

    if (this.sessions.size >= PROTOCOL_LIMITS.MAX_TERMINALS_PER_DEVICE) {
      this.events.onError({
        sessionId: params.sessionId,
        code: 'MAX_SESSIONS_REACHED',
        message: 'Agent maximum concurrent terminal limit reached',
      });
      return;
    }

    let shellPath: string;
    try {
      shellPath = resolveShell(params.shell);
    } catch (err) {
      this.events.onError({
        sessionId: params.sessionId,
        code: 'SHELL_UNAVAILABLE',
        message: err instanceof Error ? err.message : 'Shell binary unavailable',
      });
      return;
    }

    try {
      const ptyProcess = this.ptyModule.spawn(shellPath, [], {
        name: 'xterm-256color',
        cols: params.cols,
        rows: params.rows,
        cwd: os.homedir(),
        env: buildSanitizedPtyEnv(),
        encoding: null as unknown as string, // Raw Buffer mode for binary/UTF-8 safety
      });

      const managed: ManagedPty = {
        sessionId: params.sessionId,
        pty: ptyProcess,
        shell: shellPath,
        cols: params.cols,
        rows: params.rows,
        seq: 0,
        lastInputSeq: -1,
        pendingChunks: [],
        pendingBytes: 0,
        flushTimer: null,
        paused: false,
        exited: false,
      };

      this.sessions.set(params.sessionId, managed);

      ptyProcess.onData((chunk: string | Buffer) => {
        if (managed.exited) return;
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
        this.enqueueOutput(managed, buf);
      });

      ptyProcess.onExit(({ exitCode, signal }) => {
        managed.exited = true;
        this.flushOutput(managed);
        if (managed.flushTimer) {
          clearTimeout(managed.flushTimer);
          managed.flushTimer = null;
        }
        this.sessions.delete(params.sessionId);
        this.events.onExit({
          sessionId: params.sessionId,
          exitCode: exitCode ?? null,
          signal: signal ?? null,
        });
      });

      this.events.onReady({
        sessionId: params.sessionId,
        pid: ptyProcess.pid,
        shell: shellPath,
        cols: params.cols,
        rows: params.rows,
      });
    } catch (err) {
      this.events.onError({
        sessionId: params.sessionId,
        code: 'PTY_SPAWN_FAILED',
        message: err instanceof Error ? err.message : 'Failed to spawn PTY process',
      });
    }
  }

  writeInput(
    sessionId: string,
    seq: number,
    data: string,
    encoding: 'base64' | 'utf8' = 'base64',
  ): void {
    const managed = this.sessions.get(sessionId);
    if (!managed || managed.exited) return;
    if (seq <= managed.lastInputSeq) return;
    managed.lastInputSeq = seq;

    const decoded = Buffer.from(data, encoding === 'base64' ? 'base64' : 'utf8').toString('utf8');
    managed.pty.write(decoded);
  }

  resizeSession(sessionId: string, cols: number, rows: number): void {
    const managed = this.sessions.get(sessionId);
    if (!managed || managed.exited) return;
    managed.cols = cols;
    managed.rows = rows;
    try {
      managed.pty.resize(cols, rows);
    } catch {
      // Ignore resize race right as process exits
    }
  }

  closeSession(sessionId: string): void {
    const managed = this.sessions.get(sessionId);
    if (!managed) return;
    managed.exited = true;
    if (managed.flushTimer) {
      clearTimeout(managed.flushTimer);
      managed.flushTimer = null;
    }
    this.sessions.delete(sessionId);
    try {
      managed.pty.kill('SIGHUP');
    } catch {
      // Process may already have exited
    }
  }

  closeAll(): void {
    for (const sessionId of Array.from(this.sessions.keys())) {
      this.closeSession(sessionId);
    }
  }

  private enqueueOutput(managed: ManagedPty, buf: Buffer): void {
    if (buf.length === 0) return;

    // Split huge chunks cleanly so no WebSocket frame exceeds MAX_WS_PAYLOAD_BYTES
    let offset = 0;
    while (offset < buf.length) {
      const slice = buf.subarray(offset, offset + MAX_OUTPUT_RAW_BYTES);
      offset += slice.length;

      if (managed.pendingBytes + slice.length > MAX_OUTPUT_RAW_BYTES) {
        this.flushOutput(managed);
      }

      managed.pendingChunks.push(slice);
      managed.pendingBytes += slice.length;

      if (managed.pendingBytes >= MAX_OUTPUT_RAW_BYTES) {
        this.flushOutput(managed);
      }
    }

    // Backpressure: pause PTY reads if WebSocket send buffer is backed up
    if (!managed.paused && this.getSocketBufferedAmount() > 262_144) {
      managed.paused = true;
      try {
        managed.pty.pause();
      } catch {
        // Ignore if unsupported
      }
      this.scheduleBackpressureResume(managed);
    }

    if (managed.pendingBytes > 0 && !managed.flushTimer) {
      managed.flushTimer = setTimeout(() => {
        managed.flushTimer = null;
        this.flushOutput(managed);
      }, FLUSH_INTERVAL_MS);
    }
  }

  private scheduleBackpressureResume(managed: ManagedPty): void {
    const check = () => {
      if (managed.exited) return;
      if (this.getSocketBufferedAmount() <= 65_536) {
        managed.paused = false;
        try {
          managed.pty.resume();
        } catch {
          // Ignore
        }
        return;
      }
      setTimeout(check, 25).unref();
    };
    setTimeout(check, 25).unref();
  }

  private flushOutput(managed: ManagedPty): void {
    if (managed.pendingChunks.length === 0) return;
    const combined = Buffer.concat(managed.pendingChunks, managed.pendingBytes);
    managed.pendingChunks = [];
    managed.pendingBytes = 0;

    managed.seq += 1;
    this.events.onOutput({
      sessionId: managed.sessionId,
      seq: managed.seq,
      dataBase64: combined.toString('base64'),
    });
  }
}
