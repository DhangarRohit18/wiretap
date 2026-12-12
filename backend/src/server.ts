import http from 'node:http';
import path from 'node:path';
import { createApp } from './app.ts';
import { WireTapStore } from './db.ts';
import { WireTapWsHub } from './wsHub.ts';

const PORT = Number(process.env.PORT ?? 4000);
const DB_PATH =
  process.env.DB_PATH ?? path.resolve(process.cwd(), 'data', 'wiretap.db');

const store = new WireTapStore(DB_PATH);
store.seedIfEmpty();

let wsHub: WireTapWsHub | null = null;
const app = createApp({
  store,
  getWsHub: () => wsHub,
});

const server = http.createServer(app);
wsHub = new WireTapWsHub(server);

server.listen(PORT, () => {
  console.log(`WireTap backend listening on http://localhost:${PORT}`);
  console.log(`SQLite store initialized at ${DB_PATH}`);
});

async function shutdown(signal: string): Promise<void> {
  console.log(`Received ${signal}, shutting down WireTap backend...`);
  if (wsHub) {
    await wsHub.close();
  }
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
  });
  store.close();
  process.exit(0);
}

process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
