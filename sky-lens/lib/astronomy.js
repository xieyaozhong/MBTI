// 天文座標換算：世界座標以 east / north / up 單位向量表示。
const DEG = Math.PI / 180;
const RAD = 180 / Math.PI;

export const degToRad = degrees => degrees * DEG;
export const radToDeg = radians => radians * RAD;
export const normalizeDegrees = degrees => { const value = degrees % 360; return value < 0 ? value + 360 : value; };
export const normalizeSignedDegrees = degrees => { const value = normalizeDegrees(degrees); return value > 180 ? value - 360 : value; };
export const dotWorld = (a, b) => a.east * b.east + a.north * b.north + a.up * b.up;
export const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

export const julianDate = date => date.getTime() / 86400000 + 2440587.5;

export function localSiderealTimeDeg(date, longitudeDeg) {
  const days = julianDate(date) - 2451545;
  const centuries = days / 36525;
  const gmst = 280.46061837 + 360.98564736629 * days + 0.000387933 * centuries * centuries - (centuries ** 3) / 38710000;
  return normalizeDegrees(gmst + longitudeDeg);
}

export function worldVectorToHorizontal(vector) {
  return {
    altitudeDeg: radToDeg(Math.atan2(vector.up, Math.hypot(vector.east, vector.north))),
    azimuthDeg: normalizeDegrees(radToDeg(Math.atan2(vector.east, vector.north))),
  };
}

export function horizontalToWorldVector(altitudeDeg, azimuthDeg) {
  const altitude = altitudeDeg * DEG, azimuth = azimuthDeg * DEG, horizontal = Math.cos(altitude);
  return { east: horizontal * Math.sin(azimuth), north: horizontal * Math.cos(azimuth), up: Math.sin(altitude) };
}

/** 赤經（小時）、赤緯（度）→ 赤道座標單位向量 [x, y, z]。 */
export function raDecToVector(raHours, decDeg) {
  const ra = raHours * 15 * DEG, dec = decDeg * DEG, c = Math.cos(dec);
  return [c * Math.cos(ra), c * Math.sin(ra), Math.sin(dec)];
}

export function vectorToRaDec([x, y, z]) {
  return { raHours: normalizeDegrees(radToDeg(Math.atan2(y, x))) / 15, decDeg: radToDeg(Math.atan2(z, Math.hypot(x, y))) };
}

/** J2000 → 觀測當日歲差矩陣（IAU 1976）。 */
export function precessionMatrix(date) {
  const T = (julianDate(date) - 2451545) / 36525;
  const arcsec = DEG / 3600;
  const zeta = (2306.2181 * T + 0.30188 * T * T + 0.017998 * T ** 3) * arcsec;
  const z = (2306.2181 * T + 1.09468 * T * T + 0.018203 * T ** 3) * arcsec;
  const theta = (2004.3109 * T - 0.42665 * T * T - 0.041833 * T ** 3) * arcsec;
  const cZe = Math.cos(zeta), sZe = Math.sin(zeta), cZ = Math.cos(z), sZ = Math.sin(z), cT = Math.cos(theta), sT = Math.sin(theta);
  return [
    cZe * cZ * cT - sZe * sZ, -sZe * cZ * cT - cZe * sZ, -cZ * sT,
    cZe * sZ * cT + sZe * cZ, -sZe * sZ * cT + cZe * cZ, -sZ * sT,
    cZe * sT, -sZe * sT, cT,
  ];
}

export function applyMatrix(m, [x, y, z]) {
  return [m[0] * x + m[1] * y + m[2] * z, m[3] * x + m[4] * y + m[5] * z, m[6] * x + m[7] * y + m[8] * z];
}

/** 當日赤道座標向量 → 地平座標（east, north, up）的旋轉矩陣。 */
export function equatorialToHorizontalMatrix(observer, date) {
  const L = localSiderealTimeDeg(date, observer.longitudeDeg) * DEG, phi = observer.latitudeDeg * DEG;
  const sL = Math.sin(L), cL = Math.cos(L), sP = Math.sin(phi), cP = Math.cos(phi);
  return [
    -sL, cL, 0,
    -cL * sP, -sL * sP, cP,
    cL * cP, sL * cP, sP,
  ];
}

