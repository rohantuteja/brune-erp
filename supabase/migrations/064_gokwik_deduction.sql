-- 064_gokwik_deduction.sql
--
-- GoKwik takes its own invoices out of a payout. Its settlement report says so in the "gokwik Deduction" column, while the "Credit" column stays the
-- payment's net, so a payout with a deduction reached the bank short of the report's total and was never matched to its bank credit (October and
-- November 2026). The importer now keeps the column and the matcher compares what reached the bank: credit less deduction.
-- The order ledger is unchanged (it books the payments in full; the Tally file books the shortfall against GoKwik's bills).
-- Rows already stored have 0 until their report is uploaded again (an upload updates the stored payments).

ALTER TABLE public.gokwik_payments ADD COLUMN IF NOT EXISTS deduction numeric(14,2) NOT NULL DEFAULT 0;
