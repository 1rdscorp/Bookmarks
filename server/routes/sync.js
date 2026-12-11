import { HttpError, readJson } from '../util.js';

/** Sync settings for the desktop app (see server/sync.js). */
export function registerSyncRoutes(router, { sync, changes }) {
  const owner = (ctx) => {
    if (ctx.user.id !== sync.userId) throw new HttpError(403, 'Sync belongs to another account');
  };

  router.get('/api/sync', (ctx) => {
    owner(ctx);
    // `changes` counts edits made on this computer (in any window), `revision`
    // changes that arrived from other computers.
    return { ...sync.status(), changes: changes.revision };
  });

  router.post('/api/sync/inspect', async (ctx) => {
    owner(ctx);
    const body = await readJson(ctx.req);
    return sync.inspect(body.folder);
  });

  router.post('/api/sync/enable', async (ctx) => {
    owner(ctx);
    const body = await readJson(ctx.req);
    return sync.enable(body.folder, body.mode || null);
  });

  router.post('/api/sync/disable', (ctx) => {
    owner(ctx);
    return sync.disable();
  });

  router.post('/api/sync/run', (ctx) => {
    owner(ctx);
    sync.runOnce();
    return sync.status();
  });
}
