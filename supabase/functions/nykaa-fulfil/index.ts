// nykaa-fulfil v1
// Invoices, labels and dispatches Nykaa Fashion's orders (Unicommerce channel NYKAA_FASHION) as soon as Nykaa allows, exactly as
// myntra-fulfil does for Myntra: both run _shared/fulfil-job.ts, where the actions and settings are described. Docs: docs/nykaa-fashion.md.
//
// Schedule: every 5 minutes (pg_cron, migration 068).

import { serve } from 'https://deno.land/std@0.177.0/http/server.ts';
import { FULFIL_MARKETS, fulfilmentJob } from '../_shared/fulfil-job.ts';

const job = fulfilmentJob(FULFIL_MARKETS.nykaa);
serve(job.handle);

// Exported so the simulation test (myntra-fulfil/sweep.test.mjs) can drive a run against a fake Unicommerce.
export const sweep = job.sweep;
