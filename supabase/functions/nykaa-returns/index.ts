// nykaa-returns v1: receives Nykaa Fashion's returns (Unicommerce channel NYKAA_FASHION) in Unicommerce once the parcel is back with us.
// The job, its actions and settings: _shared/returns-job.ts. Docs: docs/nykaa-fashion.md. Schedule: migration 069.

import { serve } from 'https://deno.land/std@0.177.0/http/server.ts';
import { RETURNS_MARKETS, returnsJob } from '../_shared/returns-job.ts';

const job = returnsJob(RETURNS_MARKETS.nykaa);
serve(job.handle);

// Exported so the simulation test (myntra-returns/sweep.test.mjs) can drive a run against a fake Unicommerce.
export const sweep = job.sweep;
