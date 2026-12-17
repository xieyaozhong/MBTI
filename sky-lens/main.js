// Sky Lens 星空鏡 v2：單一畫布、單一繪圖迴圈。
import { STARS, STAR_STRIDE, STAR_DESIGNATIONS, NAMED_STARS } from './lib/sky-data.js';
import { DEEP_SKY } from './lib/catalog.js';
import { ASTERISMS, CONSTELLATION_BY_CODE, CONSTELLATION_INFO, matchScore } from './lib/constellations.js';
import {
  angularSeparationDeg, applyMatrix, cardinalName, clamp, dotWorld, equatorialToHorizontal, equatorialToHorizontalMatrix,
  focalLengthFor, horizontalToEquatorial, horizontalToWorldVector, liftVector, normalizeSignedDegrees, precessionMatrix,
  raDecToVector, refractionDeg, worldVectorToHorizontal,
} from './lib/astronomy.js';
import { OrientationTracker, angleBetween, axisAngle, basisFromQuaternion, multiply, slerp } from './lib/orientation.js';
import { getSolarSystemObjects } from './lib/solar-system.js';
import { querySimbadCone } from './lib/simbad.js';

const DEFAULT_POSITION = { latitudeDeg: 24.1477, longitudeDeg: 120.6736, fallback: true };
const CAMERA_LONG_FOV = 64; // 手機主鏡頭長邊視野（度），用來推算螢幕上的實際視野
const LOCK_DISTANCE_DEG = 4;
const LOCK_HOLD_MS = 900;
const SETTINGS_KEY = 'sky-lens-settings-v2';
const KIND_NAMES = { star:'恆星', galaxy:'星系', nebula:'星雲', cluster:'星團', 'planetary-nebula':'行星狀星雲', planet:'行星', sun:'太陽', moon:'月亮', other:'天體', constellation:'星座' };
const REDUCED_MOTION = matchMedia('(prefers-reduced-motion: reduce)').matches;

const $ = selector => document.querySelector(selector);
const video = $('#camera'), canvas = $('#overlay'), ctx = canvas.getContext('2d');

// ---------- 儲存 ----------
const storage = {
  get(key, fallback) { try { const value = localStorage.getItem(key); return value == null ? fallback : JSON.parse(value); } catch { return fallback; } },
  set(key, value) { try { localStorage.setItem(key, JSON.stringify(value)); } catch {} },
  remove(key) { try { localStorage.removeItem(key); } catch {} },
};
storage.remove('sky-lens-selected-constellation-patterns-v1.7');

const settings = {
  fov: null,
  magnitudeLimit: 5,
  allConstellations: false,
  layers: { stars: true, constellations: true, solarSystem: true, deepSky: true },
  ...storage.get(SETTINGS_KEY, {}),
};
settings.layers = { stars: true, constellations: true, solarSystem: true, deepSky: true, ...settings.layers };
const saveSettings = () => storage.set(SETTINGS_KEY, settings);

const savedPosition = storage.get('sky-lens-position', null);
const state = {
  started: false,
  observer: savedPosition?.latitudeDeg != null ? { ...savedPosition } : { ...DEFAULT_POSITION },
  stream: null,
  autoFov: null,
  headingOffset: Number(storage.get('sky-lens-heading-offset', 0)) || 0,
  tracker: new OrientationTracker(),
  display: null,
  motionReported: false,
  manual: { az: 180, alt: 35 },
  manualAnim: null,
  basis: null,
  width: 1, height: 1, dpr: 1,
  dirty: true,
  lastFrameAt: 0,
  skyUpdatedAt: 0,
  solarUpdatedAt: 0,
  solar: [],
  online: [],
  target: null,
  lockStartedAt: 0,
  selected: null,
  sunWarningAt: 0,
  wakeLock: null,
  deferredInstall: null,
  hits: [],
};

// ---------- 小工具 ----------
function showToast(message, duration = 2800) {
  const toast = $('#toast');
  toast.textContent = message;
  toast.classList.add('show');
  clearTimeout(showToast.timer);
  showToast.timer = setTimeout(() => toast.classList.remove('show'), duration);
}
const textCache = new WeakMap();
function setText(element, text) {
  if (!element || textCache.get(element) === text) return;
  textCache.set(element, text);
  element.textContent = text;
}
function setPermission(id, ok, text) {
  const element = $(id);
  element.textContent = `${ok ? '●' : '×'} ${text}`;
  element.classList.toggle('ok', ok);
  element.classList.toggle('fail', !ok);
}
const withTimeout = (promise, ms, message) => Promise.race([promise, new Promise((_, reject) => setTimeout(() => reject(new Error(message)), ms))]);
const formatRa = hours => { const total = Math.round(hours * 600) % 14400; return `${Math.floor(total / 600)}h ${((total % 600) / 10).toFixed(1)}m`; };
const formatDec = deg => { const sign = deg < 0 ? '−' : '+', a = Math.abs(deg), d = Math.floor(a), m = Math.round((a - d) * 60); return m === 60 ? `${sign}${d + 1}°00′` : `${sign}${d}°${String(m).padStart(2, '0')}′`; };
const currentFov = () => settings.fov ?? state.autoFov ?? 60;

// ---------- 星表準備（J2000 → 當日） ----------
const PRECESSION = precessionMatrix(new Date());
const toDateVector = (raHours, decDeg) => applyMatrix(PRECESSION, raDecToVector(raHours, decDeg));
/** 當日座標 → J2000（歲差矩陣的轉置）。 */
function toJ2000(raHours, decDeg) {
  const [x, y, z] = raDecToVector(raHours, decDeg), P = PRECESSION;
  const v = [P[0] * x + P[3] * y + P[6] * z, P[1] * x + P[4] * y + P[7] * z, P[2] * x + P[5] * y + P[8] * z];
  return { raHours: ((Math.atan2(v[1], v[0]) * 180 / Math.PI + 360) % 360) / 15, decDeg: Math.asin(clamp(v[2], -1, 1)) * 180 / Math.PI };
}
const STAR_COUNT = STARS.length / STAR_STRIDE;
const starEq = new Float32Array(STAR_COUNT * 3);
const starWorld = new Float32Array(STAR_COUNT * 3);
const starMag = new Float32Array(STAR_COUNT);
const starColor = new Uint8Array(STAR_COUNT);
const STAR_COLORS = ['#a9c3ff', '#d4e1ff', '#f4f7ff', '#fff6e8', '#ffe9c4', '#ffd5a0', '#ffbe7a'];
const colorBucket = bv => bv <= -0.1 ? 0 : bv <= 0.15 ? 1 : bv <= 0.4 ? 2 : bv <= 0.6 ? 3 : bv <= 0.9 ? 4 : bv <= 1.3 ? 5 : 6;
for (let i = 0; i < STAR_COUNT; i += 1) {
  const o = i * STAR_STRIDE;
  const [x, y, z] = toDateVector(STARS[o] / 15, STARS[o + 1]);
  starEq[i * 3] = x; starEq[i * 3 + 1] = y; starEq[i * 3 + 2] = z;
  starMag[i] = STARS[o + 2];
  starColor[i] = colorBucket(STARS[o + 3]);
}
const starNames = new Map(NAMED_STARS.map(([index, nameZh, name]) => [index, { nameZh, name }]));
const starCountFor = limit => { let lo = 0, hi = STAR_COUNT; while (lo < hi) { const mid = (lo + hi) >> 1; if (starMag[mid] <= limit) lo = mid + 1; else hi = mid; } return lo; };
let starsActive = starCountFor(settings.magnitudeLimit);

