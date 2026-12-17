// 用法：從 https://github.com/ofrohn/d3-celestial/tree/master/data 下載 stars.6.json、starnames.json、
// constellations.json、constellations.lines.json 到同一資料夾後執行：
//   node sky-lens/tools/build-data.mjs <資料夾> sky-lens/lib/sky-data.js sky-lens/tools/star-names.json
// 由 d3-celestial 原始資料產生 Sky Lens 的離線天體資料。
import fs from 'node:fs';
const dataDir = process.argv[2], outFile = process.argv[3];
const read = name => JSON.parse(fs.readFileSync(`${dataDir}/${name}`, 'utf8'));
const stars = read('stars.6.json').features;
const names = read('starnames.json');
const lines = read('constellations.lines.json').features;
const cons = read('constellations.json').features;

const norm = d => ((d % 360) + 360) % 360;
const r2 = v => Math.round(v * 100) / 100;
const r1 = v => Math.round(v * 10) / 10;

// 星座中文名（依原資料，修正少數用字並沿用 App 原本的黃道名稱）。
const zhFix = { Vir:'室女座', Vol:'飛魚座' };
const conMeta = new Map();
for (const f of cons) {
  const p = f.properties;
  if (conMeta.has(f.id)) continue;
  conMeta.set(f.id, { zh: zhFix[f.id] || p.zh, en: p.name || p.en, center: f.geometry.coordinates });
}

// 星座連線：合併同代號（巨蛇座分兩段）。
const figures = new Map();
for (const f of lines) {
  const list = figures.get(f.id) || [];
  for (const line of f.geometry.coordinates) {
    const flat = [];
    for (const [ra, dec] of line) flat.push(r2(norm(ra)), r2(dec));
    if (flat.length >= 4) list.push(flat);
  }
  figures.set(f.id, list);
}

const constellations = [...figures].map(([code, figureLines]) => {
  const meta = conMeta.get(code);
  if (!meta) throw new Error(`missing meta ${code}`);
  return { code, zh: meta.zh, en: meta.en, ra: r2(norm(meta.center[0])), dec: r2(meta.center[1]), lines: figureLines };
}).sort((a, b) => a.code.localeCompare(b.code));

// 恆星：赤經°、赤緯°、星等、B-V、HIP。
const starRows = stars
  .map(f => ({ hip: f.id, ra: norm(f.geometry.coordinates[0]), dec: f.geometry.coordinates[1], mag: f.properties.mag, bv: Number.parseFloat(f.properties.bv) }))
  .filter(s => Number.isFinite(s.ra) && Number.isFinite(s.dec) && Number.isFinite(s.mag))
  .sort((a, b) => a.mag - b.mag);
const flat = [];
for (const s of starRows) flat.push(r2(s.ra), r2(s.dec), r1(s.mag), Number.isFinite(s.bv) ? r1(s.bv) : 0.6);

// 拜耳／佛氏命名（以星表索引為鍵），例如「Ori α」。
const desig = {};
starRows.forEach((s, index) => {
  const n = names[String(s.hip)];
  if (!n || !n.c || !conMeta.has(n.c)) return;
  const label = n.bayer || (s.mag <= 5 ? n.flam : '');
  if (label) desig[index] = `${n.c} ${label}`;
});

// 常用中文星名：英文 IAU 名稱 → 台灣慣用名稱。
const curated = JSON.parse(fs.readFileSync(process.argv[4], 'utf8'));
const indexByName = new Map();
starRows.forEach((s, index) => { const n = names[String(s.hip)]; if (n?.name) indexByName.set(n.name, index); });
const named = [];
for (const [en, zh] of Object.entries(curated)) {
  const index = indexByName.get(en);
  if (index == null) { console.error('NO MATCH', en); continue; }
  named.push([index, zh, en]);
}
named.sort((a, b) => a[0] - b[0]);

const header = `// Sky Lens 離線天體資料（自動產生，請勿手動編輯）。
// 恆星與星座連線來自 d3-celestial（BSD-3-Clause, © Olaf Frohn），恆星源自 HYG / Hipparcos 星表。
// 座標為 J2000（度），App 執行時會換算到觀測當日。
`;
const out = header +
  `export const STAR_STRIDE = 4; // 赤經°, 赤緯°, 星等, B-V（依星等由亮到暗排序）\n` +
  `export const STARS = [${flat.join(',')}];\n` +
  `export const STAR_DESIGNATIONS = ${JSON.stringify(desig)};\n` +
  `export const NAMED_STARS = ${JSON.stringify(named)}; // [星表索引, 中文名, 英文名]\n` +
  `export const CONSTELLATIONS = ${JSON.stringify(constellations)};\n`;
fs.writeFileSync(outFile, out);
console.log('stars', starRows.length, 'desig', Object.keys(desig).length, 'constellations', constellations.length, 'bytes', out.length);
