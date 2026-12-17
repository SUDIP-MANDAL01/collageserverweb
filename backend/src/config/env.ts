import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { z } from 'zod';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootEnvPath = path.resolve(__dirname, '../../../.env');
dotenv.config({ path: rootEnvPath });
dotenv.config();

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(0).max(65535).default(3001),
  HOST: z.string().min(1).default('0.0.0.0'),
  PUBLIC_URL: z.string().url().optional(),
  ALLOWED_ORIGINS: z.string().optional(),
  DB_DRIVER: z.enum(['postgres', 'sqlite']).optional(),
  DATABASE_URL: z.string().optional(),
  SQLITE_PATH: z.string().default('./data/remoteshell.sqlite'),
  SESSION_SECRET: z.string().min(32).default('dev-only-session-secret-change-me-immediately-32chars'),
  TICKET_SECRET: z.string().min(32).default('dev-only-ticket-secret-change-me-immediately-32chars'),
  COOKIE_SECURE: z
    .string()
    .optional()
    .transform((v) => (v === undefined ? undefined : v === 'true')),
  COOKIE_SAME_SITE: z.enum(['strict', 'lax', 'none']).default('lax'),
  USER_SESSION_TTL_HOURS: z.coerce.number().int().min(1).max(720).default(168),
  ENROLLMENT_TOKEN_TTL_MINUTES: z.coerce.number().int().min(1).max(60).default(10),
  WS_TICKET_TTL_SECONDS: z.coerce.number().int().min(10).max(300).default(60),
  TERMINAL_RECONNECT_GRACE_SECONDS: z.coerce.number().int().min(10).max(1800).default(120),
  TERMINAL_IDLE_TIMEOUT_SECONDS: z.coerce.number().int().min(60).max(86400).default(3600),
  MAX_TERMINALS_PER_DEVICE: z.coerce.number().int().min(1).max(25).default(10),
  MAX_WS_PAYLOAD_BYTES: z.coerce.number().int().min(4096).max(262144).default(65536),
  TERMINAL_MAX_SCROLLBACK_BYTES: z.coerce.number().int().min(16384).max(1048576).default(262144),
  AUTH_RATE_LIMIT_WINDOW_MS: z.coerce.number().int().min(1000).default(900_000),
  AUTH_RATE_LIMIT_MAX_ATTEMPTS: z.coerce.number().int().min(1).default(15),
  ENROLL_RATE_LIMIT_MAX_ATTEMPTS: z.coerce.number().int().min(1).default(20),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'silent']).default('info'),
});

export interface AppConfig {
  nodeEnv: 'development' | 'test' | 'production';
  port: number;
  host: string;
  publicUrl: string;
  allowedOrigins: string[];
  dbDriver: 'postgres' | 'sqlite';
  databaseUrl: string | undefined;
  sqlitePath: string;
  sessionSecret: string;
  ticketSecret: string;
  cookieSecure: boolean;
  cookieSameSite: 'strict' | 'lax' | 'none';
  userSessionTtlMs: number;
  enrollmentTokenTtlMs: number;
  wsTicketTtlMs: number;
  terminalReconnectGraceMs: number;
  terminalIdleTimeoutMs: number;
  maxTerminalsPerDevice: number;
  maxWsPayloadBytes: number;
  terminalMaxScrollbackBytes: number;
  authRateLimitWindowMs: number;
  authRateLimitMaxAttempts: number;
  enrollRateLimitMaxAttempts: number;
  logLevel: 'fatal' | 'error' | 'warn' | 'info' | 'debug' | 'silent';
}

export function loadConfig(overrides: Partial<Record<string, string>> = {}): AppConfig {
  const mergedEnv = { ...process.env, ...overrides };
  const parsed = envSchema.parse(mergedEnv);

  const publicUrl =
    parsed.PUBLIC_URL ??
    (mergedEnv.RENDER_EXTERNAL_URL && mergedEnv.RENDER_EXTERNAL_URL.length > 0
      ? mergedEnv.RENDER_EXTERNAL_URL
      : 'http://localhost:3001');

  if (parsed.NODE_ENV === 'production') {
    if (
      parsed.SESSION_SECRET.startsWith('dev-only-') ||
      parsed.SESSION_SECRET.includes('replace-with')
    ) {
      throw new Error('SESSION_SECRET must be set to a strong random secret in production');
    }
    if (
      parsed.TICKET_SECRET.startsWith('dev-only-') ||
      parsed.TICKET_SECRET.includes('replace-with')
    ) {
      throw new Error('TICKET_SECRET must be set to a strong random secret in production');
    }
  }

  const dbDriver: 'postgres' | 'sqlite' =
    parsed.DB_DRIVER ?? (parsed.DATABASE_URL ? 'postgres' : 'sqlite');

  if (dbDriver === 'postgres' && !parsed.DATABASE_URL) {
    throw new Error('DATABASE_URL is required when DB_DRIVER=postgres');
  }

  const defaultOrigins =
    parsed.NODE_ENV === 'production'
      ? publicUrl
      : 'http://localhost:3001,http://localhost:5173';
  const allowedOrigins = (parsed.ALLOWED_ORIGINS ?? defaultOrigins)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  const publicOrigin = new URL(publicUrl).origin;
  if (!allowedOrigins.includes(publicOrigin)) {
    allowedOrigins.push(publicOrigin);
  }

  const cookieSecure =
    parsed.COOKIE_SECURE ?? (parsed.NODE_ENV === 'production' || publicUrl.startsWith('https://'));

  return {
    nodeEnv: parsed.NODE_ENV,
    port: parsed.PORT,
    host: parsed.HOST,
    publicUrl,
    allowedOrigins,
    dbDriver,
    databaseUrl: parsed.DATABASE_URL,
    sqlitePath: parsed.SQLITE_PATH,
    sessionSecret: parsed.SESSION_SECRET,
    ticketSecret: parsed.TICKET_SECRET,
    cookieSecure,
    cookieSameSite: parsed.COOKIE_SAME_SITE,
    userSessionTtlMs: parsed.USER_SESSION_TTL_HOURS * 3600 * 1000,
    enrollmentTokenTtlMs: parsed.ENROLLMENT_TOKEN_TTL_MINUTES * 60 * 1000,
    wsTicketTtlMs: parsed.WS_TICKET_TTL_SECONDS * 1000,
    terminalReconnectGraceMs: parsed.TERMINAL_RECONNECT_GRACE_SECONDS * 1000,
    terminalIdleTimeoutMs: parsed.TERMINAL_IDLE_TIMEOUT_SECONDS * 1000,
    maxTerminalsPerDevice: parsed.MAX_TERMINALS_PER_DEVICE,
    maxWsPayloadBytes: parsed.MAX_WS_PAYLOAD_BYTES,
    terminalMaxScrollbackBytes: parsed.TERMINAL_MAX_SCROLLBACK_BYTES,
    authRateLimitWindowMs: parsed.AUTH_RATE_LIMIT_WINDOW_MS,
    authRateLimitMaxAttempts: parsed.AUTH_RATE_LIMIT_MAX_ATTEMPTS,
    enrollRateLimitMaxAttempts: parsed.ENROLL_RATE_LIMIT_MAX_ATTEMPTS,
    logLevel: parsed.LOG_LEVEL,
  };
}