const deepSky = DEEP_SKY.map(object => ({ ...object, source: 'local', eq: toDateVector(object.raHours, object.decDeg), world: null }));
const figures = CONSTELLATION_INFO.map(info => ({
  info,
  lines: info.lines.map(line => {
    const eq = new Float32Array(line.length / 2 * 3);
    for (let i = 0; i < line.length; i += 2) eq.set(toDateVector(line[i] / 15, line[i + 1]), i / 2 * 3);
    return { eq, world: new Float32Array(eq.length) };
  }),
}));
const figureByCode = new Map(figures.map(figure => [figure.info.code, figure]));

const starEqAt = index => [starEq[index * 3], starEq[index * 3 + 1], starEq[index * 3 + 2]];
const starWorldAt = index => state.skyMatrix ? worldFromEq(starEqAt(index), state.skyMatrix) : null;

function designationFor(index) {
  const value = STAR_DESIGNATIONS[index];
  if (!value) return '';
  const [code, letter] = value.split(' ');
  return `${CONSTELLATION_BY_CODE.get(code)?.nameZh || code} ${letter}`;
}

// ---------- 地平座標更新（每秒一次即可） ----------
function transformVectors(source, target, count, m) {
  for (let i = 0; i < count; i += 1) {
    const o = i * 3, x = source[o], y = source[o + 1], z = source[o + 2];
    let east = m[0] * x + m[1] * y + m[2] * z, north = m[3] * x + m[4] * y + m[5] * z, up = m[6] * x + m[7] * y + m[8] * z;
    if (up > -0.03 && up < 0.43) {
      const altitude = Math.asin(up) * 180 / Math.PI, refraction = refractionDeg(altitude);
      if (refraction) { const lifted = liftVector({ east, north, up }, refraction); east = lifted.east; north = lifted.north; up = lifted.up; }
    }
    target[o] = east; target[o + 1] = north; target[o + 2] = up;
  }
}

function worldFromEq(eq, m) {
  const [east, north, up] = applyMatrix(m, eq);
  const altitude = Math.asin(clamp(up, -1, 1)) * 180 / Math.PI;
  return liftVector({ east, north, up }, refractionDeg(altitude));
}

function refreshSky(date = new Date()) {
  const observer = state.observer;
  const m = equatorialToHorizontalMatrix(observer, date);
  transformVectors(starEq, starWorld, starsActive, m);
  for (const figure of figures) for (const line of figure.lines) transformVectors(line.eq, line.world, line.eq.length / 3, m);
  for (const object of deepSky) object.world = worldFromEq(object.eq, m);
  for (const object of state.online) object.world = worldFromEq(object.eq, m);
  if (!state.solar.length || date.getTime() - state.solarUpdatedAt > 30000) {
    state.solar = getSolarSystemObjects(date).map(object => ({ ...object }));
    state.solarUpdatedAt = date.getTime();
  }
  for (const object of state.solar) object.world = equatorialToHorizontal(object.raHours, object.decDeg, observer, date, { parallaxDeg: object.parallaxDeg || 0 }).world;
  if (state.target) state.target.world = targetWorld(state.target, m);
  state.skyMatrix = m;
  state.skyUpdatedAt = date.getTime();
  state.dirty = true;
  if (state.selected && !$('#objectCard').classList.contains('hidden')) updateObjectCard();
}

function targetWorld(target, m = state.skyMatrix) {
  if (target.kind === 'solar') return state.solar.find(object => object.id === target.id)?.world || null;
  if (target.kind === 'star') return m ? worldFromEq(starEqAt(target.index), m) : null;
  return target.eq && m ? worldFromEq(target.eq, m) : null;
}

// ---------- 方向與視角 ----------
const screenAngle = () => Number(screen.orientation?.angle ?? window.orientation ?? 0) || 0;
const sensorActive = () => state.tracker.target && performance.now() - state.tracker.lastEventAt < 3000;

function manualBasis(azDeg, altDeg) {
  const forward = horizontalToWorldVector(altDeg, azDeg);
  const a = azDeg * Math.PI / 180;
  const right = { east: Math.cos(a), north: -Math.sin(a), up: 0 };
  const up = {
    east: right.north * forward.up - right.up * forward.north,
    north: right.up * forward.east - right.east * forward.up,
    up: right.east * forward.north - right.north * forward.east,
  };
  return { forward, right, up };
}

function updateView(timestamp) {
  const dt = state.lastFrameAt ? Math.min(0.1, (timestamp - state.lastFrameAt) / 1000) : 1 / 60;
  state.lastFrameAt = timestamp;
  if (sensorActive()) {
    const target = state.tracker.target;
    if (!state.display) { state.display = target; state.dirty = true; }
    else {
      const diff = angleBetween(state.display, target);
      if (diff > 0.01) {
        // 小晃動強力平滑、大幅轉動快速跟上。
        state.display = slerp(state.display, target, 1 - Math.exp(-dt * (12 + diff * 6)));
        state.dirty = true;
      }
    }
    if (state.dirty) {
      const corrected = multiply(axisAngle(0, 0, 1, -state.headingOffset), state.display);
      state.basis = basisFromQuaternion(corrected, screenAngle());
    }
    state.viewMode = 'sensor';
    if (!state.motionReported) {
      state.motionReported = true;
      setPermission('#motionStatus', true, '方向感測');
      document.body.classList.remove('manual-mode');
    }
    setText($('#sensorText'), state.tracker.label);
    return;
  }
  if (state.viewMode === 'sensor' && state.basis) {
    // 感測器暫停（例如切回 App 的瞬間）時，從目前畫面接手，不跳回預設方向。
    const center = worldVectorToHorizontal(state.basis.forward);
    state.manual = { az: center.azimuthDeg, alt: clamp(center.altitudeDeg, -15, 89.5) };
  }
  state.viewMode = 'manual';
  if (state.manualAnim) {
    const anim = state.manualAnim, t = clamp((timestamp - anim.start) / 650, 0, 1), e = 1 - (1 - t) ** 3;
    state.manual.az = anim.fromAz + anim.dAz * e;
    state.manual.alt = anim.fromAlt + (anim.toAlt - anim.fromAlt) * e;
    if (t >= 1) state.manualAnim = null;
    state.dirty = true;
  }
  if (state.dirty || !state.basis) state.basis = manualBasis(state.manual.az, state.manual.alt);
}

function pointManualView(world) {
  const horizontal = worldVectorToHorizontal(world);
  state.manualAnim = {
    start: performance.now(), fromAz: state.manual.az, fromAlt: state.manual.alt,
    dAz: normalizeSignedDegrees(horizontal.azimuthDeg - state.manual.az), toAlt: clamp(horizontal.altitudeDeg, 2, 88),
  };
}

