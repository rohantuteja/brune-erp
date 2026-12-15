# Brune Myntra Ads snapshot (Chrome extension)

Every 10 minutes it reads the live spend of each Myntra Ads campaign and ad group from the signed-in portal and sends it to the Brune ERP.
It runs on the always-on Windows PC. Design, database, install steps and operation: [`docs/myntra-ads-snapshots.md`](../../docs/myntra-ads-snapshots.md).

- `manifest.json`, `background.js`: the extension (Manifest V3 service worker).
- `config.example.js`: copy to `config.js` (git-ignored) and paste the ERP's ingest key into `ingestKey`. Never commit `config.js`.
- `background.test.mjs`: `node --test tools/myntra-ads-snapshot/background.test.mjs`.
