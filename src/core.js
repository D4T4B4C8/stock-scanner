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

// ---- item names: only AD, POLKI or KUNDAN (any letter case), always stored in capitals ----
const NAMES = { AD: 'AD', POLKI: 'POLKI', KUNDAN: 'KUNDAN' };
export const canonName = (n) => NAMES[String(n == null ? '' : n).trim().toUpperCase()] || '';
const NAME_ERR = 'Name must be AD, POLKI or KUNDAN';

// ---- purchase / sale history: unlimited ----
// The newest month lives inside "state" (one write per scan). When a new month starts, older entries are
// moved into their own key  log/<type>/<YYYY-MM>  so "state" never grows without limit
// (Cloudflare free plan allows only ~10 ms CPU per request).
const TYPES = ['purchase', 'sale'];
const IST_MS = 330 * 60 * 1000; // months are counted in Indian time (UTC+5:30)
const monthOf = (iso) => new Date(new Date(iso).getTime() + IST_MS).toISOString().slice(0, 7);
const logKey = (t, m) => `log/${t}/${m}`;

async function getState(store) {
  const st = (await store.getJSON('state')) || {};
  const lm = st.logMonths || {};
  return {
    items: st.items || {},
    purchase: Array.isArray(st.purchase) ? st.purchase : [],
    sale: Array.isArray(st.sale) ? st.sale : [],
    logMonths: {
      purchase: Array.isArray(lm.purchase) ? lm.purchase : [],
      sale: Array.isArray(lm.sale) ? lm.sale : [],
    },
  };
}
const save = (store, state) => store.setJSON('state', state);

// what the browser gets: items + which months have history (the history itself is fetched on demand)
function pub(state) {
  const cur = monthOf(new Date().toISOString());
  const months = {};
  for (const t of TYPES) {
    const set = new Set(state.logMonths[t]);
    const l = state[t];
    if (l.length) {
      const a = monthOf(l[0].date), b = monthOf(l[l.length - 1].date);
      if (a === b) set.add(a);
      else for (const e of l) set.add(monthOf(e.date));
    }
    set.add(cur);
    months[t] = [...set].sort().reverse();
  }
  return { items: state.items, months };
}

function mergeLogs(a, b) {
  const seen = new Set();
  const out = [];
  for (const e of a.concat(b)) {
    const k = e.date + '|' + e.id + '|' + e.qty;
    if (!seen.has(k)) { seen.add(k); out.push(e); }
  }
  return out.sort((x, y) => (x.date < y.date ? 1 : x.date > y.date ? -1 : 0));
}

async function readMonth(store, state, type, month) {
  const fromState = state[type].filter((l) => monthOf(l.date) === month);
  if (!state.logMonths[type].includes(month)) return fromState;
  const arch = (await store.getJSON(logKey(type, month))) || [];
  return mergeLogs(fromState, arch);
}

// move entries of finished months out of "state" into their own keys
async function rollover(store, state) {
  const cur = monthOf(new Date().toISOString());
  for (const t of TYPES) {
    const list = state[t];
    if (!list.length || monthOf(list[list.length - 1].date) === cur) continue; // oldest entry is already this month
    const keep = [], by = {};
    for (const l of list) {
      const m = monthOf(l.date);
      if (m === cur) keep.push(l); else (by[m] = by[m] || []).push(l);
    }
    for (const [m, arr] of Object.entries(by)) {
      const old = (await store.getJSON(logKey(t, m))) || [];
      await store.setJSON(logKey(t, m), mergeLogs(arr, old));
      if (!state.logMonths[t].includes(m)) state.logMonths[t].push(m);
    }
    state[t] = keep;
  }
}

