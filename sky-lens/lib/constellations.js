// 星座分類、別名與搜尋。
import { CONSTELLATIONS } from './sky-data.js';

// 黃道十二宮：金黃色完整顯示。
export const ZODIAC_CODES = new Set(['Ari','Tau','Gem','Cnc','Leo','Vir','Lib','Sco','Sgr','Cap','Aqr','Psc']);

// 指標星座：藍色完整顯示（不含黃道星座）。
export const FEATURED_LABELS = new Map([
  ['Ori','獵戶座'], ['UMa','大熊座／北斗七星'], ['Cas','仙后座'], ['Cyg','天鵝座'], ['Cru','南十字座'], ['Lyr','天琴座'],
  ['Aql','天鷹座'], ['CMa','大犬座'], ['Boo','牧夫座'], ['Peg','飛馬座'], ['And','仙女座'],
]);

const ALIASES = {
  Ori:['獵戶','參宿'], UMa:['大熊'], Cas:['仙后','W星座'], Sco:['天蠍','蝎子座'], Cyg:['天鵝','北十字'], Lyr:['天琴','織女星座'],
  Aql:['天鷹','牛郎星座'], Tau:['金牛','牡牛座'], Gem:['雙子'], Cnc:['巨蟹'], Leo:['獅子'], Vir:['處女座','室女','處女'],
  Lib:['天秤'], Sgr:['射手座','人馬','射手'], Cap:['山羊座','摩羯'], Aqr:['水瓶座','寶瓶','水瓶'], Psc:['雙魚'],
  Ari:['牡羊座','白羊','牡羊'], Oph:['蛇夫'], Peg:['飛馬'], And:['仙女'], Per:['英仙'], Aur:['御夫'], CMa:['大犬','天狼星座'],
  CMi:['小犬'], Cru:['南十字'], Cen:['半人馬'], Hya:['長蛇'], Her:['武仙'], Boo:['牧夫'], CrB:['北冕'], Dra:['天龍'],
  UMi:['小熊','北極星座','小北斗'], Cep:['仙王'], Del:['海豚'], Cet:['鯨魚'], Eri:['波江'], Car:['船底'], Vel:['船帆'],
  Pup:['船尾'], Lup:['豺狼'], Crv:['烏鴉'], CVn:['獵犬'], Com:['后髮'], Tri:['三角'], Phe:['鳳凰'], Gru:['天鶴'], Tuc:['杜鵑'], Pav:['孔雀'],
};

export function constellationType(code) {
  if (ZODIAC_CODES.has(code)) return 'zodiac';
  if (FEATURED_LABELS.has(code)) return 'featured';
  return 'other';
}

// 以星座連線所有節點的球面平均作為導航中心。
function figureCenter(lines) {
  const seen = new Set();
  let x = 0, y = 0, z = 0;
  for (const line of lines) {
    for (let i = 0; i < line.length; i += 2) {
      const key = `${line[i]},${line[i + 1]}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const ra = line[i] * Math.PI / 180, dec = line[i + 1] * Math.PI / 180, c = Math.cos(dec);
      x += c * Math.cos(ra); y += c * Math.sin(ra); z += Math.sin(dec);
    }
  }
  const ra = Math.atan2(y, x) * 180 / Math.PI;
  return { raHours: (((ra % 360) + 360) % 360) / 15, decDeg: Math.atan2(z, Math.hypot(x, y)) * 180 / Math.PI };
}

export const CONSTELLATION_INFO = CONSTELLATIONS.map(item => ({
  code: item.code,
  nameZh: item.zh,
  nameEn: item.en,
  label: FEATURED_LABELS.get(item.code) || item.zh,
  type: constellationType(item.code),
  aliases: ALIASES[item.code] || [],
  ...figureCenter(item.lines),
  lines: item.lines,
}));
export const CONSTELLATION_BY_CODE = new Map(CONSTELLATION_INFO.map(item => [item.code, item]));

// 星群：北斗七星以七顆星的中心導航，並高亮大熊座連線。
export const ASTERISMS = [
  { id:'big-dipper', code:'UMa', nameZh:'北斗七星', nameEn:'Big Dipper', aliases:['北斗','杓子'], raHours:12.33, decDeg:55.58 },
];

export function normalizeSearchText(value) {
  return String(value || '').toLowerCase().normalize('NFKC').replace(/\s+/g, '').replace(/[座星]/g, '');
}

/** 依名稱、別名比對；0 完全相同、1 開頭相同、2 包含。 */
export function matchScore(query, values) {
  const needle = normalizeSearchText(query);
  let score = 99;
  for (const raw of values) {
    const value = normalizeSearchText(raw);
    if (!value) continue;
    if (!needle) score = Math.min(score, 10);
    else if (value === needle) score = Math.min(score, 0);
    else if (value.startsWith(needle)) score = Math.min(score, 1);
    else if (value.includes(needle)) score = Math.min(score, 2);
  }
  return score;
}
