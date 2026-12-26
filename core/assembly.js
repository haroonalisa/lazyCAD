// Assembly checks: interference (overlapping volume) and clearance between bodies.

/**
 * @param R        BuildResult
 * @param opts     { bodies?: [ids] (default: visible bodies), clearance?: mm, contactDepth?: mm, keep?: bool }
 * @returns { pairs, overlaps: [{a, b, volume, depth, bbox, solid?}], contacts: [{a, b, depth}], near: [{a, b, gap}] }
 * Overlaps thinner than `contactDepth` (default 0.05 mm, average depth = 2·volume/area) are
 * faceting artefacts of touching / line-to-line fits and are reported as contacts instead.
 *          With keep:true each overlap carries its intersection solid (caller must .delete()).
 */
export function interference(R, opts = {}) {
  const ids = opts.bodies || [...R.bodies.values()].filter((b) => b.visible !== false).map((b) => b.id);
  const bodies = ids.map((id) => {
    const b = R.bodies.get(id);
    if (!b) throw new Error(`No body "${id}"`);
    return { id, m: b.manifold, bb: b.manifold.boundingBox() };
  });
  const clearance = opts.clearance || 0;
  const contactDepth = opts.contactDepth ?? 0.05;
  const overlaps = [], near = [], contacts = [];
  let pairs = 0;
  const r = (x) => Math.round(x * 1e6) / 1e6;
  for (let i = 0; i < bodies.length; i++) for (let j = i + 1; j < bodies.length; j++) {
    const A = bodies[i], B = bodies[j];
    pairs++;
    const margin = Math.max(clearance, contactDepth);
    const apart = [0, 1, 2].some((k) => A.bb.min[k] > B.bb.max[k] + margin || B.bb.min[k] > A.bb.max[k] + margin);
    if (apart) continue;
    const inter = A.m.intersect(B.m);
    const vol = inter.volume();
    const depth = vol > 0 ? 2 * vol / Math.max(inter.surfaceArea(), 1e-12) : 0;
    if (vol > 1e-9 && depth < contactDepth) { contacts.push({ a: A.id, b: B.id, depth: r(depth) }); inter.delete(); continue; }
    if (vol > 1e-9) {
      const bb = inter.boundingBox();
      const o = { a: A.id, b: B.id, volume: r(vol), depth: r(depth), bbox: { min: bb.min.map(r), max: bb.max.map(r) } };
      if (opts.keep) o.solid = inter; else inter.delete();
      overlaps.push(o);
      continue;
    }
    inter.delete();
    const search = Math.max(clearance, contactDepth);
    const gap = A.m.minGap(B.m, search);
    if (gap < contactDepth) contacts.push({ a: A.id, b: B.id, depth: 0, gap: r(gap) });
    else if (gap < clearance) near.push({ a: A.id, b: B.id, gap: r(gap) });
  }
  return { bodies: ids.length, pairs, overlaps, contacts, near, contactDepth };
}

export function interferenceText(res, clearance) {
  const L = [`${res.bodies} bodies, ${res.pairs} pairs checked`];
  if (!res.overlaps.length) L.push('✓ no interference');
  for (const o of res.overlaps) L.push(`✗ ${o.a} ∩ ${o.b}: ${o.volume} mm³ interference (≈${o.depth} mm deep) within [${o.bbox.min.join(', ')}] … [${o.bbox.max.join(', ')}]`);
  if (res.contacts.length) L.push(`• ${res.contacts.length} touching / line-to-line contact${res.contacts.length === 1 ? '' : 's'} (< ${res.contactDepth} mm): ${res.contacts.map((c) => `${c.a} | ${c.b}`).join(', ')}`);
  if (clearance > 0) {
    if (!res.near.length) L.push(`✓ every pair is at least ${clearance} mm apart (or overlapping, above)`);
    for (const n of res.near) L.push(`⚠ ${n.a} ↔ ${n.b}: ${n.gap} mm gap (< ${clearance} mm)`);
  }
  return L.join('\n');
}
