// Cloudflare Worker entry: serves /api/* from KV, everything else from ./public
import { handleData, handleLists, json } from './core.js';
import { handleMigrate } from './migrate.js';

const kvStore = (kv, prefix = '') => ({
  getJSON: (k) => kv.get(prefix + k, 'json'),
  setJSON: (k, v) => kv.put(prefix + k, JSON.stringify(v)),
  getText: (k) => kv.get(prefix + k, 'text'),
  setText: (k, v) => kv.put(prefix + k, v),
  del: (k) => kv.delete(prefix + k),
});

export default {
  async fetch(req, env) {
    const { pathname: p } = new URL(req.url);
    if (!env.STOCK) return json({ ok: false, error: 'KV namespace STOCK is not bound (see README)' }, 500);

    const data = kvStore(env.STOCK, '');
    const lists = kvStore(env.STOCK, 'leftlists/');

    // old Netlify paths are accepted too, so previously saved image links keep working
    if (p === '/api/data' || p === '/.netlify/functions/data') return handleData(req, data);
    if (p === '/api/lists' || p === '/.netlify/functions/lists') return handleLists(req, lists);
    if (p === '/api/migrate') return handleMigrate(req, data, lists);

    return env.ASSETS.fetch(req);
  },
};
