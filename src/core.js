// Shared backend logic. Runs on BOTH Cloudflare (KV) and Netlify (Blobs).
// A "store" is any object with: getJSON(k) setJSON(k,v) getText(k) setText(k,v) del(k)
//
// GET  /api/data            -> { items, purchase, sale }
// GET  /api/data?img=101    -> uploaded image of item 101
// POST /api/data            -> { action: create | move | set_qty | rename_id | delete_item | delete_log, ... }
// GET/POST /api/lists       -> "Left Over IDs" lists

const HDR = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' };
export const json = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: HDR });

export const imgUrl = (id) => `/api/data?img=${encodeURIComponent(id)}&v=${Date.now()}`;

function b64ToBytes(b64) {
  const bin = atob(b64);
  const u = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
  return u;
}

async function getState(store) {
  const st = (await store.getJSON('state')) || {};
  return {
    items: st.items || {},
    purchase: Array.isArray(st.purchase) ? st.purchase : [],
    sale: Array.isArray(st.sale) ? st.sale : [],
  };
}

export async function handleData(req, store) {
  const url = new URL(req.url);

  if (req.method === 'GET') {
    try {
      const img = url.searchParams.get('img');
      if (img) {
        const d = await store.getText('img/' + img);
        const m = d && d.match(/^data:(.+?);base64,(.+)$/);
        if (!m) return new Response('Not found', { status: 404 });
        return new Response(b64ToBytes(m[2]), {
          headers: { 'Content-Type': m[1], 'Cache-Control': 'public, max-age=31536000' },
        });
      }
      return json(await getState(store));
    } catch (e) {
      return json({ ok: false, error: String(e) }, 500);
    }
  }

  if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });

  try {
    const b = await req.json();
    const state = await getState(store);
    const id = String(b.id || '').trim();

    if (b.action === 'create') {
      if (!id || !b.name || !b.price) return json({ ok: false, error: 'ID, name and price are required' }, 400);
      const old = state.items[id];
      let link = String(b.link || '');
      if (b.image) {
        await store.setText('img/' + id, b.image);
        link = imgUrl(id);
      } else if (!link && old) link = old.link;
      state.items[id] = { id, name: String(b.name), price: String(b.price), link, qty: old ? old.qty : 1 }; // new items start with qty 1
      await store.setJSON('state', state);
      return json({ ok: true, state, item: state.items[id] });
    }

    if (b.action === 'move') {
      const type = b.type === 'sale' ? 'sale' : 'purchase';
      const it = state.items[id];
      if (!it) return json({ ok: false, error: `ID ${id} not found` }, 404);
      if (type === 'sale' && it.qty <= 0) return json({ ok: false, error: `ID ${id} is out of stock` }, 409);
      it.qty += type === 'purchase' ? 1 : -1;
      state[type].unshift({ id, name: it.name, price: it.price, qty: type === 'purchase' ? 1 : -1, date: new Date().toISOString() });
      await store.setJSON('state', state);
      return json({ ok: true, state, item: it });
    }

    if (b.action === 'set_qty') {
      const qty = Number(b.qty);
      const it = state.items[id];
      if (!it) return json({ ok: false, error: `ID ${id} not found` }, 404);
      if (!Number.isInteger(qty) || qty < 0) return json({ ok: false, error: 'Quantity must be a whole number (0 or more)' }, 400);
      it.qty = qty;
      await store.setJSON('state', state);
      return json({ ok: true, state, item: it });
    }

    if (b.action === 'rename_id') {
      const newId = String(b.newId || '').trim();
      const it = state.items[id];
      if (!it) return json({ ok: false, error: `ID ${id} not found` }, 404);
      if (!newId || newId.length > 50) return json({ ok: false, error: 'New ID is required (max 50 characters)' }, 400);
      if (newId === id) return json({ ok: true, state, item: it });
      if (state.items[newId]) return json({ ok: false, error: `ID ${newId} already exists` }, 409);
      const img = await store.getText('img/' + id);
      let link = it.link;
      if (img) {
        await store.setText('img/' + newId, img);
        try { await store.del('img/' + id); } catch (e) {}
        link = imgUrl(newId);
      }
      delete state.items[id];
      state.items[newId] = { ...it, id: newId, link };
      for (const t of ['purchase', 'sale']) {
        state[t] = state[t].map((l) => (l.id === id ? { ...l, id: newId } : l));
      }
      await store.setJSON('state', state);
      return json({ ok: true, state, item: state.items[newId] });
    }

    if (b.action === 'set_images') {
      // Replace the image of existing items only (used by "Bulk update"). One state write per batch.
      const done = [], missing = [];
      for (const e of Array.isArray(b.images) ? b.images : []) {
        const eid = String((e && e.id) || '').trim();
        const it = state.items[eid];
        if (!it || typeof e.image !== 'string' || !e.image.startsWith('data:image/')) { missing.push(eid); continue; }
        await store.setText('img/' + eid, e.image);
        it.link = imgUrl(eid);
        done.push(eid);
      }
      if (done.length) await store.setJSON('state', state);
      return json({ ok: true, done, missing, state });
    }

    if (b.action === 'create_many') {
      // Batch create (used by "Quick bulk create"): images first, then ONE state write for the whole batch.
      const done = [], exists = [], failed = [];
      for (const e of Array.isArray(b.items) ? b.items : []) {
        const eid = String((e && e.id) || '').trim();
        if (!eid || !e.name || !e.price) { failed.push({ id: eid, error: 'ID, name and price are required' }); continue; }
        const old = state.items[eid];
        if (b.onlyNew && old) { exists.push(eid); continue; }
        let link = old ? old.link : '';
        if (typeof e.image === 'string' && e.image) { await store.setText('img/' + eid, e.image); link = imgUrl(eid); }
        state.items[eid] = { id: eid, name: String(e.name), price: String(e.price), link, qty: old ? old.qty : 1 };
        done.push(eid);
      }
      if (done.length) await store.setJSON('state', state);
      return json({ ok: true, done, exists, failed, state });
    }

    if (b.action === 'delete_items') {
      const deleted = [], missing = [];
      for (const raw of Array.isArray(b.ids) ? b.ids : []) {
        const eid = String(raw).trim();
        if (!state.items[eid]) { missing.push(eid); continue; }
        delete state.items[eid];
        deleted.push(eid);
      }
      if (deleted.length) await store.setJSON('state', state);
      for (const eid of deleted) { try { await store.del('img/' + eid); } catch (e) {} }
      return json({ ok: true, deleted, missing, state });
    }

    if (b.action === 'delete_item') {
      if (!state.items[id]) return json({ ok: false, error: 'Item not found' }, 404);
      delete state.items[id];
      try { await store.del('img/' + id); } catch (e) {}
      await store.setJSON('state', state);
      return json({ ok: true, state });
    }

    if (b.action === 'delete_log') {
      const type = b.type === 'sale' ? 'sale' : 'purchase';
      const i = state[type].findIndex((l) => l.date === b.date && l.id === String(b.id));
      if (i < 0) return json({ ok: false, error: 'Entry not found' }, 404);
      const [l] = state[type].splice(i, 1);
      if (state.items[l.id]) state.items[l.id].qty = Math.max(0, state.items[l.id].qty - l.qty);
      await store.setJSON('state', state);
      return json({ ok: true, state });
    }

    return json({ ok: false, error: 'Unknown action' }, 400);
  } catch (err) {
    return json({ ok: false, error: String(err) }, 400);
  }
}

