// "Made, not listed yet" on Analytics → Shopify Stock Value: finished pieces
// whose product is not live on Shopify (rows of unlisted_finished_stock()).

// costFor(styleCode) → fabric cost per piece, or null when the style has no costing.
export function unlistedStats(rows, costFor) {
  const styles = (rows || []).map(r => {
    const pcs = Number(r.pcs) || 0;
    const cost = costFor(r.style_code);
    return { style_code: r.style_code, pcs, cost, value: cost == null ? null : pcs * cost };
  }).filter(r => r.pcs > 0);
  styles.sort((a, b) => (b.value ?? 0) - (a.value ?? 0) || b.pcs - a.pcs);
  return {
    styles,
    pcs: styles.reduce((s, r) => s + r.pcs, 0),
    value: styles.reduce((s, r) => s + (r.value ?? 0), 0),
    uncosted: styles.filter(r => r.cost == null).length,
  };
}

// The unlisted part of a saved month, or null for months saved before it was kept.
export function snapshotUnlisted(snap) {
  if (!Array.isArray(snap?.unlisted_breakdown)) return null;
  return {
    styles: snap.unlisted_breakdown,
    pcs: snap.unlisted_breakdown.reduce((s, r) => s + (Number(r.total_pcs) || 0), 0),
    value: Number(snap.unlisted_value) || 0,
  };
}