// ---------- 繪圖 ----------
const spriteCache = new Map();
function glowSprite(color) {
  let sprite = spriteCache.get(color);
  if (sprite) return sprite;
  sprite = document.createElement('canvas');
  sprite.width = sprite.height = 64;
  const g = sprite.getContext('2d'), gradient = g.createRadialGradient(32, 32, 0, 32, 32, 32);
  gradient.addColorStop(0, '#ffffff');
  gradient.addColorStop(0.16, color);
  gradient.addColorStop(0.34, `${color}66`);
  gradient.addColorStop(0.62, `${color}1a`);
  gradient.addColorStop(1, `${color}00`);
  g.fillStyle = gradient;
  g.fillRect(0, 0, 64, 64);
  spriteCache.set(color, sprite);
  return sprite;
}

const widthCache = new Map();
function textWidth(text, font) {
  const key = `${font}|${text}`;
  let width = widthCache.get(key);
  if (width == null) { ctx.font = font; width = ctx.measureText(text).width; widthCache.set(key, width); }
  return width;
}

function resizeCanvas() {
  state.dpr = Math.min(window.devicePixelRatio || 1, 2);
  state.width = Math.max(1, canvas.clientWidth);
  state.height = Math.max(1, canvas.clientHeight);
  canvas.width = Math.round(state.width * state.dpr);
  canvas.height = Math.round(state.height * state.dpr);
  // 標籤避開上方資訊列與下方工具列。
  const compassBottom = $('#compass').getBoundingClientRect().bottom, toolbarTop = $('.toolbar').getBoundingClientRect().top;
  state.safeTop = Math.max(60, compassBottom + 8);
  state.safeBottom = Math.min(state.height - 40, toolbarTop - 8);
  updateAutoFov();
  state.dirty = true;
}

function updateAutoFov() {
  const vw = video.videoWidth, vh = video.videoHeight;
  if (!state.stream || !vw || !vh) return;
  // object-fit: cover 會裁切影像；用實際顯示比例換算螢幕垂直視野。
  const focalVideo = Math.max(vw, vh) / 2 / Math.tan(CAMERA_LONG_FOV * Math.PI / 360);
  const scale = Math.max(state.width / vw, state.height / vh);
  const fov = 2 * Math.atan(state.height / 2 / (focalVideo * scale)) * 180 / Math.PI;
  const rounded = Math.round(clamp(fov, 30, 90));
  if (rounded !== state.autoFov) { state.autoFov = rounded; syncSettingsUi(); state.dirty = true; }
}

const FIGURE_STYLES = {
  zodiac: { line: 'rgba(255,211,65,.9)', glow: 'rgba(255,197,43,.2)', star: '#fff2a6', label: '#ffe27a', width: 1.5, radius: 2.2, font: '800 12px system-ui' },
  featured: { line: 'rgba(139,218,255,.8)', glow: 'rgba(99,201,255,.18)', star: '#eefaff', label: '#ccefff', width: 1.25, radius: 2, font: '700 11px system-ui' },
  other: { line: 'rgba(150,195,235,.36)', glow: null, star: null, label: 'rgba(170,200,225,.8)', width: 0.9, radius: 0, font: '600 10px system-ui' },
  target: { line: 'rgba(143,240,200,.95)', glow: 'rgba(116,237,189,.28)', star: '#d9fff0', label: '#bff7df', width: 1.8, radius: 2.4, font: '800 12px system-ui' },
};

