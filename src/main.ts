import { buildApp } from './app.js';
import { loadConfig } from './config/config.js';
import { createContainer } from './container.js';
import { createDatabase } from './infra/database/client.js';
import { PagsmileGateway } from './integrations/pagsmile/pagsmile-gateway.js';
import { PagsmileHttpClient } from './integrations/pagsmile/pagsmile-http-client.js';
import { ReconciliationWorker } from './modules/payments/reconciliation.service.js';
import { createLogger } from './shared/logger.js';

const SHUTDOWN_TIMEOUT_MS = 10_000;

async function main(): Promise<void> {
  const config = loadConfig();
  const logger = createLogger({ level: config.logLevel, pretty: config.env === 'development' });
  const database = createDatabase(config.database);

  const gateway = new PagsmileGateway(
    new PagsmileHttpClient({
      baseUrl: config.pagsmile.baseUrl,
      appId: config.pagsmile.appId,
      securityKey: config.pagsmile.securityKey,
      timeoutMs: config.pagsmile.timeoutMs,
      maxRetries: config.pagsmile.maxRetries,
      timezone: config.pagsmile.timezone,
      logger: logger.child({ component: 'pagsmile' }),
    }),
    config.pagsmile.notifyUrl,
  );
  const container = createContainer({ config, db: database.db, gateway, logger });
  const app = await buildApp({
    config,
    container,
    logger,
    ping: database.ping,
    version: process.env.npm_package_version,
  });
  const worker = new ReconciliationWorker(
    container.reconciliation,
    config.reconciler.intervalMs,
    logger.child({ component: 'reconciler' }),
  );

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, 'Shutting down');
    const timer = setTimeout(() => {
      logger.error('Graceful shutdown timed out');
      process.exit(1);
    }, SHUTDOWN_TIMEOUT_MS);
    timer.unref();

    try {
      await worker.stop();
      await app.close();
      await database.close();
      process.exit(0);
    } catch (error) {
      logger.error({ err: error }, 'Error during shutdown');
      process.exit(1);
    }
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('unhandledRejection', (reason) =>
    logger.error({ err: reason }, 'Unhandled rejection'),
  );

  await database.ping();
  await app.listen({ host: config.server.host, port: config.server.port });
  if (config.reconciler.enabled) worker.start();
  logger.info(
    { docs: `${config.publicBaseUrl}/docs`, pagsmile: config.pagsmile.baseUrl },
    'PayHub API ready',
  );
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
