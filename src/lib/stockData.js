// Reads the ERP's month-end stock for the Tally file: the saved month-end snapshots (fabric, cuttings, production, finished) and the month's production records.
import { fabricCostPerPiece } from './fabricCost.js';

const must = ({ data, error }) => { if (error) throw new Error(error.message); return data; };
const num = (v) => Number(v) || 0;
const sum = (list, f) => list.reduce((s, x) => s + num(f(x)), 0);
export const previousMonth = (month) => { const [y, m] = month.split('-').map(Number); return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, '0')}`; };

/** Fabric in kilos (rolls) and metres (thans) with its value, from an inventory snapshot's rows. */
export function fabricCount(rows = []) {
  const of = (format, field) => {
    const list = rows.filter(r => r.format === format);
    return { qty: Math.round(sum(list, r => r[field]) * 1000) / 1000, value: Math.round(sum(list, r => num(r[field]) * num(r.rate)) * 100) / 100 };
  };
  return { knit: of('roll', 'current_weight_kg'), shirt: of('than', 'current_length_m') };
}

export function wipCount(snap) {
  const styles = Object.values(snap.style_breakdown || {});
  return {
    cutting: { qty: sum(styles, s => s.cuttings_qty), value: num(snap.cuttings_wip) },
    inprod: { qty: sum(styles, s => s.production_qty), value: num(snap.production_wip) },
  };
}

/** Finished pieces: the saved listed count, plus the pieces made and not listed yet. `unlisted` = [{ total_pcs, total_value }]. */
export function finishedCount(snap, unlisted = []) {
  const listed = snap.style_breakdown || [];
  return { listed: sum(listed, s => s.total_pcs), qty: sum(listed, s => s.total_pcs) + sum(unlisted, s => s.total_pcs), value: num(snap.total_value) + sum(unlisted, s => s.total_value) };
}

// The pieces not listed yet at a month end: saved on the snapshot from December 2026; worked out (and valued at today's costing) for the months before.
async function unlistedAt(supabase, snap, costs) {
  if (Array.isArray(snap.unlisted_breakdown)) return snap.unlisted_breakdown;
  const rows = must(await supabase.rpc('unlisted_finished_stock', { p_date: snap.snapshot_date }));
  return rows.map(r => {
    const cost = (snap.style_breakdown || []).find(s => s.style_code === r.style_code)?.fabric_cost_per_pc ?? costs(r.style_code) ?? 0;
    return { style_code: r.style_code, total_pcs: num(r.pcs), total_value: num(r.pcs) * num(cost) };
  });
}

async function countAt(supabase, month, start, costs) {
  const one = async (table) => must(await supabase.from(table).select('*').eq('month', month).maybeSingle());
  const [inv, wip, fin] = [await one('inventory_snapshots'), await one('wip_snapshots'), await one('shopify_stock_snapshots')];
  const missing = [[inv, 'fabric'], [wip, 'work in progress'], [fin, 'finished stock']].filter(([s]) => !s).map(([, n]) => `no ${n} snapshot for ${month}`);
  if (missing.length) return { missing };
  // Before the books start, Tally holds what was saved then: the listed pieces only.
  const unlisted = month < start.slice(0, 7) ? [] : await unlistedAt(supabase, fin, costs);
  return { missing, count: { ...fabricCount(inv.snapshot_data), ...wipCount(wip), dress: finishedCount(fin, unlisted) } };
}

/** { opening, closing, made, missing } for tallyStock.buildStock. */
export async function fetchStock(supabase, { month, from, next, start }) {
  const costings = must(await supabase.from('costings').select('style_code, fabric_cost_override, fabric_lines:costing_fabric_lines(fabric_type_id, avg_meters)'));
  const fabricTypes = must(await supabase.from('fabric_types').select('id, format, supplier_rates:fabric_type_supplier_rates(cost_per_kg, chadti, cost_per_m)'));
  const costs = (style) => fabricCostPerPiece(style, costings, fabricTypes);
  const opening = await countAt(supabase, previousMonth(month), start, costs);
  const closing = await countAt(supabase, month, start, costs);
  const cuts = must(await supabase.from('run_entries').select('id, usage:run_entry_usage(weight_used_kg, length_used_m), added:run_entry_pieces_added(qty)').gte('date', from).lt('date', next).limit(1000));
  const issued = must(await supabase.from('production_batches').select('total_issued').gte('issued_date', from).lt('issued_date', next).limit(1000));
  const done = must(await supabase.from('production_batches').select('completed_qty').eq('status', 'completed').gte('completed_date', from).lt('completed_date', next).limit(1000));
  const usage = cuts.flatMap(c => c.usage || []);
  return {
    firstMonth: month === start.slice(0, 7),
    opening: opening.count, closing: closing.count, missing: [...opening.missing, ...closing.missing],
    made: { usedKg: sum(usage, u => u.weight_used_kg), usedM: sum(usage, u => u.length_used_m), cut: sum(cuts.flatMap(c => c.added || []), a => a.qty), issued: sum(issued, b => b.total_issued), completed: sum(done, b => b.completed_qty) },
  };
}