function draw(timestamp) {
  const W = state.width, H = state.height, basis = state.basis, dpr = state.dpr;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, W, H);
  if (!basis) return;
  const fov = currentFov(), focal = focalLengthFor(H, fov), cx = W / 2, cy = H / 2;
  const cosLimit = Math.max(0.12, Math.cos(Math.atan(Math.hypot(W, H) / 2 / focal) + 0.08));
  const fE = basis.forward.east, fN = basis.forward.north, fU = basis.forward.up;
  const rE = basis.right.east, rN = basis.right.north, rU = basis.right.up;
  const uE = basis.up.east, uN = basis.up.north, uU = basis.up.up;
  let px = 0, py = 0;
  const project = (e, n, u, margin = 30, minDepth = cosLimit) => {
    const depth = e * fE + n * fN + u * fU;
    if (depth < minDepth) return false;
    px = cx + (e * rE + n * rN + u * rU) / depth * focal;
    py = cy - (e * uE + n * uN + u * uU) / depth * focal;
    return px > -margin && px < W + margin && py > -margin && py < H + margin;
  };
  const hits = [];
  const labels = [];
  const safeTop = state.safeTop || 100, safeBottom = state.safeBottom || H - 96;

  // 地平線與方位
  ctx.lineWidth = 1;
  ctx.strokeStyle = 'rgba(150,220,255,.32)';
  ctx.beginPath();
  let drawing = false;
  for (let az = 0; az <= 360; az += 3) {
    const a = az * Math.PI / 180, e = Math.sin(a), n = Math.cos(a);
    if (project(e, n, 0, Infinity, 0.12)) { if (drawing) ctx.lineTo(px, py); else { ctx.moveTo(px, py); drawing = true; } }
    else drawing = false;
  }
  ctx.stroke();
  for (let i = 0; i < 8; i += 1) {
    const a = i * Math.PI / 4;
    if (!project(Math.sin(a), Math.cos(a), 0, 0)) continue;
    const main = i % 2 === 0;
    labels.push({ text: cardinalName(i * 45), x: px, y: py - 12, align: 'center', font: main ? '800 14px system-ui' : '700 11px system-ui', color: i === 0 ? '#ff9f8f' : 'rgba(205,235,255,.9)', priority: 1 });
  }

  // 星座連線
  const targetCode = state.target?.code;
  for (const figure of figures) {
    const { info } = figure, isTarget = info.code === targetCode;
    let type = isTarget ? 'target' : info.type;
    if (!isTarget) {
      if (!settings.layers.constellations) continue;
      if (type === 'other' && !settings.allConstellations) continue;
    }
    const style = FIGURE_STYLES[type];
    const points = [];
    let segments = 0;
    ctx.beginPath();
    for (const line of figure.lines) {
      const w = line.world;
      drawing = false;
      for (let i = 0; i < w.length; i += 3) {
        if (w[i + 2] > -0.035 && project(w[i], w[i + 1], w[i + 2], Infinity, 0.12)) {
          if (drawing) { ctx.lineTo(px, py); segments += 1; } else { ctx.moveTo(px, py); drawing = true; }
          if (px > 0 && px < W && py > 0 && py < H) points.push(px, py);
        } else drawing = false;
      }
    }
    if (!segments && !points.length) continue;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    if (style.glow) { ctx.strokeStyle = style.glow; ctx.lineWidth = style.width + 4; ctx.stroke(); }
    ctx.strokeStyle = style.line;
    ctx.lineWidth = style.width;
    ctx.stroke();
    if (style.radius) {
      ctx.fillStyle = style.star;
      ctx.beginPath();
      for (let i = 0; i < points.length; i += 2) { ctx.moveTo(points[i] + style.radius, points[i + 1]); ctx.arc(points[i], points[i + 1], style.radius, 0, Math.PI * 2); }
      ctx.fill();
    }
    let sx = 0, sy = 0, count = 0;
    for (let i = 0; i < points.length; i += 2) {
      if (points[i] > 28 && points[i] < W - 28 && points[i + 1] > safeTop && points[i + 1] < safeBottom) { sx += points[i]; sy += points[i + 1]; count += 1; }
    }
    if (count >= 2) labels.push({ text: isTarget ? (state.target.nameZh || info.label) : info.label, x: sx / count, y: sy / count - 15, align: 'center', font: style.font, color: style.label, priority: isTarget ? 0 : type === 'other' ? 3 : 1, glow: true });
  }

  // 恆星
  if (settings.layers.stars) {
    const labelLimit = 1.9 + clamp((55 - fov) / 12, 0, 2);
    for (let i = starsActive - 1; i >= 0; i -= 1) {
      const o = i * 3, u = starWorld[o + 2];
      if (u < -0.03 || !project(starWorld[o], starWorld[o + 1], u, 8)) continue;
      const mag = starMag[i], radius = clamp(3.3 - mag * 0.46, 0.7, 4.6), size = radius * 5;
      ctx.globalAlpha = clamp(1.2 - mag * 0.13, 0.4, 1);
      ctx.drawImage(glowSprite(STAR_COLORS[starColor[i]]), px - size / 2, py - size / 2, size, size);
      const named = starNames.get(i);
      if (mag <= 5.5 || named) hits.push({ x: px, y: py, weight: (named ? 6 : 0) + Math.max(0, 3 - mag) * 2, ref: { type: 'star', index: i } });
      if (named && mag <= labelLimit) labels.push({ text: named.nameZh, x: px + radius + 6, y: py, align: 'left', font: '600 11px system-ui', color: '#eff9ff', bg: 'rgba(2,9,17,.66)', priority: 2 });
    }
    ctx.globalAlpha = 1;
  }

  // 深空與線上星表
  const drawGlyph = (object, glyph, color, font, size) => {
    ctx.drawImage(glowSprite(color), px - size / 2, py - size / 2, size, size);
    ctx.font = font;
    ctx.fillStyle = color;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(glyph, px, py + 1);
  };
  if (settings.layers.deepSky) {
    for (const object of deepSky) {
      const w = object.world;
      if (!w || w.up < -0.03 || !project(w.east, w.north, w.up)) continue;
      drawGlyph(object, glyphFor(object), colorFor(object.kind), '17px system-ui', 26);
      hits.push({ x: px, y: py, weight: 5, ref: { type: 'dso', id: object.id } });
      labels.push({ text: object.nameZh, x: px + 12, y: py, align: 'left', font: '600 11px system-ui', color: '#dff3ff', bg: 'rgba(2,9,17,.62)', priority: 3 });
    }
    const near = [];
    for (const object of state.online) {
      const w = object.world;
      if (!w || w.up < -0.03 || !project(w.east, w.north, w.up)) continue;
      if (object.kind === 'star') { ctx.drawImage(glowSprite('#cfe6ff'), px - 6, py - 6, 12, 12); }
      else { drawGlyph(object, glyphFor(object), colorFor(object.kind), '14px system-ui', 20); near.push({ depth: dotWorld(w, basis.forward), x: px, y: py, object }); }
      hits.push({ x: px, y: py, weight: 1, ref: { type: 'online', id: object.id } });
    }
    near.sort((a, b) => b.depth - a.depth).slice(0, 10).forEach(item => labels.push({ text: item.object.name, x: item.x + 10, y: item.y, align: 'left', font: '10px system-ui', color: '#b8d0df', bg: 'rgba(2,9,17,.6)', priority: 4 }));
  }

  // 太陽系
  const now = Date.now();
  if (settings.layers.solarSystem) {
    for (const object of state.solar) {
      const w = object.world;
      if (!w || w.up < -0.12 || !project(w.east, w.north, w.up)) continue;
      const big = object.kind === 'sun' || object.kind === 'moon';
      drawGlyph(object, object.glyph, colorFor(object.kind), object.kind === 'sun' ? '25px system-ui' : object.kind === 'moon' ? '22px system-ui' : '19px system-ui', big ? 54 : 34);
      hits.push({ x: px, y: py, weight: 10, ref: { type: 'solar', id: object.id } });
      labels.push({ text: object.nameZh, x: px + (big ? 17 : 13), y: py, align: 'left', font: '700 12px system-ui', color: '#ffe4a8', bg: 'rgba(50,28,4,.74)', priority: 0 });
      if (object.kind === 'sun' && Math.hypot(px - cx, py - cy) < 90 && now - state.sunWarningAt > 90000) {
        state.sunWarningAt = now;
        showToast('注意：請勿用肉眼長時間直視太陽，也不要搭配望遠鏡觀看。', 5000);
      }
    }
  }

  // 標籤（依優先度避開重疊）
  labels.sort((a, b) => a.priority - b.priority);
  const boxes = [];
  ctx.textBaseline = 'middle';
  let drawn = 0;
  for (const label of labels) {
    if (drawn >= 36) break;
    const width = textWidth(label.text, label.font);
    let x = label.align === 'center' ? label.x - width / 2 : label.x;
    x = clamp(x, 4, W - width - 8);
    const y = label.y;
    if (y < safeTop + 10 || y > safeBottom - 10) continue;
    const box = { x1: x - 4, y1: y - 10, x2: x + width + 5, y2: y + 10 };
    if (boxes.some(other => !(box.x2 < other.x1 || box.x1 > other.x2 || box.y2 < other.y1 || box.y1 > other.y2))) continue;
    boxes.push(box);
    drawn += 1;
    ctx.font = label.font;
    ctx.textAlign = 'left';
    if (label.bg) { ctx.fillStyle = label.bg; ctx.fillRect(box.x1, box.y1, box.x2 - box.x1, box.y2 - box.y1); }
    else { ctx.lineWidth = 3; ctx.strokeStyle = 'rgba(2,8,16,.7)'; ctx.strokeText(label.text, x, y); }
    ctx.fillStyle = label.color;
    ctx.fillText(label.text, x, y);
  }

  // 選取的天體
  if (state.selected) {
    const w = selectedWorld();
    if (w && project(w.east, w.north, w.up, 0)) {
      ctx.strokeStyle = 'rgba(158,223,255,.9)';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.arc(px, py, 15, 0, Math.PI * 2);
      ctx.stroke();
    }
  }

  state.hits = hits;
  const pulsing = drawNavigation(timestamp, project, () => [px, py], W, H);
  updateCompass();
  return pulsing;
}

function glyphFor(object) {
  if (object.glyph) return object.glyph;
  return { galaxy: '◎', nebula: '◇', cluster: '⊙', 'planetary-nebula': '◈', other: '+' }[object.kind] || '•';
}
function colorFor(kind) {
  return { sun: '#ffd766', moon: '#f4f1dc', planet: '#ffd0a0', star: '#f4fbff', galaxy: '#b5a7ff', nebula: '#7fe9ff', 'planetary-nebula': '#7fe9ff', cluster: '#ffd699' }[kind] || '#a8e2c4';
}

function updateCompass() {
  if (!state.basis) return;
  const center = worldVectorToHorizontal(state.basis.forward);
  const az = Math.round(center.azimuthDeg) % 360;
  setText($('#compass'), `方向 ${cardinalName(az)} ${az}°　高度 ${Math.round(center.altitudeDeg)}°`);
}

