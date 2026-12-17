# Stock Scanner

Ek hi code, do hosting: **Cloudflare (main)** aur **Netlify (optional)**.

```
public/            -> website (index.html, index2.html, migrate.html)
src/core.js        -> backend logic (shared, dono jagah same)
src/worker.js      -> Cloudflare entry (data KV mein)
src/blobs-adapter.js + netlify/functions/ -> Netlify entry (data Blobs mein)
tools/             -> barcode_sheets.py (website ka hissa nahi)
```

Front-end hamesha `/api/data` aur `/api/lists` call karta hai. Backend change karna ho to sirf `src/core.js` edit karo.

## Cloudflare setup (ek baar)
1. Dashboard -> Storage & databases -> KV -> Create namespace (naam: `stock-scanner-data`), ID copy karo.
2. `wrangler.toml` mein `PASTE_KV_NAMESPACE_ID_HERE` ki jagah ID paste karo.
3. `git push` karo. Cloudflare khud deploy karega (build command khali, deploy command `npx wrangler deploy`).

## Purana Netlify data lana (ek baar)
Naya link kholo: `https://<tumhari-site>.workers.dev/migrate.html`, purani Netlify site ka address daalo, Start dabao.
Import ke baad `public/migrate.html` delete kar sakte ho.

## Netlify credits bachane ke liye
`netlify.toml` mein `ignore = "exit 0"` uncomment karo (auto build band). Netlify pe data alag rehta hai (Blobs), Cloudflare ka data alag (KV): dono par ek jaisa data nahi dikhega, ek hi ko main use karo.

## Cloudflare free limits
KV: 1,000 writes/din (har scan/sale = 1 write), 100,000 reads/din.
