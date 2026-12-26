// Multi-body section through a vertical plane: node cli/jsec.mjs doc.json cx cy azDeg out.svg [halfWidth]
import fs from 'node:fs';
import { rebuild } from '../core/kernel.js';
const [docFile, cx, cy, az, out, hw = '9'] = process.argv.slice(2);
const doc = JSON.parse(fs.readFileSync(docFile, 'utf8'));
const R = await rebuild(doc, {});
const a = Number(az) * Math.PI / 180, C = Math.cos(a), S = Math.sin(a), X = Number(cx), Y = Number(cy), H = Number(hw);
const M = [C, 0, -S, 0, S, 0, C, 0, 0, 1, 0, 0, -(C * X + S * Y), 0, S * X - C * Y, 1];
const cols = ['#e07a5f', '#3d7bd9', '#81b29a', '#f2cc8f', '#9b5de5', '#00bbf9', '#f15bb5', '#999', '#444', '#c9184a', '#2a9d8f'];
let paths = '', i = 0, legend = '';
for (const [id, b] of R.bodies) {
  const cs = b.manifold.transform(M).slice(0);
  const polys = cs.toPolygons().map((p) => p.filter(([x]) => true));
  if (polys.length && cs.bounds().min[0] < H && cs.bounds().max[0] > -H) {
    const col = cols[i++ % cols.length];
    paths += `<path d="${polys.map((p) => `M${p.map(([x, y]) => `${x.toFixed(3)},${(-y).toFixed(3)}`).join('L')}Z`).join('')}" fill="${col}" fill-opacity="0.85" fill-rule="evenodd" stroke="#000" stroke-width="0.02"/>`;
    legend += `<text x="${-H + 0.2}" y="${1.2 + i * 0.7}" font-size="0.55" fill="${col}">${id}</text>`;
  }
}
fs.writeFileSync(out, `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${-H} -9 ${2 * H} 18" width="1400" height="${Math.round(1400 * 18 / (2 * H))}"><rect x="${-H}" y="-9" width="${2 * H}" height="18" fill="white"/><line x1="${-H}" y1="0" x2="${H}" y2="0" stroke="#aaa" stroke-width="0.03"/>${paths}${legend}</svg>`);
R.dispose?.();
console.log('wrote', out);