// ---------- 導航 ----------
function drawNavigation(timestamp, project, position, W, H) {
  const target = state.target, hud = $('#navigationHud');
  if (!target || !target.world || !state.basis) { hud.classList.add('hidden'); return false; }
  const basis = state.basis, world = target.world;
  const horizontal = worldVectorToHorizontal(world), center = worldVectorToHorizontal(basis.forward);
  const azDiff = normalizeSignedDegrees(horizontal.azimuthDeg - center.azimuthDeg), altDiff = horizontal.altitudeDeg - center.altitudeDeg;
  const separation = angularSeparationDeg(world, basis.forward);
  const below = horizontal.altitudeDeg < -1;
  let dx = dotWorld(world, basis.right), dy = dotWorld(world, basis.up);
  if (Math.hypot(dx, dy) < 0.06 || dotWorld(world, basis.forward) < -0.65) { dx = Math.sin(azDiff * Math.PI / 180); dy = clamp(altDiff / 45, -1, 1); }
  const arrived = separation < 5 && !below;
  const arrow = $('#navigationArrow');
  arrow.style.transform = `rotate(${Math.round(Math.atan2(dx, dy) * 180 / Math.PI)}deg)`;
  arrow.classList.toggle('arrived', arrived);
  hud.classList.toggle('zodiac', target.type === 'zodiac');
  hud.classList.toggle('below-horizon', below);
  setText($('#navigationName'), target.nameZh);
  setText($('#navigationHint'), directionHint(azDiff, altDiff, horizontal.altitudeDeg, separation));
  setText($('#navigationDistance'), `${Math.round(separation)}°`);
  hud.classList.remove('hidden');

  // 目標標記（畫在畫布上）
  const pulse = REDUCED_MOTION ? 1 : 1 + Math.sin(timestamp / 240) * 0.07;
  const gold = target.type === 'zodiac' ? '#ffe06b' : '#ffd16f';
  if (!below && project(world.east, world.north, world.up, -20) && position()[1] > 96 && position()[1] < H - 90) {
    const [x, y] = position();
    ctx.save();
    ctx.strokeStyle = arrived ? '#8ff0c8' : gold;
    ctx.lineWidth = 2;
    ctx.beginPath(); ctx.arc(x, y, 28 * pulse, 0, Math.PI * 2); ctx.stroke();
    ctx.globalAlpha = 0.85;
    ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(x - 37, y); ctx.lineTo(x - 22, y); ctx.moveTo(x + 22, y); ctx.lineTo(x + 37, y); ctx.moveTo(x, y - 37); ctx.lineTo(x, y - 22); ctx.moveTo(x, y + 22); ctx.lineTo(x, y + 37); ctx.stroke();
    ctx.restore();
  } else if (below) {
    const x = clamp(W / 2 + clamp(azDiff / 180, -1, 1) * W * 0.42, 44, W - 44), y = H - 120;
    ctx.save();
    ctx.setLineDash([4, 4]);
    ctx.strokeStyle = gold;
    ctx.lineWidth = 1.5;
    ctx.beginPath(); ctx.arc(x, y, 18, 0, Math.PI * 2); ctx.stroke();
    ctx.setLineDash([]);
    const label = `${target.nameZh} 在地平線下 ${Math.round(-horizontal.altitudeDeg)}°`, font = '700 10px system-ui', width = textWidth(label, font);
    const lx = clamp(x - width / 2, 6, W - width - 6);
    ctx.fillStyle = 'rgba(23,16,5,.9)'; ctx.fillRect(lx - 6, y - 40, width + 12, 18);
    ctx.font = font; ctx.fillStyle = '#ffe49b'; ctx.textAlign = 'left'; ctx.textBaseline = 'middle'; ctx.fillText(label, lx, y - 31);
    ctx.restore();
  }

  // 進入中央 4° 並停留 0.9 秒 → 自動結束導航
  const locked = !below && horizontal.altitudeDeg > 0 && separation <= LOCK_DISTANCE_DEG;
  hud.classList.toggle('locking', locked);
  if (!locked) state.lockStartedAt = 0;
  else if (!state.lockStartedAt) state.lockStartedAt = timestamp;
  else if (timestamp - state.lockStartedAt >= LOCK_HOLD_MS) {
    const name = target.nameZh;
    stopNavigation();
    navigator.vibrate?.([70, 40, 120]);
    showToast(`已找到${name}，導航已自動關閉`, 4200);
  }
  return true;
}

function directionHint(azDiff, altDiff, targetAltitude, separation) {
  const turn = `${azDiff > 0 ? '向右轉' : '向左轉'} ${Math.round(Math.abs(azDiff))}°`;
  if (targetAltitude < -1) return `目前在地平線下 ${Math.round(Math.abs(targetAltitude))}° · ${turn}`;
  if (separation < 5) return '已找到，就在畫面中央附近';
  const parts = [];
  if (Math.abs(azDiff) > 4) parts.push(turn);
  if (Math.abs(altDiff) > 4) parts.push(`${altDiff > 0 ? '抬高手機' : '降低手機'} ${Math.round(Math.abs(altDiff))}°`);
  return parts.join('，') || '慢慢移動手機，目標就在附近';
}

function startNavigation(target) {
  state.target = { ...target };
  state.target.world = targetWorld(state.target);
  state.lockStartedAt = 0;
  $('#searchPanel').classList.add('hidden');
  if (!sensorActive() && state.target.world) pointManualView(state.target.world);
  showToast(`開始尋找${target.nameZh}`);
  state.dirty = true;
}

function stopNavigation() {
  state.target = null;
  state.lockStartedAt = 0;
  const hud = $('#navigationHud');
  hud.classList.add('hidden');
  hud.classList.remove('locking', 'below-horizon', 'zodiac');
  $('#navigationArrow').classList.remove('arrived');
  state.dirty = true;
}

// ---------- 主迴圈 ----------
let animating = false;
function frame(timestamp) {
  requestAnimationFrame(frame);
  if (document.hidden) return;
  if (Date.now() - state.skyUpdatedAt > 1000) refreshSky();
  updateView(timestamp);
  if (!state.dirty && !animating) return;
  state.dirty = false;
  animating = draw(timestamp);
}

// ---------- 點選天體 ----------
function selectedWorld() {
  const selected = state.selected;
  if (!selected) return null;
  if (selected.type === 'star') return starWorldAt(selected.index);
  if (selected.type === 'dso') return deepSky.find(object => object.id === selected.id)?.world;
  if (selected.type === 'solar') return state.solar.find(object => object.id === selected.id)?.world;
  if (selected.type === 'online') return state.online.find(object => object.id === selected.id)?.world;
  return null;
}

