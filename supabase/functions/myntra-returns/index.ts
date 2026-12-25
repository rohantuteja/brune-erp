// myntra-returns v4: receives Myntra's returns (Unicommerce channel MYNTRAPPMP) in Unicommerce once the parcel is back with us.
// The job, its actions and settings: _shared/returns-job.ts. Docs: docs/myntra-returns.md.

import { serve } from 'https://deno.land/std@0.177.0/http/server.ts';
import { RETURNS_MARKETS, returnsJob } from '../_shared/returns-job.ts';

const job = returnsJob(RETURNS_MARKETS.myntra);
serve(job.handle);

// Exported so the simulation test (myntra-returns/sweep.test.mjs) can drive a run against a fake Unicommerce.
export const sweep = job.sweep;
