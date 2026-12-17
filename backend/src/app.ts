import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import cookieParser from 'cookie-parser';
import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import helmet from 'helmet';
import type { Logger } from 'pino';
import { loadConfig, type AppConfig } from './config/env.js';
import { createDatabase, type DatabaseAdapter } from './db/index.js';
import { isOriginAllowed } from './middleware/auth.js';
import { AuditRepository } from './repositories/auditRepository.js';
import { DeviceRepository } from './repositories/deviceRepository.js';
import { TerminalSessionRepository } from './repositories/terminalSessionRepository.js';
import { UserRepository } from './repositories/userRepository.js';
import { createAgentRouter } from './routes/agentRoutes.js';
import { createAuthRouter } from './routes/authRoutes.js';
import { createDeviceRouter } from './routes/deviceRoutes.js';
import { createSessionRouter } from './routes/sessionRoutes.js';
import { ConnectionManager } from './services/connectionManager.js';
import { createLogger } from './utils/logger.js';
import { attachWebSocketGateway } from './ws/gateway.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_FRONTEND_DIST = path.resolve(__dirname, '../../frontend/dist');

export interface RemoteShellServer {
  app: Express;
  httpServer: http.Server;
  config: AppConfig;
  db: DatabaseAdapter;
  connections: ConnectionManager;
  logger: Logger;
  listen: () => Promise<{ port: number; url: string }>;
  close: () => Promise<void>;
}

export async function createRemoteShellServer(options: {
  configOverrides?: Partial<Record<string, string>>;
  onPasswordResetToken?: (email: string, resetToken: string) => Promise<void>;
  frontendDistDir?: string;
} = {}): Promise<RemoteShellServer> {
  const config = loadConfig(options.configOverrides);
  const logger = createLogger(config.logLevel);
  const db = await createDatabase(config);

  const users = new UserRepository(db);
  const devices = new DeviceRepository(db);
  const terminalSessions = new TerminalSessionRepository(db);
  const audit = new AuditRepository(db);

  // Recover cleanly from prior crashes or Render restarts: no in-memory agent sockets exist yet
  await devices.markAllOnlineDevicesOffline();
  await terminalSessions.markAllOpenSessionsOffline();

  const connections = new ConnectionManager(config, devices, terminalSessions, audit, logger);

  const app = express();
  if (config.nodeEnv === 'production') {
    app.set('trust proxy', 1);
  }
  app.disable('x-powered-by');

  app.use(
    helmet({
      contentSecurityPolicy: {
        directives: {
          defaultSrc: ["'self'"],
          scriptSrc: ["'self'"],
          styleSrc: ["'self'", "'unsafe-inline'"],
          imgSrc: ["'self'", 'data:'],
          fontSrc: ["'self'", 'data:'],
          connectSrc: ["'self'", 'ws:', 'wss:'],
          frameAncestors: ["'none'"],
          objectSrc: ["'none'"],
          baseUri: ["'self'"],
          formAction: ["'self'"],
        },
      },
      crossOriginEmbedderPolicy: false,
    }),
  );

  // Strict CORS handling for API endpoints when frontend runs on a configured separate dev origin
  app.use((req, res, next) => {
    const origin = req.headers.origin;
    if (origin && isOriginAllowed(origin, config.allowedOrigins)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Access-Control-Allow-Credentials', 'true');
      res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PATCH,DELETE,OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type,X-CSRF-Token');
      res.setHeader('Vary', 'Origin');
    }
    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }
    next();
  });

  app.use(express.json({ limit: '100kb' }));
  app.use(cookieParser());

  // Non-sensitive health endpoints for Render health checks
  app.get('/healthz', (_req, res) => {
    res.json({ status: 'ok' });
  });

  app.get('/readyz', async (_req, res) => {
    const dbOk = await db.healthCheck();
    if (!dbOk) {
      res.status(503).json({ status: 'unavailable' });
      return;
    }
    res.json({ status: 'ready' });
  });

  app.use(
    '/api/v1/auth',
    createAuthRouter({
      config,
      users,
      audit,
      onPasswordResetToken: options.onPasswordResetToken,
    }),
  );
  app.use(
    '/api/v1/devices',
    createDeviceRouter({
      config,
      users,
      devices,
      audit,
      connections,
    }),
  );
  app.use(
    '/api/v1/agent',
    createAgentRouter({
      config,
      devices,
      audit,
    }),
  );
  app.use(
    '/api/v1',
    createSessionRouter({
      config,
      users,
      devices,
      terminalSessions,
      audit,
      connections,
    }),
  );

  // Serve built React frontend in production / unified deployments
  const distDir = options.frontendDistDir ?? DEFAULT_FRONTEND_DIST;
  if (fs.existsSync(distDir)) {
    app.use(express.static(distDir, { maxAge: '1h' }));
    app.get('*', (req, res, next) => {
      if (req.path.startsWith('/api/') || req.path.startsWith('/ws/')) {
        next();
        return;
      }
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  // Error handler — never expose internal stack traces or secrets in responses
  app.use((err: unknown, req: Request, res: Response, _next: NextFunction) => {
    logger.error({ err, path: req.path, method: req.method }, 'Unhandled backend error');
    if (res.headersSent) return;
    res.status(500).json({ error: 'Internal server error', code: 'INTERNAL_ERROR' });
  });

  const httpServer = http.createServer(app);
  const wsGateway = attachWebSocketGateway({
    server: httpServer,
    config,
    devices,
    audit,
    connections,
    logger,
  });

  return {
    app,
    httpServer,
    config,
    db,
    connections,
    logger,
    async listen(): Promise<{ port: number; url: string }> {
      return new Promise((resolve) => {
        httpServer.listen(config.port, config.host, () => {
          const addr = httpServer.address();
          const port = typeof addr === 'object' && addr ? addr.port : config.port;
          const url = `http://127.0.0.1:${port}`;
          logger.info({ port, dbDriver: db.driver }, 'RemoteShell backend listening');
          resolve({ port, url });
        });
      });
    },
    async close(): Promise<void> {
      connections.stop();
      await wsGateway.close();
      httpServer.closeAllConnections?.();
      await new Promise<void>((resolve, reject) => {
        httpServer.close((err) => (err ? reject(err) : resolve()));
      });
      await db.close();
    },
  };
}