export function multiplyMatrices(a, b) {
  const out = new Array(9);
  for (let row = 0; row < 3; row += 1) {
    for (let col = 0; col < 3; col += 1) {
      out[row * 3 + col] = a[row * 3] * b[col] + a[row * 3 + 1] * b[3 + col] + a[row * 3 + 2] * b[6 + col];
    }
  }
  return out;
}

/** 大氣折射（Saemundsson）：真實高度 → 視高度增量（度）。 */
export function refractionDeg(altitudeDeg) {
  if (altitudeDeg < -1.5 || altitudeDeg > 25) return 0;
  const h = Math.max(altitudeDeg, -1);
  return 1.02 / Math.tan((h + 10.3 / (h + 5.11)) * DEG) / 60;
}

/** 把地平向量的高度加上 delta（度），方位角不變。 */
export function liftVector(vector, deltaDeg) {
  if (!deltaDeg) return vector;
  const horizontal = Math.hypot(vector.east, vector.north);
  if (horizontal < 1e-9) return vector;
  const altitude = Math.atan2(vector.up, horizontal) + deltaDeg * DEG;
  const scale = Math.cos(altitude) / horizontal;
  return { east: vector.east * scale, north: vector.north * scale, up: Math.sin(altitude) };
}

/** 赤經（小時）、赤緯（度，當日座標）→ 地平座標，含大氣折射。 */
export function equatorialToHorizontal(raHours, decDeg, observer, date, { parallaxDeg = 0 } = {}) {
  const matrix = equatorialToHorizontalMatrix(observer, date);
  const [east, north, up] = applyMatrix(matrix, raDecToVector(raHours, decDeg));
  let world = { east, north, up };
  const geocentricAlt = radToDeg(Math.asin(clamp(up, -1, 1)));
  const topocentricAlt = geocentricAlt - parallaxDeg * Math.cos(geocentricAlt * DEG);
  world = liftVector(world, topocentricAlt - geocentricAlt + refractionDeg(topocentricAlt));
  return { ...worldVectorToHorizontal(world), world };
}

export function horizontalToEquatorial(altitudeDeg, azimuthDeg, observer, date) {
  const altitude = altitudeDeg * DEG, azimuth = azimuthDeg * DEG, latitude = observer.latitudeDeg * DEG;
  const sinDeclination = Math.sin(altitude) * Math.sin(latitude) + Math.cos(altitude) * Math.cos(latitude) * Math.cos(azimuth);
  const declination = Math.asin(clamp(sinDeclination, -1, 1));
  const hourAngle = Math.atan2(-Math.sin(azimuth) * Math.cos(altitude), Math.sin(altitude) * Math.cos(latitude) - Math.cos(altitude) * Math.sin(latitude) * Math.cos(azimuth));
  const rightAscensionDeg = normalizeDegrees(localSiderealTimeDeg(date, observer.longitudeDeg) - radToDeg(hourAngle));
  return { raHours: rightAscensionDeg / 15, decDeg: radToDeg(declination) };
}

/** 透視投影；verticalFovDeg 為螢幕垂直視野。 */
export function projectWorldToScreen(target, basis, width, height, focalLength) {
  const depth = dotWorld(target, basis.forward);
  if (depth <= 0.12) return null;
  return {
    x: width / 2 + (dotWorld(target, basis.right) / depth) * focalLength,
    y: height / 2 - (dotWorld(target, basis.up) / depth) * focalLength,
    depth,
  };
}

export const focalLengthFor = (height, verticalFovDeg) => height / (2 * Math.tan((verticalFovDeg * DEG) / 2));

export function angularSeparationDeg(a, b) {
  return radToDeg(Math.acos(clamp(dotWorld(a, b), -1, 1)));
}

const CARDINALS = ['北', '東北', '東', '東南', '南', '西南', '西', '西北'];
export const cardinalName = azimuthDeg => CARDINALS[Math.round(normalizeDegrees(azimuthDeg) / 45) % 8];