function describeSelected() {
  const selected = state.selected;
  if (selected.type === 'star') {
    const i = selected.index, named = starNames.get(i), o = i * STAR_STRIDE, designation = designationFor(i);
    return {
      kind: '恆星', nameZh: named?.nameZh || designation || '恆星',
      subtitle: named ? [named.name, designation].filter(Boolean).join(' · ') : designation ? '亮星星表' : 'Hipparcos 星表',
      raHours: STARS[o] / 15, decDeg: STARS[o + 1], magnitude: starMag[i],
      target: { kind: 'star', index: i, nameZh: named?.nameZh || designation || '這顆恆星' },
    };
  }
  if (selected.type === 'solar') {
    const object = state.solar.find(item => item.id === selected.id);
    if (!object) return null;
    return {
      kind: KIND_NAMES[object.kind], nameZh: object.nameZh, subtitle: `${object.name} · 太陽系即時計算`,
      ...toJ2000(object.raHours, object.decDeg), magnitude: object.magnitude,
      extra: object.kind === 'moon' ? ['照亮比例', `${Math.round(object.phase * 100)}%`] : null,
      target: { kind: 'solar', id: object.id, nameZh: object.nameZh },
    };
  }
  const list = selected.type === 'dso' ? deepSky : state.online;
  const object = list.find(item => item.id === selected.id);
  if (!object) return null;
  return {
    kind: KIND_NAMES[object.kind] || '天體', nameZh: object.nameZh || object.name,
    subtitle: object.source === 'simbad' ? 'SIMBAD 線上星表' : object.name,
    raHours: object.raHours, decDeg: object.decDeg, magnitude: object.magnitude,
    target: { kind: 'fixed', eq: object.eq, nameZh: object.nameZh || object.name },
  };
}

function updateObjectCard() {
  const info = state.selected && describeSelected(), world = selectedWorld();
  if (!info || !world) { $('#objectCard').classList.add('hidden'); state.selected = null; return; }
  const horizontal = worldVectorToHorizontal(world);
  setText($('#objectKind'), info.kind);
  setText($('#objectName'), info.nameZh);
  setText($('#objectEnglish'), info.subtitle);
  setText($('#objectAz'), `${horizontal.azimuthDeg.toFixed(1)}° ${cardinalName(horizontal.azimuthDeg)}`);
  setText($('#objectAlt'), `${horizontal.altitudeDeg.toFixed(1)}°`);
  setText($('#objectRa'), formatRa(info.raHours));
  setText($('#objectDec'), formatDec(info.decDeg));
  setText($('#objectMag'), info.magnitude != null ? info.magnitude.toFixed(1) : '--');
  $('#objectExtraCell').classList.toggle('hidden', !info.extra);
  if (info.extra) { setText($('#objectExtraLabel'), info.extra[0]); setText($('#objectExtra'), info.extra[1]); }
  state.cardTarget = info.target;
}

function selectAt(clientX, clientY) {
  const rect = canvas.getBoundingClientRect(), x = clientX - rect.left, y = clientY - rect.top;
  let best = null, bestScore = 40;
  for (const hit of state.hits) {
    const distance = Math.hypot(hit.x - x, hit.y - y);
    if (distance > 40) continue;
    const score = distance - hit.weight;
    if (score < bestScore) { bestScore = score; best = hit; }
  }
  if (!best) return;
  state.selected = best.ref;
  updateObjectCard();
  $('#objectCard').classList.remove('hidden');
  state.dirty = true;
}

// 觸控：點一下選取；沒有方向感測時可拖曳環顧。
const pointer = { id: null, x: 0, y: 0, moved: false };
canvas.addEventListener('pointerdown', event => {
  pointer.id = event.pointerId; pointer.x = event.clientX; pointer.y = event.clientY; pointer.moved = false;
  canvas.setPointerCapture?.(event.pointerId);
});
canvas.addEventListener('pointermove', event => {
  if (pointer.id !== event.pointerId) return;
  const dx = event.clientX - pointer.x, dy = event.clientY - pointer.y;
  if (!pointer.moved && Math.hypot(dx, dy) < 8) return;
  pointer.moved = true;
  if (sensorActive()) return;
  const degPerPx = currentFov() / state.height;
  state.manualAnim = null;
  state.manual.az = (state.manual.az - dx * degPerPx + 360) % 360;
  state.manual.alt = clamp(state.manual.alt + dy * degPerPx, -15, 89.5);
  pointer.x = event.clientX; pointer.y = event.clientY;
  state.dirty = true;
});
const endPointer = event => {
  if (pointer.id !== event.pointerId) return;
  if (!pointer.moved && event.type === 'pointerup') selectAt(event.clientX, event.clientY);
  pointer.id = null;
};
canvas.addEventListener('pointerup', endPointer);
canvas.addEventListener('pointercancel', endPointer);

$('#closeObjectCard').addEventListener('click', () => { $('#objectCard').classList.add('hidden'); state.selected = null; state.dirty = true; });
$('#objectNavigate').addEventListener('click', () => {
  if (!state.cardTarget) return;
  $('#objectCard').classList.add('hidden');
  state.selected = null;
  startNavigation(state.cardTarget);
});

// ---------- 啟動流程 ----------
async function requestMotionPermission() {
  try {
    if (typeof DeviceOrientationEvent === 'undefined') throw new Error('瀏覽器不支援方向感測');
    if (typeof DeviceOrientationEvent.requestPermission === 'function') {
      let result;
      try { result = await withTimeout(DeviceOrientationEvent.requestPermission(true), 9000, '方向授權逾時'); }
      catch (error) {
        if (error.message === '方向授權逾時') throw error;
        result = await withTimeout(DeviceOrientationEvent.requestPermission(), 9000, '方向授權逾時');
      }
      if (result !== 'granted') throw new Error('方向權限未允許');
    }
    return true;
  } catch (error) {
    setPermission('#motionStatus', false, '方向感測');
    showToast(error.message || '無法取得方向感測器');
    return false;
  } finally {
    // 即使授權結果不明也先監聽；只要有方向資料進來就自動切回感測模式。
    if (typeof window.DeviceOrientationEvent !== 'undefined') state.tracker.start();
  }
}

async function startCamera({ quiet = false } = {}) {
  try {
    if (!navigator.mediaDevices?.getUserMedia) throw new Error('相機功能需要 HTTPS 網址');
    stopCamera();
    state.stream = await withTimeout(navigator.mediaDevices.getUserMedia({
      audio: false,
      video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 } },
    }), 12000, '相機授權逾時');
    video.srcObject = state.stream;
    await withTimeout(video.play(), 6000, '相機畫面啟動逾時');
    video.classList.add('ready');
    document.body.classList.add('camera-on');
    updateAutoFov();
    setPermission('#cameraStatus', true, '相機');
    return true;
  } catch (error) {
    setPermission('#cameraStatus', false, '相機');
    if (!quiet) showToast(`相機未啟動：${error.message || '權限被拒絕'}`);
    return false;
  }
}

function stopCamera() {
  state.stream?.getTracks().forEach(track => track.stop());
  state.stream = null;
}

function getPosition() {
  return new Promise(resolve => {
    const saved = storage.get('sky-lens-position', null);
    const fallback = saved?.latitudeDeg != null ? { ...saved, fallback: true, cached: true } : { ...DEFAULT_POSITION };
    if (!navigator.geolocation) { resolve(fallback); return; }
    navigator.geolocation.getCurrentPosition(
      position => resolve({ latitudeDeg: position.coords.latitude, longitudeDeg: position.coords.longitude }),
      () => resolve(fallback),
      { enableHighAccuracy: false, timeout: 12000, maximumAge: 300000 },
    );
  });
}

