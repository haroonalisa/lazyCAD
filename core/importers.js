// Importers for external models: STEP / IGES / BREP (via OpenCascade, loaded on demand),
// STL (binary + ASCII), OBJ and 3MF. Every importer returns
//   { parts: [{ name, color, positions: Float64Array (x,y,z…), indices: Uint32Array }], tree, units }
// with coordinates in millimetres. `toSolid` turns a part into a manifold solid when the mesh is
// closed, so imported parts can be used in booleans, measured, filleted, sketched on, etc.

export const IMPORT_FORMATS = {
  step: ['step', 'stp'], iges: ['iges', 'igs'], brep: ['brep', 'brp'],
  stl: ['stl'], obj: ['obj'], '3mf': ['3mf'], lazycad: ['cad.json', 'json'],
};
export const IMPORT_EXTENSIONS = Object.values(IMPORT_FORMATS).flat();
export const UNIT_SCALE = { mm: 1, millimeter: 1, cm: 10, centimeter: 10, m: 1000, meter: 1000, in: 25.4, inch: 25.4, ft: 304.8, foot: 304.8, micron: 0.001, um: 0.001 };

export function formatOf(file, explicit) {
  if (explicit) return explicit.toLowerCase();
  const name = String(file).toLowerCase().replace(/[?#].*$/, '');
  if (name.startsWith('data:')) throw new Error('Embedded files need an explicit "format"');
  if (name.endsWith('.cad.json') || name.endsWith('.json')) return 'lazycad';
  const ext = name.split('.').pop();
  for (const [fmt, exts] of Object.entries(IMPORT_FORMATS)) if (exts.includes(ext)) return fmt;
  throw new Error(`Unsupported file type ".${ext}" (supported: ${IMPORT_EXTENSIONS.map((e) => `.${e}`).join(' ')})`);
}

/**
 * Parse model bytes. opts: { format, tolerance (mm, for STEP/IGES tessellation) }
 */
export async function parseModel(bytes, opts = {}) {
  const fmt = opts.format;
  switch (fmt) {
    case 'stl': return { parts: [parseSTL(bytes, opts.name)], units: null };
    case 'obj': return { parts: parseOBJ(bytes), units: null };
    case '3mf': return parse3MF(bytes);
    case 'step': case 'iges': case 'brep': return parseOCCT(bytes, fmt, opts);
  }
  throw new Error(`Unknown import format "${fmt}"`);
}

// ---- STL -------------------------------------------------------------------------------------

export function parseSTL(bytes, name = 'stl') {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const head = new TextDecoder().decode(bytes.subarray(0, Math.min(512, bytes.length)));
  const isBinary = bytes.length >= 84 && (84 + dv.getUint32(80, true) * 50 === bytes.length || !/^\s*solid[\s\S]*facet/.test(head));
  if (isBinary) {
    const n = dv.getUint32(80, true);
    if (84 + n * 50 > bytes.length) throw new Error('Truncated binary STL');
    const positions = new Float64Array(n * 9);
    for (let t = 0; t < n; t++) {
      const o = 84 + t * 50 + 12;
      for (let k = 0; k < 9; k++) positions[t * 9 + k] = dv.getFloat32(o + k * 4, true);
    }
    return { name, positions, indices: seqIndices(n * 3) };
  }
  const txt = new TextDecoder().decode(bytes);
  const nums = [];
  const re = /vertex\s+([-+\d.eE]+)\s+([-+\d.eE]+)\s+([-+\d.eE]+)/g;
  let m;
  while ((m = re.exec(txt))) nums.push(+m[1], +m[2], +m[3]);
  if (!nums.length) throw new Error('No triangles found in STL');
  const solidName = /^\s*solid\s+(\S+)/.exec(txt)?.[1];
  return { name: solidName || name, positions: Float64Array.from(nums), indices: seqIndices(nums.length / 3) };
}

const seqIndices = (n) => { const a = new Uint32Array(n); for (let i = 0; i < n; i++) a[i] = i; return a; };

// ---- OBJ -------------------------------------------------------------------------------------

export function parseOBJ(bytes) {
  const lines = new TextDecoder().decode(bytes).split(/\r?\n/);
  const V = [];
  const parts = [];
  let cur = null;
  const start = (name) => { cur = { name, faces: [] }; parts.push(cur); };
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line[0] === '#') continue;
    const [tag, ...rest] = line.split(/\s+/);
    if (tag === 'v') V.push([+rest[0], +rest[1], +rest[2]]);
    else if (tag === 'o' || tag === 'g') { if (!cur || cur.faces.length) start(rest.join(' ') || `part${parts.length + 1}`); else cur.name = rest.join(' ') || cur.name; }
    else if (tag === 'f') {
      if (!cur) start('obj');
      const idx = rest.map((r) => { const i = parseInt(r.split('/')[0], 10); return i < 0 ? V.length + i : i - 1; });
      for (let k = 1; k + 1 < idx.length; k++) cur.faces.push(idx[0], idx[k], idx[k + 1]);
    }
  }
  const out = parts.filter((p) => p.faces.length).map((p) => {
    const map = new Map(), pos = [];
    const indices = new Uint32Array(p.faces.length);
    p.faces.forEach((vi, i) => {
      if (!map.has(vi)) { if (!V[vi]) throw new Error(`OBJ face references missing vertex ${vi + 1}`); map.set(vi, pos.length / 3); pos.push(...V[vi]); }
      indices[i] = map.get(vi);
    });
    return { name: p.name, positions: Float64Array.from(pos), indices };
  });
  if (!out.length) throw new Error('No faces found in OBJ');
  return out;
}

