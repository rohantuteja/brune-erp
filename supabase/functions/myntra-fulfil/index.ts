// myntra-fulfil v7
// Invoices, labels and dispatches Myntra's orders (Unicommerce channel MYNTRAPPMP) as soon as Myntra allows. The whole job, its
// actions and its settings are in _shared/fulfil-job.ts; nykaa-fulfil runs the same code on Nykaa's orders. Docs: docs/myntra-fulfilment.md.
//
// Schedule: every 5 minutes (pg_cron, migration 037).

import { serve } from 'https://deno.land/std@0.177.0/http/server.ts';
import { FULFIL_MARKETS, fulfilmentJob } from '../_shared/fulfil-job.ts';

const job = fulfilmentJob(FULFIL_MARKETS.myntra);
serve(job.handle);

// Exported so the simulation test (sweep.test.mjs) can drive a run against a fake Unicommerce.
export const sweep = job.sweep;
