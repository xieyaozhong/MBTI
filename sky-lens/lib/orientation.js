// 方向感測：把 deviceorientation 轉成四元數，在旋轉空間中平滑，避免手機直立或仰望時的萬向鎖跳動。
// iPhone 使用陀螺儀的相對 alpha，再以 webkitCompassHeading 緩慢校正北方，畫面更穩定。
import { normalizeDegrees, normalizeSignedDegrees } from './astronomy.js';

const DEG = Math.PI / 180;

export function multiply(a, b) {
  return {
    w: a.w * b.w - a.x * b.x - a.y * b.y - a.z * b.z,
    x: a.w * b.x + a.x * b.w + a.y * b.z - a.z * b.y,
    y: a.w * b.y - a.x * b.z + a.y * b.w + a.z * b.x,
    z: a.w * b.z + a.x * b.y - a.y * b.x + a.z * b.w,
  };
}

export function axisAngle(x, y, z, degrees) {
  const half = degrees * DEG / 2, s = Math.sin(half);
  return { w: Math.cos(half), x: x * s, y: y * s, z: z * s };
}

/** W3C DeviceOrientation（Z-X'-Y''）→ 裝置到地面座標（東、北、上）的四元數。 */
export const fromEuler = (alpha, beta, gamma) => multiply(multiply(axisAngle(0, 0, 1, alpha), axisAngle(1, 0, 0, beta)), axisAngle(0, 1, 0, gamma));

export function rotate(q, v) {
  const { w, x, y, z } = q;
  const ix = w * v.x + y * v.z - z * v.y;
  const iy = w * v.y + z * v.x - x * v.z;
  const iz = w * v.z + x * v.y - y * v.x;
  const iw = -x * v.x - y * v.y - z * v.z;
  return {
    east: ix * w + iw * -x + iy * -z - iz * -y,
    north: iy * w + iw * -y + iz * -x - ix * -z,
    up: iz * w + iw * -z + ix * -y - iy * -x,
  };
}

export function angleBetween(a, b) {
  const dot = Math.min(1, Math.abs(a.w * b.w + a.x * b.x + a.y * b.y + a.z * b.z));
  return 2 * Math.acos(dot) / DEG;
}

export function slerp(a, b, t) {
  let { w, x, y, z } = b;
  let cos = a.w * w + a.x * x + a.y * y + a.z * z;
  if (cos < 0) { w = -w; x = -x; y = -y; z = -z; cos = -cos; }
  if (cos > 0.9995) {
    const out = { w: a.w + (w - a.w) * t, x: a.x + (x - a.x) * t, y: a.y + (y - a.y) * t, z: a.z + (z - a.z) * t };
    const length = Math.hypot(out.w, out.x, out.y, out.z) || 1;
    return { w: out.w / length, x: out.x / length, y: out.y / length, z: out.z / length };
  }
  const angle = Math.acos(cos), sin = Math.sin(angle);
  const s0 = Math.sin((1 - t) * angle) / sin, s1 = Math.sin(t * angle) / sin;
  return { w: a.w * s0 + w * s1, x: a.x * s0 + x * s1, y: a.y * s0 + y * s1, z: a.z * s0 + z * s1 };
}

/** 由裝置四元數與螢幕旋轉角，求相機的 forward / right / up（世界座標）。 */
export function basisFromQuaternion(q, screenAngleDeg = 0) {
  const t = screenAngleDeg * DEG, c = Math.cos(t), s = Math.sin(t);
  return {
    forward: rotate(q, { x: 0, y: 0, z: -1 }),
    right: rotate(q, { x: c, y: -s, z: 0 }),
    up: rotate(q, { x: s, y: c, z: 0 }),
  };
}

export class OrientationTracker {
  constructor() {
    this.target = null;
    this.mode = 'none';
    this.accuracy = null;
    this.compassOffset = null;
    this.sawAbsolute = false;
    this.lastEventAt = 0;
    this.handle = this.handle.bind(this);
  }

  start() {
    this.stop();
    window.addEventListener('deviceorientationabsolute', this.handle, { capture: true, passive: true });
    window.addEventListener('deviceorientation', this.handle, { capture: true, passive: true });
  }

  stop() {
    window.removeEventListener('deviceorientationabsolute', this.handle, { capture: true });
    window.removeEventListener('deviceorientation', this.handle, { capture: true });
  }

  handle(event) {
    const { beta, gamma } = event;
    if (!Number.isFinite(beta) || !Number.isFinite(gamma)) return;
    const compass = event.webkitCompassHeading;
    const ios = Number.isFinite(compass) && compass >= 0;
    if (event.type === 'deviceorientationabsolute') this.sawAbsolute = true;
    else if (this.sawAbsolute && !ios) return;

    let alpha = Number.isFinite(event.alpha) ? event.alpha : null;
    if (ios) {
      if (alpha == null) alpha = 360 - compass;
      const sample = normalizeDegrees(360 - compass - alpha);
      // 手機前傾 15°–88° 時，羅盤方向與鏡頭方向一致，才用來修正北方。
      const reliable = beta > 15 && beta < 88 && Math.abs(gamma) < 30;
      if (this.compassOffset == null) this.compassOffset = sample;
      else if (reliable) {
        const diff = normalizeSignedDegrees(sample - this.compassOffset);
        this.compassOffset = normalizeDegrees(this.compassOffset + diff * (Math.abs(diff) > 25 ? 0.15 : 0.035));
      }
      alpha += this.compassOffset;
      this.mode = 'ios';
      this.accuracy = Number.isFinite(event.webkitCompassAccuracy) ? event.webkitCompassAccuracy : null;
    } else {
      if (alpha == null) return;
      this.mode = event.type === 'deviceorientationabsolute' || event.absolute ? 'absolute' : 'relative';
    }
    this.target = fromEuler(alpha, beta, gamma);
    this.lastEventAt = performance.now();
  }

  get label() {
    if (this.mode === 'ios') return this.accuracy != null && (this.accuracy < 0 || this.accuracy > 25) ? 'iPhone 羅盤（需校正）' : 'iPhone 羅盤＋陀螺儀';
    if (this.mode === 'absolute') return '絕對方向';
    if (this.mode === 'relative') return '相對方向（請手動校正）';
    return '尚未啟動';
  }
}
