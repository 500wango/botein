import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getConfig, validateProductionConfig } from './config.ts';
import { ensureSchemaAndSeed } from './db/migrate.ts';
import { closePool, getPool } from './db/pool.ts';
import { closeBrowserFetcher } from './lib/browser-fetch.ts';
import { handleApiRequest, serveStaticWeb } from './routes/api.ts';
import { startRadarScheduler } from './services/radar.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DIST_WEB_DIR = path.resolve(__dirname, '../dist/web');

async function main() {
  validateProductionConfig();
  const cfg = getConfig();
  const pool = getPool();
  const { workspaceId } = await ensureSchemaAndSeed(pool);

  // Clean up zombie RUNNING sync runs left over from a previous crash/restart
  const reaped = await pool.query(
    `UPDATE source_sync_runs
     SET status = 'FAILED',
         finished_at = NOW(),
         error_message = CASE WHEN error_message <> '' THEN error_message ELSE '服务重启导致任务中断，请重新触发同步' END
     WHERE status = 'RUNNING'`,
  );
  if ((reaped.rowCount || 0) > 0) {
    console.warn(`[botein-v2] Marked ${reaped.rowCount} interrupted sync run(s) as FAILED on startup`);
  }

  const stopRadar = startRadarScheduler(pool);

  const server = http.createServer(async (req, res) => {
    try {
      const handled = await handleApiRequest(pool, workspaceId, req, res);
      if (!handled) {
        await serveStaticWeb(DIST_WEB_DIR, req, res);
      }
    } catch (err) {
      console.error('[botein-v2] Unhandled request error:', err);
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: '服务端内部错误' }));
      } else if (!res.writableEnded) {
        res.end();
      }
    }
  });

  server.requestTimeout = 180_000;
  server.headersTimeout = 60_000;

  server.listen(cfg.port, cfg.host, () => {
    console.log(`[botein-v2] Server listening on http://${cfg.host}:${cfg.port} (workspace=${workspaceId}, env=${process.env.NODE_ENV || 'development'})`);
  });

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[botein-v2] Received ${signal}, shutting down gracefully...`);
    const forceTimer = setTimeout(() => {
      console.error('[botein-v2] Forced exit after shutdown timeout');
      process.exit(1);
    }, 10_000);
    forceTimer.unref?.();

    stopRadar();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await closeBrowserFetcher().catch(() => undefined);
    await closePool().catch(() => undefined);
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('unhandledRejection', (reason) => {
    console.error('[botein-v2] Unhandled promise rejection:', reason);
  });
  process.on('uncaughtException', (err) => {
    console.error('[botein-v2] Uncaught exception:', err);
    void shutdown('uncaughtException');
  });
}

main().catch((err) => {
  console.error('[botein-v2] Fatal startup error:', err);
  process.exit(1);
});
