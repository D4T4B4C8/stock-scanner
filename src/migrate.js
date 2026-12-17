// One-time import of the old Netlify data into Cloudflare KV.
// Driven step by step from /migrate.html (each step = 1 outgoing request, so no subrequest limits).
import { json } from './core.js';

function bytesToB64(buf) {
  const u = new Uint8Array(buf);
  let s = '';
  for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode.apply(null, u.subarray(i, i + 0x8000));
  return btoa(s);
}

export async function handleMigrate(req, data, lists) {
  if (req.method !== 'POST') return json({ ok: false, error: 'POST only' }, 405);
  try {
    if (await data.getText('meta/migrated')) return json({ ok: false, error: 'Migration already finished (locked).' }, 403);

    const b = await req.json();
    let from = String(b.from || '').trim().replace(/\/+$/, '');
    if (!/^https:\/\/[^/\s]+$/.test(from)) return json({ ok: false, error: 'Enter the old site like https://yoursite.netlify.app' }, 400);

    if (b.step === 'state') {
      const cur = (await data.getJSON('state')) || {};
      if (Object.keys(cur.items || {}).length && !b.force)
        return json({ ok: false, error: 'New site already has items. Tick "overwrite" to replace them.' }, 409);

      const r = await fetch(from + '/.netlify/functions/data?t=' + Date.now());
      if (!r.ok) return json({ ok: false, error: 'Old site returned HTTP ' + r.status + ' (is it paused?)' }, 502);
      const st = await r.json();
      if (!st || typeof st.items !== 'object') return json({ ok: false, error: 'Old site data looks wrong' }, 502);
      await data.setJSON('state', { items: st.items, purchase: st.purchase || [], sale: st.sale || [] });

      let nLists = 0;
      try {
        const lr = await fetch(from + '/.netlify/functions/lists?t=' + Date.now());
        if (lr.ok) { const lj = await lr.json(); await lists.setJSON('all', lj.lists || []); nLists = (lj.lists || []).length; }
      } catch (e) {}

      const ids = Object.values(st.items).filter((it) => it.link && it.link.includes('?img=')).map((it) => it.id);
      return json({ ok: true, items: Object.keys(st.items).length, purchase: (st.purchase || []).length, sale: (st.sale || []).length, lists: nLists, ids });
    }

    if (b.step === 'img') {
      const id = String(b.id || '');
      const st = (await data.getJSON('state')) || {};
      const it = (st.items || {})[id];
      if (!it || !it.link || !it.link.startsWith('/')) return json({ ok: false, error: 'No image link for ' + id }, 404);
      if (await data.getText('img/' + id)) return json({ ok: true, skipped: true });
      const r = await fetch(from + it.link);
      if (!r.ok) return json({ ok: false, error: 'Image ' + id + ' HTTP ' + r.status }, 502);
      const ct = r.headers.get('Content-Type') || 'image/jpeg';
      await data.setText('img/' + id, `data:${ct};base64,${bytesToB64(await r.arrayBuffer())}`);
      return json({ ok: true });
    }

    if (b.step === 'done') {
      await data.setText('meta/migrated', new Date().toISOString());
      return json({ ok: true });
    }

    return json({ ok: false, error: 'Unknown step' }, 400);
  } catch (e) {
    return json({ ok: false, error: String(e) }, 500);
  }
}
