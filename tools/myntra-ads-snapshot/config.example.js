// Copy this file to config.js (git-ignored) and paste the ERP's ingest key into ingestKey. Settings for the Myntra Ads snapshot extension.
self.SNAPSHOT_CONFIG = {
  supabaseUrl: 'https://nexhqmdplnxqypjydslg.supabase.co',
  publishableKey: 'sb_publishable_DYytx2mT1NxjHxzW2IJhTw_kDt1gxn-',
  ingestKey: 'PASTE_INGEST_KEY_HERE',
  adAccountId: 'AA278433',
  businessAccountId: 'BA278432',
  portalUrl: 'https://advertising.myntra.com/ad-user/home?bAccountId=BA278432&aAccountId=AA278433',
  everyMinutes: 10,
  source: 'windows-chrome',
  maxBuffered: 300,
};
