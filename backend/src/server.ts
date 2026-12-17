import { createRemoteShellServer } from './app.js';

async function main(): Promise<void> {
  const server = await createRemoteShellServer();
  await server.listen();

  const shutdown = async (signal: string) => {
    server.logger.info({ signal }, 'Shutting down RemoteShell backend');
    try {
      await server.close();
      process.exit(0);
    } catch (err) {
      server.logger.error({ err }, 'Error during graceful shutdown');
      process.exit(1);
    }
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch((err) => {
  console.error('Fatal startup error:', err);
  process.exit(1);
});
