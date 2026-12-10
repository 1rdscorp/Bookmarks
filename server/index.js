import http from 'node:http';
import { createApp } from './app.js';
import { purgeExpiredSessions } from './auth.js';
import { loadConfig } from './config.js';
import { openDb } from './db.js';

const config = loadConfig();
const db = openDb(config.dataDir);
const app = createApp({ db, config });

const server = http.createServer(app);
server.requestTimeout = 10 * 60_000; // allow large uploads on slow links

function housekeeping() {
  try {
    purgeExpiredSessions(db);
    app.store.cleanupOrphanFiles();
  } catch (err) {
    console.error('Housekeeping failed:', err);
  }
}
housekeeping();
setInterval(housekeeping, 6 * 3600_000).unref();

server.listen(config.port, config.host, () => {
  console.log(`${config.appName} is running on http://${config.host === '0.0.0.0' ? 'localhost' : config.host}:${config.port}`);
  console.log(`Data directory: ${config.dataDir}`);
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    server.close();
    db.close();
    process.exit(0);
  });
}