async function locate() {
  const position = await withTimeout(getPosition(), 14000, '定位逾時').catch(() => ({ ...DEFAULT_POSITION }));
  state.observer = position;
  if (!position.fallback) storage.set('sky-lens-position', { latitudeDeg: position.latitudeDeg, longitudeDeg: position.longitudeDeg });
  setPermission('#locationStatus', !position.fallback, position.fallback ? (position.cached ? '使用上次位置' : '使用預設位置') : '定位');
  setText($('#positionText'), `${position.latitudeDeg.toFixed(4)}, ${position.longitudeDeg.toFixed(4)}${position.fallback ? (position.cached ? '（上次）' : '（預設）') : ''}`);
  refreshSky();
  return !position.fallback;
}

async function keepAwake() {
  if (!state.started || document.hidden || !('wakeLock' in navigator)) return;
  try { state.wakeLock = await navigator.wakeLock.request('screen'); } catch {}
}

const startButton = $('#startButton');
startButton.addEventListener('click', async () => {
  if (startButton.disabled) return;
  startButton.disabled = true;
  let cameraOk = false;
  try {
    startButton.textContent = '1/3 允許方向感測…';
    await requestMotionPermission();
    startButton.textContent = '2/3 允許相機…';
    cameraOk = await startCamera();
    startButton.textContent = '3/3 取得位置…';
    await locate();
  } catch (error) {
    showToast(`啟動時發生問題：${error.message || '未知錯誤'}`, 4200);
  } finally {
    state.started = true;
    document.documentElement.dataset.running = '1';
    $('#startPanel').classList.add('hidden');
    startButton.disabled = false;
    startButton.textContent = '啟動星空';
    keepAwake();
    if (!cameraOk) showToast('已進入星圖模式；可稍後在瀏覽器設定中允許相機。', 4200);
    setTimeout(() => {
      if (sensorActive()) return;
      setPermission('#motionStatus', false, '方向感測');
      setText($('#sensorText'), '手動拖曳');
      document.body.classList.add('manual-mode');
      showToast('沒有偵測到方向感測器，可用手指拖曳畫面環顧星空。', 4600);
    }, 1800);
  }
});

// 更新後自動回到觀星：相機與定位不需點按；iPhone 的方向感測若需要重新允許，再請使用者點一下。
function consumeResumeFlag() {
  try {
    const at = Number(sessionStorage.getItem('sky-lens-resume'));
    sessionStorage.removeItem('sky-lens-resume');
    return at > 0 && Date.now() - at < 60000;
  } catch { return false; }
}

async function resumeAfterUpdate() {
  state.started = true;
  document.documentElement.dataset.running = '1';
  $('#startPanel').classList.add('hidden');
  if (typeof window.DeviceOrientationEvent !== 'undefined') state.tracker.start();
  await Promise.all([startCamera({ quiet: true }), locate()]);
  keepAwake();
  showToast('已更新到最新版，繼續觀星', 3000);
  setTimeout(() => {
    if (sensorActive()) return;
    if (typeof DeviceOrientationEvent?.requestPermission === 'function') {
      // iPhone 需要一次點按才能重新開啟方向感測。
      state.started = false;
      document.documentElement.dataset.running = '';
      $('#startPanel h1').textContent = '已更新到最新版';
      $('#startPanel p').textContent = '點一下「繼續觀星」，重新開啟方向感測。';
      startButton.textContent = '繼續觀星';
      $('#startPanel').classList.remove('hidden');
      return;
    }
    setPermission('#motionStatus', false, '方向感測');
    setText($('#sensorText'), '手動拖曳');
    document.body.classList.add('manual-mode');
  }, 1800);
}

document.addEventListener('visibilitychange', () => {
  if (document.hidden) return;
  state.dirty = true;
  refreshSky();
  if (!state.started) return;
  keepAwake();
  const track = state.stream?.getVideoTracks()[0];
  if (state.stream && (!track || track.readyState === 'ended')) startCamera();
  else if (state.stream && video.paused) video.play().catch(() => {});
});

// ---------- 工具列與設定 ----------
const LAYER_KEYS = { stars: 'stars', constellations: 'constellations', solarSystem: 'solarSystem', deepSky: 'deepSky' };
for (const button of document.querySelectorAll('[data-toggle]')) {
  const key = LAYER_KEYS[button.dataset.toggle];
  button.classList.toggle('active', settings.layers[key]);
  button.setAttribute('aria-pressed', String(settings.layers[key]));
  button.addEventListener('click', () => {
    settings.layers[key] = !settings.layers[key];
    button.classList.toggle('active', settings.layers[key]);
    button.setAttribute('aria-pressed', String(settings.layers[key]));
    saveSettings();
    state.dirty = true;
  });
}

function syncSettingsUi() {
  const fov = currentFov();
  $('#fovRange').value = fov;
  setText($('#fovOutput'), `${fov}°${settings.fov == null && state.autoFov ? ' 自動' : ''}`);
  $('#headingRange').value = state.headingOffset;
  setText($('#headingOutput'), `${state.headingOffset}°`);
  $('#magnitudeRange').value = settings.magnitudeLimit;
  setText($('#magnitudeOutput'), settings.magnitudeLimit.toFixed(1));
  $('#allConstellationsToggle').checked = settings.allConstellations;
}

$('#settingsButton').addEventListener('click', () => { $('#searchPanel').classList.add('hidden'); $('#settingsPanel').classList.toggle('hidden'); });
$('#closeSettings').addEventListener('click', () => $('#settingsPanel').classList.add('hidden'));
$('#fovRange').addEventListener('input', event => { settings.fov = Number(event.target.value); saveSettings(); syncSettingsUi(); state.dirty = true; });
$('#headingRange').addEventListener('input', event => {
  state.headingOffset = Number(event.target.value);
  storage.set('sky-lens-heading-offset', state.headingOffset);
  syncSettingsUi();
  state.dirty = true;
});
$('#magnitudeRange').addEventListener('input', event => {
  settings.magnitudeLimit = Number(event.target.value);
  starsActive = starCountFor(settings.magnitudeLimit);
  saveSettings(); syncSettingsUi(); refreshSky();
});
$('#allConstellationsToggle').addEventListener('change', event => { settings.allConstellations = event.target.checked; saveSettings(); state.dirty = true; });
$('#resetCalibration').addEventListener('click', () => {
  state.headingOffset = 0;
  settings.fov = null;
  storage.remove('sky-lens-heading-offset');
  saveSettings(); syncSettingsUi();
  state.dirty = true;
  showToast(state.autoFov ? `已重設：水平 0°、視野自動 ${state.autoFov}°` : '水平校正與視野已重設');
});
$('#relocateButton').addEventListener('click', async () => {
  showToast('正在重新定位…');
  const ok = await locate();
  showToast(ok ? '位置已更新' : '無法取得定位，暫用上次或預設位置');
});

// ---------- 搜尋 ----------
function altitudeOf(world) { return world ? Math.round(worldVectorToHorizontal(world).altitudeDeg) : null; }