export async function handleData(req, store) {
  const url = new URL(req.url);

  if (req.method === 'GET') {
    try {
      const lg = url.searchParams.get('log');
      if (lg) {
        if (!TYPES.includes(lg)) return json({ ok: false, error: 'Unknown log type' }, 400);
        const month = url.searchParams.get('month') || monthOf(new Date().toISOString());
        const state = await getState(store);
        return json({ ok: true, type: lg, month, entries: await readMonth(store, state, lg, month) });
      }
      const img = url.searchParams.get('img');
      if (img) {
        const d = await store.getText('img/' + img);
        const m = d && d.match(/^data:(.+?);base64,(.+)$/);
        if (!m) return new Response('Not found', { status: 404 });
        return new Response(b64ToBytes(m[2]), {
          headers: { 'Content-Type': m[1], 'Cache-Control': 'public, max-age=31536000' },
        });
      }
      return json(pub(await getState(store)));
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
      const rawName = String(b.name).trim();
      let name;
      if (old && rawName === old.name) name = old.name; // untouched older name is allowed to stay
      else {
        name = canonName(rawName);
        if (!name) return json({ ok: false, error: NAME_ERR }, 400);
      }
      let link = String(b.link || '');
      if (b.image) {
        await store.setText('img/' + id, b.image);
        link = imgUrl(id);
      } else if (!link && old) link = old.link;
      state.items[id] = { id, name, price: String(b.price), link, qty: old ? old.qty : 1 }; // new items start with qty 1
      await save(store, state);
      return json({ ok: true, state: pub(state), item: state.items[id] });
    }

    if (b.action === 'create_many') {
      // Batch create (used by "Quick bulk create"): images first, then ONE state write for the whole batch.
      const done = [], exists = [], failed = [];
      for (const e of Array.isArray(b.items) ? b.items : []) {
        const eid = String((e && e.id) || '').trim();
        if (!eid || !e.name || !e.price) { failed.push({ id: eid, error: 'ID, name and price are required' }); continue; }
        const old = state.items[eid];
        if (b.onlyNew && old) { exists.push(eid); continue; }
        const rawName = String(e.name).trim();
        let name;
        if (old && rawName === old.name) name = old.name;
        else { name = canonName(rawName); if (!name) { failed.push({ id: eid, error: NAME_ERR }); continue; } }
        let link = old ? old.link : '';
        if (typeof e.image === 'string' && e.image) { await store.setText('img/' + eid, e.image); link = imgUrl(eid); }
        state.items[eid] = { id: eid, name, price: String(e.price), link, qty: old ? old.qty : 1 };
        done.push(eid);
      }
      if (done.length) await save(store, state);
      return json({ ok: true, done, exists, failed, state: pub(state) });
    }

    if (b.action === 'update_items') {
      // Bulk details update: set ONE field (name / price / qty) on many IDs, one state write.
      const field = String(b.field || '');
      let value = b.value;
      if (field === 'name') {
        value = canonName(value);
        if (!value) return json({ ok: false, error: NAME_ERR }, 400);
      } else if (field === 'price') {
        const raw = String(value == null ? '' : value).trim();
        if (raw === '' || !Number.isFinite(Number(raw)) || Number(raw) < 0) return json({ ok: false, error: 'Price must be a number (0 or more)' }, 400);
        value = raw;
      } else if (field === 'qty') {
        const n = Number(value);
        if (value === '' || value == null || !Number.isInteger(n) || n < 0) return json({ ok: false, error: 'Quantity must be a whole number (0 or more)' }, 400);
        value = n;
      } else return json({ ok: false, error: 'Unknown field' }, 400);
      const updated = [], missing = [];
      for (const raw of Array.isArray(b.ids) ? b.ids : []) {
        const eid = String(raw).trim();
        const it = state.items[eid];
        if (!it) { missing.push(eid); continue; }
        it[field] = value;
        updated.push(eid);
      }
      if (updated.length) await save(store, state);
      return json({ ok: true, updated, missing, state: pub(state) });
    }

    if (b.action === 'move') {
      const type = b.type === 'sale' ? 'sale' : 'purchase';
      const it = state.items[id];
      if (!it) return json({ ok: false, error: `ID ${id} not found` }, 404);
      if (type === 'sale' && it.qty <= 0) return json({ ok: false, error: `ID ${id} is out of stock` }, 409);
      await rollover(store, state);
      it.qty += type === 'purchase' ? 1 : -1;
      const entry = { id, name: it.name, price: it.price, qty: type === 'purchase' ? 1 : -1, date: new Date().toISOString() };
      state[type].unshift(entry);
      await save(store, state);
      return json({ ok: true, state: pub(state), item: it, entry });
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
      if (done.length) await save(store, state);
      return json({ ok: true, done, missing, state: pub(state) });
    }

    if (b.action === 'set_qty') {
      const qty = Number(b.qty);
      const it = state.items[id];
      if (!it) return json({ ok: false, error: `ID ${id} not found` }, 404);
      if (!Number.isInteger(qty) || qty < 0) return json({ ok: false, error: 'Quantity must be a whole number (0 or more)' }, 400);
      it.qty = qty;
      await save(store, state);
      return json({ ok: true, state: pub(state), item: it });
    }

    if (b.action === 'rename_id') {
      const newId = String(b.newId || '').trim();
      const it = state.items[id];
      if (!it) return json({ ok: false, error: `ID ${id} not found` }, 404);
      if (!newId || newId.length > 50) return json({ ok: false, error: 'New ID is required (max 50 characters)' }, 400);
      if (newId === id) return json({ ok: true, state: pub(state), item: it });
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
      for (const t of TYPES) {
        state[t] = state[t].map((l) => (l.id === id ? { ...l, id: newId } : l));
        for (const m of state.logMonths[t]) { // older months: only rewrite the ones that mention this ID
          const arr = await store.getJSON(logKey(t, m));
          if (arr && arr.some((l) => l.id === id)) await store.setJSON(logKey(t, m), arr.map((l) => (l.id === id ? { ...l, id: newId } : l)));
        }
      }
      await save(store, state);
      return json({ ok: true, state: pub(state), item: state.items[newId] });
    }

    if (b.action === 'delete_item') {
      if (!state.items[id]) return json({ ok: false, error: 'Item not found' }, 404);
      delete state.items[id];
      try { await store.del('img/' + id); } catch (e) {}
      await save(store, state);
      return json({ ok: true, state: pub(state) });
    }

    if (b.action === 'delete_items') {
      const deleted = [], missing = [];
      for (const raw of Array.isArray(b.ids) ? b.ids : []) {
        const eid = String(raw).trim();
        if (!state.items[eid]) { missing.push(eid); continue; }
        delete state.items[eid];
        deleted.push(eid);
      }
      if (deleted.length) await save(store, state);
      for (const eid of deleted) { try { await store.del('img/' + eid); } catch (e) {} }
      return json({ ok: true, deleted, missing, state: pub(state) });
    }

    if (b.action === 'delete_log') {
      const type = b.type === 'sale' ? 'sale' : 'purchase';
      const i = state[type].findIndex((l) => l.date === b.date && l.id === String(b.id));
      if (i < 0) return json({ ok: false, error: 'Entry not found' }, 404);
      const [l] = state[type].splice(i, 1);
      if (state.items[l.id]) state.items[l.id].qty = Math.max(0, state.items[l.id].qty - l.qty);
      await save(store, state);
      return json({ ok: true, state: pub(state) });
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
