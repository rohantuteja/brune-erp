// Fabric cost of one piece of a style (the value Shopify Stock Value and Tally's finished stock carry), or null when it has no costing.
// `costings` carry `fabric_lines`, `fabricTypes` carry `format` and `supplier_rates`.
export function fabricCostPerPiece(styleCode, costings, fabricTypes) {
  const costing = (costings || []).find(c => (c.style_code || '').toUpperCase() === (styleCode || '').toUpperCase());
  if (!costing) return null;
  if (costing.fabric_cost_override != null) return parseFloat(costing.fabric_cost_override);
  return (costing.fabric_lines || []).reduce((sum, line) => {
    const ft = fabricTypes.find(f => f.id === line.fabric_type_id);
    if (!ft?.supplier_rates?.length) return sum;
    const rates = ft.supplier_rates.map(r => (ft.format === 'roll' && r.cost_per_kg && r.chadti > 0 ? r.cost_per_kg / r.chadti : r.cost_per_m || 0)).filter(Boolean);
    return rates.length ? sum + Math.max(...rates) * (parseFloat(line.avg_meters) || 0) : sum;
  }, 0);
}
