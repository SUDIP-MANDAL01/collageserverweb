#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import { enrollDevice, RemoteShellAgentClient } from './agentClient.js';
import { CredentialStore, resolveDefaultDataDir } from './credentials.js';

export * from './agentClient.js';
export * from './credentials.js';
export * from './ptyManager.js';

function checkNodeVersion(): void {
  const major = Number(process.versions.node.split('.')[0]);
  if (Number.isNaN(major) || major < 20) {
    console.error(
      `Unsupported Node.js version ${process.version}. RemoteShell agent requires Node.js >= 20.`,
    );
    process.exit(1);
  }
}

async function cmdEnroll(): Promise<void> {
  const backendUrl = process.env.REMOTESHELL_BACKEND_URL;
  const token = process.env.REMOTESHELL_ENROLL_TOKEN;
  const dataDir = resolveDefaultDataDir();

  if (!backendUrl || !token) {
    console.error(
      'Missing REMOTESHELL_BACKEND_URL or REMOTESHELL_ENROLL_TOKEN environment variables.',
    );
    process.exit(1);
  }

  const res = await enrollDevice({ backendUrl, enrollmentToken: token, dataDir });
  console.log(`Enrolled machine "${res.deviceName}" (${res.deviceId})`);
  console.log(`Encrypted credentials stored in ${path.join(dataDir, 'credentials.enc')}`);
}

async function cmdStart(): Promise<void> {
  const dataDir = resolveDefaultDataDir();
  const client = new RemoteShellAgentClient({ dataDir });
  await client.start(true);

  const shutdown = async (signal: string) => {
    console.log(`[agent] Received ${signal}, shutting down cleanly...`);
    await client.stop(true);
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGHUP', () => void shutdown('SIGHUP'));
}

async function cmdStatus(): Promise<void> {
  const dataDir = resolveDefaultDataDir();
  const store = new CredentialStore(dataDir);
  const creds = await store.load().catch(() => null);
  const pidPath = path.join(dataDir, 'agent.pid');

  let runningPid: number | null = null;
  try {
    const pid = Number((await fs.readFile(pidPath, 'utf8')).trim());
    if (pid > 0) {
      process.kill(pid, 0);
      runningPid = pid;
    }
  } catch {
    runningPid = null;
  }

  console.log(`Data directory: ${dataDir}`);
  console.log(
    `Enrolled device: ${creds ? `${creds.deviceName} (${creds.deviceId})` : 'Not enrolled'}`,
  );
  console.log(`Backend WS URL: ${creds ? creds.wsUrl : 'N/A'}`);
  console.log(`Agent process: ${runningPid ? `Running (PID ${runningPid})` : 'Stopped'}`);
}

async function cmdUninstall(): Promise<void> {
  const dataDir = resolveDefaultDataDir();
  const store = new CredentialStore(dataDir);
  await store.clear();
  console.log(`Cleared stored credentials in ${dataDir}`);
}

async function main(): Promise<void> {
  checkNodeVersion();
  const subcommand = process.argv[2] ?? 'start';

  switch (subcommand) {
    case 'enroll':
      await cmdEnroll();
      break;
    case 'start':
      await cmdStart();
      break;
    case 'status':
      await cmdStatus();
      break;
    case 'uninstall':
      await cmdUninstall();
      break;
    default:
      console.error(`Unknown command "${subcommand}". Use: enroll | start | status | uninstall`);
      process.exit(1);
  }
}

const isCli =
  typeof process !== 'undefined' &&
  process.argv[1] !== undefined &&
  (import.meta.url.endsWith(process.argv[1]) || process.argv[1].endsWith('cli.js'));

if (isCli) {
  main().catch((err) => {
    console.error('[agent] Fatal error:', err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