// ---- "Left Over IDs" lists ----
const dedupe = (arr) => {
  const seen = new Set();
  return arr.filter((l) => {
    const k = String(l.name).trim().toLowerCase() + '|' + l.start + '|' + l.end;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
};

export async function handleLists(req, store) {
  const load = async () => {
    const raw = (await store.getJSON('all')) || [];
    const clean = dedupe(raw);
    if (clean.length !== raw.length) await store.setJSON('all', clean);
    return clean;
  };
  try {
    if (req.method === 'GET') return json({ ok: true, lists: await load() });
    if (req.method !== 'POST') return json({ ok: false, error: 'Method not allowed' }, 405);

    const b = await req.json();
    let lists = await load();
    const valid = (l) => l && l.name && Number.isFinite(l.start) && Number.isFinite(l.end);

    if (b.action === 'add') {
      const l = b.list || {};
      if (!valid(l) || l.start > l.end) return json({ ok: false, error: 'Invalid list' }, 400);
      lists = lists.filter((x) => x.id !== l.id);
      lists.push({ id: l.id, name: String(l.name), start: l.start, end: l.end });
    } else if (b.action === 'merge') {
      const have = new Set(lists.map((x) => x.id));
      for (const l of b.lists || []) {
        if (valid(l) && !have.has(l.id)) {
          lists.push({ id: l.id, name: String(l.name), start: l.start, end: l.end });
          have.add(l.id);
        }
      }
    } else if (b.action === 'delete') {
      lists = lists.filter((x) => x.id !== b.id);
    } else return json({ ok: false, error: 'Unknown action' }, 400);

    lists = dedupe(lists);
    await store.setJSON('all', lists);
    return json({ ok: true, lists });
  } catch (e) {
    return json({ ok: false, error: e.message || 'Server error' }, 500);
  }
}
