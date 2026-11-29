/**
 * API entry point: validates the environment (refusing to boot in production with simulators/console
 * providers or weak secrets), builds the app, listens on HOST:PORT and starts background jobs.
 * SIGINT / SIGTERM shut down gracefully (jobs, HTTP server, database pool).
 */
import { buildApp } from './app';
import { env } from './config/env';
import { prisma } from './lib/db';
import { startJobs, stopJobs } from './lib/jobs';
import { logger } from './lib/logger';

const app = await buildApp();

try {
  await app.listen({ port: env.PORT, host: env.HOST });
} catch (error) {
  logger.fatal({ err: error }, 'Could not start the API server');
  await prisma.$disconnect().catch(() => undefined);
  process.exit(1);
}

logger.info(
  {
    env: env.NODE_ENV,
    publicApiUrl: env.PUBLIC_API_URL,
    storage: env.STORAGE_DRIVER,
    simulators: { payments: env.paymentSimulator, ai: env.aiSimulator, smsConsole: env.smsConsole, emailConsole: env.emailConsole },
  },
  'Poday Wala API ready',
);
startJobs();

let shuttingDown = false;
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info({ signal }, 'Shutting down');
  const force = setTimeout(() => process.exit(1), 10_000);
  force.unref();
  try {
    await stopJobs();
    await app.close();
    await prisma.$disconnect();
  } catch (error) {
    logger.error({ err: error }, 'Error during shutdown');
  } finally {
    clearTimeout(force);
    process.exit(0);
  }
}

process.once('SIGINT', () => void shutdown('SIGINT'));
process.once('SIGTERM', () => void shutdown('SIGTERM'));
process.on('unhandledRejection', (reason) => {
  logger.error({ err: reason }, 'Unhandled promise rejection');
});