function searchItems(query) {
  const m = state.skyMatrix, items = [];
  const push = (score, order, item) => { if (score < 99) items.push({ ...item, score, order }); };
  for (const info of CONSTELLATION_INFO) {
    const eq = toDateVector(info.raHours, info.decDeg);
    const weight = info.type === 'other' ? 3 : 1;
    push(matchScore(query, [info.nameZh, info.nameEn, info.code, ...info.aliases]), weight, {
      kind: 'constellation', code: info.code, type: info.type, nameZh: info.nameZh, subtitle: info.nameEn, icon: '✦', eq, world: m && worldFromEq(eq, m),
    });
  }
  for (const asterism of ASTERISMS) {
    const eq = toDateVector(asterism.raHours, asterism.decDeg);
    push(matchScore(query, [asterism.nameZh, asterism.nameEn, ...asterism.aliases]), 0, {
      kind: 'asterism', code: asterism.code, type: 'featured', nameZh: asterism.nameZh, subtitle: `${asterism.nameEn} · 星群`, icon: '✦', eq, world: m && worldFromEq(eq, m),
    });
  }
  for (const object of state.solar) {
    push(matchScore(query, [object.nameZh, object.name]), object.magnitude > 5 ? 2 : 0, { kind: 'solar', id: object.id, nameZh: object.nameZh, subtitle: '太陽系天體', icon: object.glyph || '☉', world: object.world });
  }
  if (query.trim()) {
    for (const [index, named] of starNames) {
      push(matchScore(query, [named.nameZh, named.name]), 2, { kind: 'star', index, nameZh: named.nameZh, subtitle: `${named.name} · 星等 ${starMag[index].toFixed(1)}`, icon: '✧', world: starWorldAt(index) });
    }
    for (const object of deepSky) {
      push(matchScore(query, [object.nameZh, object.name, ...(object.aliases || [])]), 2, { kind: 'fixed', eq: object.eq, nameZh: object.nameZh, subtitle: `${KIND_NAMES[object.kind]} · ${object.name}`, icon: glyphFor(object), world: object.world });
    }
  }
  const visible = item => (altitudeOf(item.world) ?? -90) > 0 ? 0 : 1;
  if (!query.trim()) {
    // 沒有輸入時：列出目前在地平線上的太陽系天體與主要星座。
    return items.filter(item => item.kind === 'solar' || item.kind === 'asterism' || item.type !== 'other')
      .sort((a, b) => visible(a) - visible(b) || a.order - b.order || (altitudeOf(b.world) ?? -90) - (altitudeOf(a.world) ?? -90))
      .slice(0, 18);
  }
  return items.sort((a, b) => a.score - b.score || visible(a) - visible(b) || a.order - b.order).slice(0, 18);
}

function renderSearchResults() {
  const list = $('#searchResults'), items = searchItems($('#searchInput').value);
  list.replaceChildren();
  if (!items.length) {
    const empty = document.createElement('div');
    empty.className = 'search-empty';
    empty.textContent = '找不到相符的星座或天體';
    list.append(empty);
    return;
  }
  for (const item of items) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = `search-result${item.type === 'zodiac' ? ' zodiac' : ''}`;
    const icon = document.createElement('span'), copy = document.createElement('div'), name = document.createElement('strong'), sub = document.createElement('small'), action = document.createElement('b');
    icon.textContent = item.icon;
    name.textContent = item.nameZh;
    const altitude = altitudeOf(item.world);
    sub.textContent = `${item.subtitle}${altitude == null ? '' : altitude > 0 ? ` · 高度 ${altitude}°` : ' · 在地平線下'}`;
    action.textContent = '導航';
    copy.append(name, sub);
    button.append(icon, copy, action);
    if (altitude != null && altitude <= 0) button.classList.add('below');
    button.addEventListener('click', () => startNavigation(item));
    list.append(button);
  }
}

$('#searchButton').addEventListener('click', () => {
  $('#settingsPanel').classList.add('hidden');
  $('#searchPanel').classList.remove('hidden');
  $('#searchInput').value = '';
  renderSearchResults();
  setTimeout(() => $('#searchInput').focus(), 80);
});
$('#closeSearch').addEventListener('click', () => $('#searchPanel').classList.add('hidden'));
$('#searchInput').addEventListener('input', renderSearchResults);
$('#searchForm').addEventListener('submit', event => { event.preventDefault(); $('#searchResults .search-result')?.click(); });
$('#cancelNavigation').addEventListener('click', () => { stopNavigation(); showToast('已停止導航'); });

// ---------- 線上星表 ----------
$('#onlineButton').addEventListener('click', async () => {
  if (!state.basis) { showToast('星圖尚未準備好'); return; }
  const button = $('#onlineButton'), icon = button.querySelector('span');
  button.disabled = true;
  icon.textContent = '…';
  try {
    const center = worldVectorToHorizontal(state.basis.forward);
    const now = new Date(), eq = horizontalToEquatorial(center.altitudeDeg, center.azimuthDeg, state.observer, now);
    // SIMBAD 使用 J2000（ICRS）：先把當日中心點換回 J2000 再查詢。
    const j2000 = toJ2000(eq.raHours, eq.decDeg);
    const results = await withTimeout(querySimbadCone(j2000.raHours, j2000.decDeg, 4, 100), 15000, '連線逾時');
    state.online = results.map(object => ({ ...object, eq: toDateVector(object.raHours, object.decDeg), world: null }));
    refreshSky(now);
    setText($('#onlineText'), String(state.online.length));
    button.classList.add('active');
    showToast(`已載入目前方向附近 ${state.online.length} 個 SIMBAD 天體`, 3600);
  } catch (error) {
    showToast(`線上星表無法載入：${error.message || '網路或跨網域限制'}`, 4400);
  } finally {
    button.disabled = false;
    icon.textContent = '⌕';
  }
});

// ---------- 安裝與其他 ----------
window.addEventListener('beforeinstallprompt', event => { event.preventDefault(); state.deferredInstall = event; $('#installButton').classList.remove('hidden'); });
$('#installButton').addEventListener('click', async () => {
  if (!state.deferredInstall) return;
  await state.deferredInstall.prompt();
  state.deferredInstall = null;
  $('#installButton').classList.add('hidden');
});

function tickClock() {
  setText($('#clock'), new Date().toLocaleTimeString('zh-TW', { hour12: false }));
  setTimeout(tickClock, 1000 - (Date.now() % 1000) + 5);
}

window.addEventListener('resize', resizeCanvas);
screen.orientation?.addEventListener?.('change', () => setTimeout(resizeCanvas, 150));
window.addEventListener('orientationchange', () => setTimeout(resizeCanvas, 180));
video.addEventListener('loadedmetadata', updateAutoFov);
video.addEventListener('resize', updateAutoFov);

setText($('#catalogText'), `${STAR_COUNT.toLocaleString('zh-TW')} 顆恆星／${DEEP_SKY.length} 個深空`);
const zodiacCount = CONSTELLATION_INFO.filter(item => item.type === 'zodiac').length, featuredCount = CONSTELLATION_INFO.filter(item => item.type === 'featured').length;
setText($('#constellationText'), `${CONSTELLATION_INFO.length} 個（${zodiacCount} 黃道＋${featuredCount} 指標）`);
setText($('#positionText'), `${state.observer.latitudeDeg.toFixed(4)}, ${state.observer.longitudeDeg.toFixed(4)}${state.observer.fallback ? '（預設）' : '（上次）'}`);

resizeCanvas();
syncSettingsUi();
refreshSky();
tickClock();
requestAnimationFrame(frame);
if (consumeResumeFlag()) resumeAfterUpdate();

// 測試與除錯用（不影響一般使用）。
window.skyLens = { state, settings, refreshSky, startNavigation, stopNavigation };