// ---- 3MF -------------------------------------------------------------------------------------

export async function unzip(bytes) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let eocd = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65557); i--) if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error('Not a zip archive');
  const count = dv.getUint16(eocd + 10, true);
  let p = dv.getUint32(eocd + 16, true);
  const files = new Map();
  const dec = new TextDecoder();
  for (let i = 0; i < count; i++) {
    if (dv.getUint32(p, true) !== 0x02014b50) throw new Error('Corrupt zip directory');
    const method = dv.getUint16(p + 10, true), csize = dv.getUint32(p + 20, true);
    const nlen = dv.getUint16(p + 28, true), xlen = dv.getUint16(p + 30, true), clen = dv.getUint16(p + 32, true);
    const local = dv.getUint32(p + 42, true);
    const name = dec.decode(bytes.subarray(p + 46, p + 46 + nlen));
    const dataStart = local + 30 + dv.getUint16(local + 26, true) + dv.getUint16(local + 28, true);
    const raw = bytes.subarray(dataStart, dataStart + csize);
    files.set(name.replace(/^\//, ''), { method, raw });
    p += 46 + nlen + xlen + clen;
  }
  return {
    names: [...files.keys()],
    async read(name) {
      const f = files.get(name.replace(/^\//, ''));
      if (!f) return null;
      if (f.method === 0) return f.raw;
      if (f.method !== 8) throw new Error(`Unsupported zip compression ${f.method}`);
      return inflateRaw(f.raw);
    },
  };
}

async function inflateRaw(raw) {
  if (typeof DecompressionStream !== 'undefined') {
    const stream = new Blob([raw]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  }
  const zlib = await import('node:zlib');
  return new Uint8Array(zlib.inflateRawSync(raw));
}

const attrs = (s) => { const o = {}; for (const m of s.matchAll(/([\w:-]+)\s*=\s*"([^"]*)"/g)) o[m[1].replace(/^\w+:/, '')] = m[2]; return o; };

export async function parse3MF(bytes) {
  const zip = await unzip(bytes);
  let modelName = zip.names.find((n) => /^3D\/[^/]*\.model$/i.test(n)) || zip.names.find((n) => n.endsWith('.model'));
  if (!modelName) throw new Error('3MF has no 3D model part');
  const xml = new TextDecoder().decode(await zip.read(modelName));
  const unit = /<(?:\w+:)?model\b([^>]*)>/.exec(xml);
  const units = (unit && attrs(unit[1]).unit) || 'millimeter';
  const s = UNIT_SCALE[units] ?? 1;
  const objects = new Map(), items = [];
  let cur = null, mode = null;
  for (const m of xml.matchAll(/<(\/?)(?:[\w-]+:)?(\w+)([^>]*?)(\/?)>/g)) {
    const [, close, tag, a] = m;
    if (close) { if (tag === 'object') cur = null; continue; }
    const at = attrs(a);
    if (tag === 'object') { cur = { id: at.id, name: at.name || `object${at.id}`, verts: [], tris: [], comps: [] }; objects.set(at.id, cur); }
    else if (tag === 'vertex' && cur) cur.verts.push(+at.x * s, +at.y * s, +at.z * s);
    else if (tag === 'triangle' && cur) cur.tris.push(+at.v1, +at.v2, +at.v3);
    else if (tag === 'component' && cur) cur.comps.push({ id: at.objectid, m: parse3MFMatrix(at.transform, s) });
    else if (tag === 'item') items.push({ id: at.objectid, m: parse3MFMatrix(at.transform, s) });
    mode = tag;
  }
  void mode;
  const flatten = (id, M, depth = 0) => {
    const o = objects.get(id);
    if (!o || depth > 16) return [];
    const out = [];
    if (o.tris.length) {
      const pos = new Float64Array(o.verts.length);
      for (let i = 0; i < o.verts.length; i += 3) pos.set(apply43(M, o.verts[i], o.verts[i + 1], o.verts[i + 2]), i);
      out.push({ name: o.name, positions: pos, indices: Uint32Array.from(o.tris) });
    }
    for (const c of o.comps) out.push(...flatten(c.id, mul43(c.m, M), depth + 1));
    return out;
  };
  const parts = [];
  for (const it of items.length ? items : [...objects.keys()].map((id) => ({ id, m: null }))) parts.push(...flatten(it.id, it.m || I43));
  if (!parts.length) throw new Error('3MF contains no meshes');
  return { parts, units };
}

// 3MF matrices are 4x3 row-major: p' = [x y z 1] · M ; translations are scaled to mm.
const I43 = [1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0];
function parse3MFMatrix(str, s) {
  if (!str) return I43;
  const m = str.trim().split(/\s+/).map(Number);
  if (m.length !== 12) return I43;
  m[9] *= s; m[10] *= s; m[11] *= s;
  return m;
}
const apply43 = (m, x, y, z) => [x * m[0] + y * m[3] + z * m[6] + m[9], x * m[1] + y * m[4] + z * m[7] + m[10], x * m[2] + y * m[5] + z * m[8] + m[11]];
function mul43(a, b) { // apply a, then b
  const r = new Array(12);
  for (let i = 0; i < 4; i++) for (let j = 0; j < 3; j++) {
    let v = i === 3 ? b[9 + j] : 0;
    for (let k = 0; k < 3; k++) v += a[i * 3 + k] * b[k * 3 + j];
    r[i * 3 + j] = v;
  }
  return r;
}

// ---- STEP / IGES / BREP via OpenCascade ------------------------------------------------------

let occtPromise = null;
export function loadOCCT() {
  if (occtPromise) return occtPromise;
  if (typeof window !== 'undefined' && typeof document !== 'undefined') {
    occtPromise = new Promise((resolve, reject) => {
      const base = '/node_modules/occt-import-js/dist/';
      const go = () => window.occtimportjs({ locateFile: (f) => base + f }).then(resolve, reject);
      if (window.occtimportjs) return go();
      const s = document.createElement('script');
      s.src = `${base}occt-import-js.js`;
      s.onload = go;
      s.onerror = () => reject(new Error('Could not load the STEP/IGES reader (occt-import-js)'));
      document.head.appendChild(s);
    });
  } else {
    occtPromise = (async () => {
      const { createRequire } = await import('node:module');
      const require = createRequire(import.meta.url);
      return require('occt-import-js')();
    })();
  }
  return occtPromise;
}

export async function parseOCCT(bytes, fmt, opts = {}) {
  const occt = await loadOCCT();
  const params = {
    linearUnit: 'millimeter', linearDeflectionType: 'absolute_value',
    linearDeflection: Math.max(1e-4, opts.tolerance || 0.01),
    angularDeflection: 0.3, // < 30° between facets so curved surfaces never look like edges
  };
  const fn = fmt === 'step' ? 'ReadStepFile' : fmt === 'iges' ? 'ReadIgesFile' : 'ReadBrepFile';
  const res = occt[fn](bytes, params);
  if (!res || !res.success) throw new Error(`Could not read the ${fmt.toUpperCase()} file`);
  const parts = res.meshes.map((m, i) => ({
    name: m.name || `part${i + 1}`,
    color: m.color ? rgbHex(m.color) : null,
    positions: Float64Array.from(m.attributes.position.array),
    indices: Uint32Array.from(m.index.array),
  }));
  // Assembly tree: {name, parts:[index], children:[...]}
  const tree = (n) => ({ name: n.name, parts: n.meshes || [], children: (n.children || []).map(tree) });
  return { parts, tree: res.root ? tree(res.root) : null, units: 'millimeter' };
}

const rgbHex = (c) => '#' + c.map((v) => Math.round(Math.max(0, Math.min(1, v)) * 255).toString(16).padStart(2, '0')).join('');

// ---- mesh → solid ----------------------------------------------------------------------------

/**
 * Weld a triangle soup and try to build a manifold solid.
 * @returns {solid: Manifold|null, mesh: {positions, indices}, info: {triangles, watertight, flipped}}
 */
export function toSolid(wasm, part) {
  const { positions: P, indices: I } = part;
  let ext = 1;
  for (let i = 0; i < P.length; i++) ext = Math.max(ext, Math.abs(P[i]));
  const q = 1e-7 * ext;
  // weld coincident vertices
  const grid = new Map(), V = [], remap = new Uint32Array(P.length / 3);
  for (let i = 0; i < P.length / 3; i++) {
    const x = P[3 * i], y = P[3 * i + 1], z = P[3 * i + 2];
    const key = `${Math.round(x / q)},${Math.round(y / q)},${Math.round(z / q)}`;
    let j = grid.get(key);
    if (j === undefined) { j = V.length / 3; V.push(x, y, z); grid.set(key, j); }
    remap[i] = j;
  }
  // drop degenerate and duplicated triangles
  const tris = [], seen = new Set();
  for (let t = 0; t < I.length; t += 3) {
    const a = remap[I[t]], b = remap[I[t + 1]], c = remap[I[t + 2]];
    if (a === b || b === c || c === a) continue;
    const key = [a, b, c].sort((x, y) => x - y).join(',');
    if (seen.has(key)) continue;
    seen.add(key);
    tris.push(a, b, c);
  }
  const mesh = { positions: Float64Array.from(V), indices: Uint32Array.from(tris) };
  const info = { triangles: tris.length / 3, watertight: false, flipped: false };
  // closed & consistently oriented? every directed edge must have exactly one opposite
  const half = new Map();
  for (let t = 0; t < tris.length; t += 3) for (let e = 0; e < 3; e++) {
    const k = `${tris[t + e]},${tris[t + (e + 1) % 3]}`;
    half.set(k, (half.get(k) || 0) + 1);
  }
  let closed = true;
  for (const [k, n] of half) { const [a, b] = k.split(','); if (n !== 1 || half.get(`${b},${a}`) !== 1) { closed = false; break; } }
  if (!closed) return { solid: null, mesh, info };
  try {
    const m = new wasm.Manifold(new wasm.Mesh({ numProp: 3, vertProperties: Float32Array.from(V), triVerts: Uint32Array.from(tris) }));
    const st = m.status();
    if (st && st !== 'NoError' && st.value !== 0) { m.delete(); return { solid: null, mesh, info }; }
    let solid = m;
    if (m.volume() < 0) {
      const flipped = Uint32Array.from(tris);
      for (let t = 0; t < flipped.length; t += 3) [flipped[t + 1], flipped[t + 2]] = [flipped[t + 2], flipped[t + 1]];
      m.delete();
      solid = new wasm.Manifold(new wasm.Mesh({ numProp: 3, vertProperties: Float32Array.from(V), triVerts: flipped }));
      info.flipped = true;
    }
    if (solid.isEmpty()) { solid.delete(); return { solid: null, mesh, info }; }
    info.watertight = true;
    return { solid, mesh, info };
  } catch {
    return { solid: null, mesh, info };
  }
}

// ---- file references ---------------------------------------------------------------------------

// Normalise a relative path against a base directory (POSIX style; data: URIs pass through).
export function resolvePath(base, rel) {
  if (/^(data:|[a-z]+:\/\/|\/)/i.test(rel)) return rel;
  const parts = (base ? `${base}/${rel}` : rel).split('/');
  const out = [];
  for (const p of parts) { if (p === '..') out.pop(); else if (p && p !== '.') out.push(p); }
  return out.join('/');
}
export const dirOf = (p) => (/^data:/i.test(p) ? '' : p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');

export function dataURIBytes(uri) {
  const m = /^data:[^;,]*(;base64)?,(.*)$/s.exec(uri);
  if (!m) throw new Error('Malformed data URI');
  if (!m[1]) return new TextEncoder().encode(decodeURIComponent(m[2]));
  const bin = atob(m[2]);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/**
 * Load every file referenced by import features (recursively through imported LazyCAD
 * documents) into `cache` (Map key → parsed). `loadFile(path)` returns a Uint8Array.
 * Returns a list of errors (one per failing file); failures are cached so they surface as
 * feature errors instead of retrying forever.
 */
export async function preloadImports(doc, { loadFile, cache, base = '', tolerance, depth = 0 }) {
  const errors = [];
  if (depth > 8) return errors;
  const tol = tolerance || doc.settings?.tolerance || 0.01;
  for (const f of doc.features || []) {
    if (f.type !== 'import' || f.suppressed || !f.file) continue;
    let key;
    try {
      const fmt = formatOf(f.file, f.format);
      const path = resolvePath(base, f.file);
      key = importKey(path, fmt, tol);
      if (!cache.has(key)) {
        try {
          const bytes = /^data:/i.test(path) ? dataURIBytes(path) : await loadFile(path);
          if (fmt === 'lazycad') {
            const sub = JSON.parse(new TextDecoder().decode(bytes));
            cache.set(key, { kind: 'doc', doc: sub, base: dirOf(path) });
          } else {
            cache.set(key, { kind: 'mesh', ...(await parseModel(bytes, { format: fmt, tolerance: tol, name: path.split('/').pop() })) });
          }
        } catch (e) {
          cache.set(key, { kind: 'error', error: e.message });
        }
      }
      const entry = cache.get(key);
      if (entry.kind === 'doc') errors.push(...await preloadImports(entry.doc, { loadFile, cache, base: entry.base, tolerance, depth: depth + 1 }));
      if (entry.kind === 'error') errors.push({ id: f.id, file: f.file, message: entry.error });
    } catch (e) {
      errors.push({ id: f.id, file: f.file, message: e.message });
    }
  }
  return errors;
}

export const importKey = (path, fmt, tol) => (['step', 'iges', 'brep'].includes(fmt) ? `${path}|${tol}` : path);
