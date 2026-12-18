'use strict';
/* フィッシングナビ PWA（方面ランキング版）
   データ出典:
   - 漁港一覧: 水産庁「漁港一覧」令和8年4月1日現在 / 座標: 国土交通省 国土数値情報 漁港データ C09-06
   - 天気・風・波・海水温: Open-Meteo (forecast / marine API)。市町村検索も Open-Meteo Geocoding
   - 道路経路: OSRM 公開API (router.project-osrm.org)。取れない場合は直線距離からの推定と明記
   - 潮汐: tide736.net（海上保安庁 書誌第742号 日本沿岸潮汐調和定数表に基づく推算）
   - 釣果: data/catch-data.json（GitHub Actionsが毎日収集するスナップショット。生成日時・出典・報告日付き） */
const $ = s => document.querySelector(s);
const $$ = s => [...document.querySelectorAll(s)];
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const store = {
  get(k, d) { try { const v = localStorage.getItem('fn_' + k); return v ? JSON.parse(v) : d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem('fn_' + k, JSON.stringify(v)); } catch {} }
};
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
function fmtDate(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
function todayStr(offset = 0) { const d = new Date(); d.setDate(d.getDate() + offset); return fmtDate(d); }
function dateLabel(ds) {
  const d = new Date(ds + 'T00:00:00');
  return `${d.getMonth() + 1}/${d.getDate()}(${'日月火水木金土'[d.getDay()]})`;
}
function haversine(lat1, lon1, lat2, lon2) {
  const R = 6371, rad = x => x * Math.PI / 180;
  const dLat = rad(lat2 - lat1), dLon = rad(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}
function bearingArrow(lat1, lon1, lat2, lon2) {
  const rad = x => x * Math.PI / 180;
  const y = Math.sin(rad(lon2 - lon1)) * Math.cos(rad(lat2));
  const x = Math.cos(rad(lat1)) * Math.sin(rad(lat2)) - Math.sin(rad(lat1)) * Math.cos(rad(lat2)) * Math.cos(rad(lon2 - lon1));
  const deg = (Math.atan2(y, x) * 180 / Math.PI + 360) % 360;
  const dirs = [['↑','北'],['↗','北東'],['→','東'],['↘','南東'],['↓','南'],['↙','南西'],['←','西'],['↖','北西']];
  return dirs[Math.round(deg / 45) % 8];
}

/* 海域（方面）定義: 中心座標と対象都道府県で漁港を割り当てる。
   group: ferry判定用（hokkaido / okinawa / islands は本州・四国・九州と地続きでない） */
const REGION_DEFS = {
  'west':            {prefs:['秋田県'], center:[40.05,139.90]},
  'northwest':       {prefs:['青森県'], center:[40.85,140.05]},
  'mutsu':           {prefs:['青森県'], center:[40.90,140.90]},
  'shimokita':       {prefs:['青森県'], center:[41.25,141.00]},
  'pacific':         {prefs:['青森県','岩手県'], center:[40.60,141.60]},
  'expedition':      {prefs:['岩手県'], center:[39.20,141.95]},
  'hokkaido-north':  {prefs:['北海道'], center:[44.60,142.60], group:'hokkaido'},
  'hokkaido-east':   {prefs:['北海道'], center:[42.90,144.60], group:'hokkaido'},
  'hokkaido-pacific':{prefs:['北海道'], center:[42.45,141.20], group:'hokkaido'},
  'hokkaido-south':  {prefs:['北海道'], center:[41.80,140.40], group:'hokkaido'},
  'hokkaido-sea':    {prefs:['北海道'], center:[43.30,140.60], group:'hokkaido'},
  'akita-south':     {prefs:['秋田県'], center:[39.45,140.00]},
  'yamagata':        {prefs:['山形県'], center:[38.85,139.85]},
  'miyagi-north':    {prefs:['宮城県'], center:[38.65,141.45]},
  'miyagi-sendai':   {prefs:['宮城県'], center:[38.25,141.10]},
  'fukushima':       {prefs:['福島県'], center:[37.30,141.05]},
  'ibaraki':         {prefs:['茨城県'], center:[36.20,140.65]},
  'chiba-outer':     {prefs:['千葉県'], center:[35.15,140.35]},
  'chiba-bay':       {prefs:['千葉県'], center:[35.35,139.90]},
  'tokyo-bay':       {prefs:['東京都','神奈川県','千葉県'], center:[35.45,139.75]},
  'sagami':          {prefs:['神奈川県'], center:[35.20,139.35]},
  'izu':             {prefs:['静岡県'], center:[34.85,138.95]},
  'suruga':          {prefs:['静岡県'], center:[35.00,138.50]},
  'enshu':           {prefs:['静岡県'], center:[34.70,137.80]},
  'ise-bay':         {prefs:['愛知県','三重県'], center:[34.85,136.90]},
  'mie-south':       {prefs:['三重県'], center:[34.10,136.20]},
  'kii-south':       {prefs:['和歌山県'], center:[33.65,135.70]},
  'kii-east':        {prefs:['和歌山県'], center:[34.15,135.15]},
  'osaka-bay':       {prefs:['大阪府','兵庫県'], center:[34.55,135.25]},
  'harima':          {prefs:['兵庫県','香川県'], center:[34.55,134.60]},
  'tokushima':       {prefs:['徳島県'], center:[33.95,134.60]},
  'setouchi-central':{prefs:['岡山県','広島県','香川県','愛媛県'], center:[34.30,133.20]},
  'setouchi-west':   {prefs:['広島県','山口県','大分県'], center:[33.95,132.00]},
  'ehime-west':      {prefs:['愛媛県'], center:[33.30,132.30]},
  'kochi':           {prefs:['高知県'], center:[33.45,133.60]},
  'niigata':         {prefs:['新潟県'], center:[37.85,139.05]},
  'toyama':          {prefs:['富山県'], center:[36.85,137.20]},
  'ishikawa':        {prefs:['石川県'], center:[37.30,136.90]},
  'fukui':           {prefs:['福井県'], center:[35.65,135.85]},
  'kyoto-sea':       {prefs:['京都府','兵庫県'], center:[35.60,135.10]},
  'tottori':         {prefs:['鳥取県'], center:[35.50,133.60]},
  'shimane':         {prefs:['島根県'], center:[35.20,132.40]},
  'yamaguchi-sea':   {prefs:['山口県'], center:[34.35,131.10]},
  'genkai':          {prefs:['福岡県','佐賀県'], center:[33.85,130.40]},
  'ariake':          {prefs:['佐賀県','長崎県','熊本県','福岡県'], center:[32.95,130.35]},
  'amakusa':         {prefs:['熊本県'], center:[32.45,130.20]},
  'nagasaki':        {prefs:['長崎県'], center:[32.85,129.75]},
  'oita-pacific':    {prefs:['大分県'], center:[32.95,131.90]},
  'miyazaki':        {prefs:['宮崎県'], center:[32.35,131.65]},
  'kagoshima':       {prefs:['鹿児島県'], center:[31.35,130.60]},
  'kagoshima-islands':{prefs:['鹿児島県'], center:[29.20,129.80], group:'islands'},
  'okinawa':         {prefs:['沖縄県'], center:[26.50,127.90], group:'okinawa'}
};
const SPECIES = [
  ['none','指定なし',null],
  ['ainame','アイナメ',/アイナメ/],
  ['soi-mebaru','ソイ・メバル',/ソイ|メバル|カサゴ/],
  ['aji','アジ',/アジ/],
  ['madai','マダイ',/マダイ|真鯛/],
  ['kurodai','クロダイ',/クロダイ|チヌ|黒鯛/],
  ['hirame','ヒラメ',/ヒラメ/],
  ['seabass','シーバス',/シーバス|スズキ|フッコ|セイゴ/],
  ['ika','イカ',/イカ/],
  ['karei','カレイ',/カレイ/],
  ['aomono','青物',/ブリ|イナダ|ワラサ|サワラ|サゴシ|カンパチ|ヒラマサ|マグロ|カツオ|シイラ/]
];
const DEFAULT_ORIGIN = {kind:'muni', label:'大館市', pref:'秋田県', lat:40.27178, lng:140.55756};
let PORTS = [], STATIONS = [], DETAIL = null, CATCH = null;
let origin = store.get('origin2', DEFAULT_ORIGIN);
let prefs = store.get('guidePrefs', {mode:'all', capMin:null});
let speciesIds = new Set(store.get('speciesList', null) ||
  (store.get('species', 'none') !== 'none' ? [store.get('species', 'none')] : []));
let selectedDate = todayStr();
let favorites = new Set(store.get('favorites', []));
let lastDirections = null; // 計算結果キャッシュ（方面カード描画・カレンダー用）
let computeSeq = 0;
let openRegionId = null;

function originGroup(o) {
  if (o.lat > 41.6 || (o.lat > 41.3 && o.lng > 140.9)) return 'hokkaido';
  if (o.lat < 28.5 && o.lng < 131) return 'okinawa';
  return 'main';
}
function ferryRequired(regionId) {
  const g = REGION_DEFS[regionId]?.group || 'main';
  const og = originGroup(origin);
  if (g === og) return false;
  return g !== 'main' || og !== 'main';
}
function assignRegion(port) {
  let best = null, bestD = 1e9;
  for (const [id, def] of Object.entries(REGION_DEFS)) {
    if (!def.prefs.includes(port.pref)) continue;
    const d = haversine(port.lat, port.lon, def.center[0], def.center[1]);
    if (d < bestD) { bestD = d; best = id; }
  }
  return best;
}
function researchedArea(port) {
  if (!DETAIL) return null;
  return DETAIL.researched_areas.find(a => a.pref === port.pref && a.munis.includes(port.muni)) || null;
}
function nearestStation(port) {
  let best = null, bestD = 1e9;
  for (const s of STATIONS) {
    const d = haversine(port.lat, port.lon, s.lat, s.lon);
    if (d < bestD) { bestD = d; best = s; }
  }
  return best ? {...best, distKm: bestD} : null;
}

/* ---------- 外部API（キャッシュ付き） ---------- */
async function fetchJson(url, cacheKey, ttlMs) {
  if (cacheKey) {
    const hit = store.get('cache_' + cacheKey, null);
    if (hit && Date.now() - hit.at < ttlMs) return hit.data;
  }
  const res = await fetch(url);
  if (!res.ok) throw new Error('HTTP ' + res.status);
  const data = await res.json();
  if (cacheKey) store.set('cache_' + cacheKey, {at: Date.now(), data});
  return data;
}
const OM_TTL = 3 * 3600 * 1000;
// 予備の天気源: MET Norway (api.met.no, ECMWFモデル)。Open-Meteoが上限等で
// 取得できないときだけ使う。波・突風は日本付近では取れない。
async function fetchMetNorway(p) {
  const url = `https://api.met.no/weatherapi/locationforecast/2.0/compact?lat=${p.lat.toFixed(3)}&lon=${p.lon.toFixed(3)}`;
  const data = await fetchJson(url, 'metno_' + p.key + '_' + todayStr(), OM_TTL);
  const hourly = {time: [], temperature_2m: [], precipitation_probability: [],
    weather_code: [], wind_speed_10m: [], wind_direction_10m: [], wind_gusts_10m: []};
  for (const ts of data?.properties?.timeseries || []) {
    const jst = new Date(new Date(ts.time).getTime() + 9 * 3600 * 1000);
    const pad = n => String(n).padStart(2, '0');
    hourly.time.push(`${jst.getUTCFullYear()}-${pad(jst.getUTCMonth() + 1)}-${pad(jst.getUTCDate())}T${pad(jst.getUTCHours())}:00`);
    const d = ts.data?.instant?.details || {};
    hourly.temperature_2m.push(d.air_temperature ?? null);
    const amt = ts.data?.next_1_hours?.details?.precipitation_amount;
    hourly.precipitation_probability.push(amt == null ? null : Math.min(100, amt * 60));
    hourly.weather_code.push(null);
    hourly.wind_speed_10m.push(d.wind_speed ?? null);
    hourly.wind_direction_10m.push(d.wind_from_direction ?? null);
    hourly.wind_gusts_10m.push(null);
  }
  return {hourly};
}

// points: [{key, lat, lon}] → Map key -> {days: Map date -> {wind,gust,wave,precip,temp,sst,code}}
async function fetchWeather(points) {
  const out = new Map();
  for (let i = 0; i < points.length; i += 13) {
    const batch = points.slice(i, i + 13);
    const lats = batch.map(p => p.lat.toFixed(3)).join(',');
    const lons = batch.map(p => p.lon.toFixed(3)).join(',');
    const keyBase = batch.map(p => p.key).join('-') + '_' + todayStr();
    const fcUrl = `https://api.open-meteo.com/v1/forecast?latitude=${lats}&longitude=${lons}` +
      `&hourly=temperature_2m,precipitation_probability,weather_code,wind_speed_10m,wind_direction_10m,wind_gusts_10m` +
      `&forecast_days=7&timezone=Asia%2FTokyo&wind_speed_unit=ms`;
    const marUrl = `https://marine-api.open-meteo.com/v1/marine?latitude=${lats}&longitude=${lons}` +
      `&hourly=wave_height,sea_surface_temperature&forecast_days=7&timezone=Asia%2FTokyo`;
    let fc = null, mar = null;
    try { fc = await fetchJson(fcUrl, 'wfc2_' + keyBase, OM_TTL); } catch {}
    try { mar = await fetchJson(marUrl, 'wmar_' + keyBase, OM_TTL); } catch {}
    const fcArr = Array.isArray(fc) ? fc : (fc ? [fc] : []);
    const marArr = Array.isArray(mar) ? mar : (mar ? [mar] : []);
    for (let j = 0; j < batch.length; j++) {
      let fcOne = fcArr[j];
      if (!fcOne?.hourly?.time?.length) {
        try { fcOne = await fetchMetNorway(batch[j]); } catch {}
      }
      out.set(batch[j].key, summarizeHourly(fcOne, marArr[j]));
    }
  }
  return out;
}

// 気象庁の警報・注意報（サイト表示用JSON。仕様変更の可能性あり、取れないときは表示しない）
const PREF_OFFICES = {
  '北海道':['011000','012000','013000','014030','014100','015000','016000','017000'],
  '青森県':['020000'],'岩手県':['030000'],'宮城県':['040000'],'秋田県':['050000'],
  '山形県':['060000'],'福島県':['070000'],'茨城県':['080000'],'栃木県':['090000'],
  '群馬県':['100000'],'埼玉県':['110000'],'千葉県':['120000'],'東京都':['130000'],
  '神奈川県':['140000'],'新潟県':['150000'],'富山県':['160000'],'石川県':['170000'],
  '福井県':['180000'],'山梨県':['190000'],'長野県':['200000'],'岐阜県':['210000'],
  '静岡県':['220000'],'愛知県':['230000'],'三重県':['240000'],'滋賀県':['250000'],
  '京都府':['260000'],'大阪府':['270000'],'兵庫県':['280000'],'奈良県':['290000'],
  '和歌山県':['300000'],'鳥取県':['310000'],'島根県':['320000'],'岡山県':['330000'],
  '広島県':['340000'],'山口県':['350000'],'徳島県':['360000'],'香川県':['370000'],
  '愛媛県':['380000'],'高知県':['390000'],'福岡県':['400000'],'佐賀県':['410000'],
  '長崎県':['420000'],'熊本県':['430000'],'大分県':['440000'],'宮崎県':['450000'],
  '鹿児島県':['460100'],'沖縄県':['471000']
};
const WARNING_NAMES = {
  '02':'暴風雪警報','03':'大雨警報','04':'洪水警報','05':'暴風警報','06':'大雪警報',
  '07':'波浪警報','08':'高潮警報','09':'土砂災害警報','10':'大雨注意報','12':'大雪注意報',
  '13':'風雪注意報','14':'雷注意報','15':'強風注意報','16':'波浪注意報','18':'洪水注意報',
  '19':'高潮注意報','29':'土砂災害注意報','32':'暴風雪特別警報','33':'大雨特別警報',
  '35':'暴風特別警報','36':'大雪特別警報','37':'波浪特別警報','38':'高潮特別警報','39':'土砂災害特別警報'
};
async function fetchWarnings(prefs) {
  const out = new Map();
  await Promise.all([...new Set(prefs)].map(async pref => {
    const names = new Set();
    for (const office of PREF_OFFICES[pref] || []) {
      try {
        const data = await fetchJson(
          `https://www.jma.go.jp/bosai/warning/data/warning/${office}.json`,
          'jmawarn_' + office, 30 * 60 * 1000);
        for (const at of data?.areaTypes || [])
          for (const area of at.areas || [])
            for (const w of area.warnings || [])
              if (w.status !== '解除' && WARNING_NAMES[w.code]) names.add(WARNING_NAMES[w.code]);
      } catch {}
    }
    out.set(pref, [...names]);
  }));
  return out;
}
const WIND_DIRS = ['北','北北東','北東','東北東','東','東南東','南東','南南東','南','南南西','南西','西南西','西','西北西','北西','北北西'];
function windLabel(day) {
  if (!day || day.wind == null) return '風—';
  if (day.windDir == null) return `風${day.wind.toFixed(1)}m/s`;
  const name = WIND_DIRS[Math.round(day.windDir / 22.5) % 16];
  const arrow = '↑↗→↘↓↙←↖'[Math.round(((day.windDir + 180) % 360) / 45) % 8];
  return `${name}の風${day.wind.toFixed(1)}m/s${arrow}`;
}
function summarizeHourly(fc, mar) {
  // まずめ前後（4〜9時・15〜20時）の時間別値で日ごとに集計する
  const days = new Map();
  const get = ds => {
    if (!days.has(ds)) days.set(ds, {winds:[], windVec:[0,0], gust:null, wave:null, precip:null, temps:[], ssts:[], code:null});
    return days.get(ds);
  };
  const fh = fc?.hourly;
  if (fh?.time) fh.time.forEach((t, i) => {
    const h = +t.slice(11, 13);
    if (!((h >= 4 && h <= 9) || (h >= 15 && h <= 20))) return;
    const d = get(t.slice(0, 10));
    if (fh.wind_speed_10m?.[i] != null) {
      d.winds.push(fh.wind_speed_10m[i]);
      const dir = fh.wind_direction_10m?.[i];
      if (dir != null) { const r = dir * Math.PI / 180; d.windVec[0] += Math.sin(r) * fh.wind_speed_10m[i]; d.windVec[1] += Math.cos(r) * fh.wind_speed_10m[i]; }
    }
    if (fh.wind_gusts_10m?.[i] != null) d.gust = Math.max(d.gust ?? 0, fh.wind_gusts_10m[i]);
    if (fh.precipitation_probability?.[i] != null) d.precip = Math.max(d.precip ?? 0, fh.precipitation_probability[i]);
    if (fh.temperature_2m?.[i] != null) d.temps.push(fh.temperature_2m[i]);
    if (d.code == null && fh.weather_code?.[i] != null) d.code = fh.weather_code[i];
  });
  const mh = mar?.hourly;
  if (mh?.time) mh.time.forEach((t, i) => {
    const h = +t.slice(11, 13);
    if (!((h >= 4 && h <= 9) || (h >= 15 && h <= 20))) return;
    const d = get(t.slice(0, 10));
    if (mh.wave_height?.[i] != null) d.wave = Math.max(d.wave ?? 0, mh.wave_height[i]);
    if (mh.sea_surface_temperature?.[i] != null) d.ssts.push(mh.sea_surface_temperature[i]);
  });
  const avg = a => a.length ? a.reduce((s, v) => s + v, 0) / a.length : null;
  const result = new Map();
  for (const [ds, d] of days) {
    result.set(ds, {
      wind: avg(d.winds),
      windDir: (d.windVec[0] || d.windVec[1]) ? (Math.atan2(d.windVec[0], d.windVec[1]) * 180 / Math.PI + 360) % 360 : null,
      gust: d.gust, wave: d.wave, precip: d.precip,
      temp: avg(d.temps), sst: avg(d.ssts), code: d.code
    });
  }
  return result;
}
// OSRM table: origin -> destinations [{key,lat,lon}] → Map key -> {km, min, routed}
async function fetchRoutes(dests) {
  const out = new Map();
  const coords = [`${origin.lng},${origin.lat}`, ...dests.map(d => `${d.lon},${d.lat}`)].join(';');
  const url = `https://router.project-osrm.org/table/v1/driving/${coords}?sources=0&annotations=distance,duration`;
  try {
    const data = await fetchJson(url, 'osrm_' + origin.lat.toFixed(3) + '_' + origin.lng.toFixed(3) + '_' + dests.map(d => d.key).join('-'), 7 * 24 * 3600 * 1000);
    dests.forEach((d, i) => {
      const dist = data.distances?.[0]?.[i + 1];
      const dur = data.durations?.[0]?.[i + 1];
      if (dist != null && dur != null) out.set(d.key, {km: dist / 1000, min: dur / 60, routed: true});
    });
  } catch {}
  for (const d of dests) {
    if (!out.has(d.key)) {
      const straight = haversine(origin.lat, origin.lng, d.lat, d.lon);
      const km = straight * 1.35;
      out.set(d.key, {km, min: km / 45 * 60, routed: false});
    }
  }
  return out;
}

/* ---------- スコアリング ---------- */
function comfortScore(day) {
  if (!day || (day.wind == null && day.wave == null)) return {score: 50, danger: false, unknown: true};
  let s = 100;
  if (day.wind != null) s -= Math.max(0, day.wind - 3) * 6;
  if (day.gust != null) s -= Math.max(0, day.gust - 10) * 3;
  if (day.wave != null) s -= Math.max(0, day.wave - 0.3) * 25;
  if (day.precip != null) s -= day.precip * 0.15;
  if (day.temp != null && day.temp < 0) s -= 5;
  if (day.temp != null && day.temp > 30) s -= 5;
  const danger = (day.gust != null && day.gust >= 15) || (day.wind != null && day.wind >= 12) ||
                 (day.wave != null && day.wave >= 2.5);
  return {score: Math.round(clamp(s, 0, 100)), danger, unknown: false};
}
function catchReportsFor(regionId) {
  if (!CATCH) return [];
  const sps = SPECIES.filter(s => speciesIds.has(s[0]));
  const today = new Date(todayStr() + 'T00:00:00');
  return CATCH.reports
    .filter(r => r[0] === regionId)
    .map(r => ({
      regionId: r[0], date: r[1], species: r[2], kind: r[3], area: r[4], detail: r[5],
      sourceName: r[6], sourceUrl: r[7], reliability: r[8] ?? 0.5, reliabilityLabel: r[9] || '',
      ageDays: Math.round((today - new Date(r[1] + 'T00:00:00')) / 86400000)
    }))
    .filter(r => r.ageDays >= 0 && r.ageDays <= 30)
    .filter(r => prefs.mode === 'all' || r.kind === prefs.mode)
    .filter(r => !sps.length || sps.some(sp => sp[2].test(r.species || '')));
}
function catchScore(regionId) {
  const reports = catchReportsFor(regionId);
  const region = CATCH?.regions.find(r => r.id === regionId);
  if (!reports.length) {
    return {
      score: 40, reports, unconfirmed: true,
      label: !speciesIds.size ? '釣果未確認（30日以内）' : '選んだ魚種の釣果未確認（30日以内）',
      collectedCount: region?.collectedCount ?? 0
    };
  }
  // 報告量（信頼度と新しさで重み付け）・新しさ・サイズ/匹数・出典信頼度で差をつける
  let weighted = 0, relSum = 0, sizeBonus = 0;
  for (const r of reports) {
    const decay = Math.exp(-r.ageDays / 14);
    weighted += r.reliability * decay;
    relSum += r.reliability;
    const cm = [...(r.detail || '').matchAll(/(\d+(?:\.\d+)?)\s*cm/g)].map(m => +m[1]);
    const cnt = [...(r.detail || '').matchAll(/(\d+)\s*(?:匹|枚|尾)/g)].map(m => +m[1]);
    const b = (cm.length ? Math.min(8, Math.max(...cm) / 8) : 0) +
              (cnt.length ? Math.min(7, Math.log2(1 + Math.max(...cnt)) * 1.5) : 0);
    sizeBonus = Math.max(sizeBonus, b * decay);
  }
  const latestAge = Math.min(...reports.map(r => r.ageDays));
  const volume = Math.min(25, 8 * Math.log2(1 + weighted));
  const freshness = 20 * Math.exp(-latestAge / 10);
  const reliability = 15 * (relSum / reports.length);
  const score = Math.round(clamp(25 + volume + freshness + sizeBonus + reliability, 5, 97));
  const latest = reports.slice().sort((a, b) => a.ageDays - b.ageDays)[0];
  return {score, reports, unconfirmed: false, latest, latestAge, collectedCount: region?.collectedCount ?? 0};
}
function travelScore(route) {
  return Math.round(clamp(100 - route.min / 3, 0, 100));
}
function markOf(score) {
  if (score >= 75) return ['◎', 'mark-good'];
  if (score >= 55) return ['○', 'mark-mid'];
  if (score >= 40) return ['△', 'mark-mid'];
  return ['×', 'mark-bad'];
}
function routeLabel(route) {
  const h = Math.floor(route.min / 60), m = Math.round(route.min % 60);
  const time = h > 0 ? `約${h}時間${m ? m + '分' : ''}` : `約${m}分`;
  return route.routed
    ? `道路約${Math.round(route.km)}km・車で${time}（OSRM経路）`
    : `推定約${Math.round(route.km)}km・車で${time}（直線距離からの推定）`;
}

/* ---------- 方面ランキング計算 ---------- */
async function computeDirections() {
  const seq = ++computeSeq;
  // 海域ごとに最寄り港を求め、直線320km以内の海域を候補にする
  const byRegion = new Map();
  for (const p of PORTS) {
    if (!p.regionId || !p.lat) continue;
    const d = haversine(origin.lat, origin.lng, p.lat, p.lon);
    if (!byRegion.has(p.regionId)) byRegion.set(p.regionId, []);
    byRegion.get(p.regionId).push({...p, straightKm: d});
  }
  const candidates = [];
  for (const [regionId, ports] of byRegion) {
    ports.sort((a, b) => a.straightKm - b.straightKm);
    if (ports[0].straightKm <= 340) candidates.push({regionId, ports, nearest: ports[0]});
  }
  candidates.sort((a, b) => a.nearest.straightKm - b.nearest.straightKm);
  const top = candidates.slice(0, 14);
  const [routes, weather, warnings] = await Promise.all([
    fetchRoutes(top.map(c => ({key: c.regionId, lat: c.nearest.lat, lon: c.nearest.lon}))),
    fetchWeather(top.map(c => ({key: c.regionId, lat: c.nearest.lat, lon: c.nearest.lon}))),
    fetchWarnings(top.flatMap(c => REGION_DEFS[c.regionId]?.prefs || []))
  ]);
  if (seq !== computeSeq) return null;
  const entries = top.map(c => {
    const region = CATCH?.regions.find(r => r.id === c.regionId);
    const route = routes.get(c.regionId);
    const ferry = ferryRequired(c.regionId);
    const catchInfo = catchScore(c.regionId);
    const days = weather.get(c.regionId) || new Map();
    const byDate = {};
    for (let i = 0; i < 7; i++) {
      const ds = todayStr(i);
      const day = days.get(ds) || null;
      const comfort = comfortScore(day);
      let total = comfort.score * 0.4 + catchInfo.score * 0.4 + travelScore(route) * 0.2;
      if (comfort.danger) total = Math.min(total, 35);
      byDate[ds] = {day, comfort, total: Math.round(total)};
    }
    const [arrow, dirName] = bearingArrow(origin.lat, origin.lng, c.nearest.lat, c.nearest.lon);
    return {
      regionId: c.regionId,
      seaName: region?.seaName || c.regionId,
      areasLabel: region?.areasLabel || '',
      arrow, dirName, route, ferry, catchInfo, byDate,
      ports: c.ports, nearest: c.nearest,
      warnings: (REGION_DEFS[c.regionId]?.prefs || [])
        .map(pref => ({pref, names: warnings.get(pref) || []}))
        .filter(w => w.names.length),
      expedition: ferry || route.km > 200,
      overCap: prefs.capMin != null && route.min > prefs.capMin
    };
  });
  lastDirections = entries;
  return entries;
}
function rankedFor(ds) {
  const list = (lastDirections || []).map(e => ({...e, ...e.byDate[ds], ds}));
  const normal = list.filter(e => !e.expedition && !e.overCap).sort((a, b) => b.total - a.total);
  const rest = list.filter(e => e.expedition || e.overCap).sort((a, b) => b.total - a.total);
  return {normal, rest};
}
function reasonText(e) {
  const parts = [];
  if (e.comfort.danger) parts.push('強風・高波のため中止推奨');
  else if (e.comfort.score >= 70) parts.push('風・波は穏やかで快適');
  else if (e.comfort.score < 45) parts.push('風・波が強く快適さは低い');
  if (e.catchInfo.unconfirmed) parts.push(e.catchInfo.label);
  else if (e.catchInfo.score >= 70) parts.push('直近釣果から期待が高い');
  else if (e.catchInfo.score < 50) parts.push('釣果の裏付けは弱め');
  if (e.route.min >= 150) parts.push('移動は長め');
  else if (e.route.min <= 70) parts.push('移動は短め');
  return parts.join('、') || '条件は中くらい';
}
function directionCard(e, rank) {
  const [cm, cc] = markOf(e.comfort.score);
  const [km, kc] = markOf(e.catchInfo.score);
  const day = e.day;
  const cond = day
    ? `${windLabel(day)}・突風${day.gust != null ? day.gust.toFixed(1) + 'm/s' : '—'}・波${day.wave != null ? day.wave.toFixed(1) + 'm' : '—'}` +
      `${day.sst != null ? '・海水温' + day.sst.toFixed(1) + '℃' : ''}${day.precip != null ? '・降水確率' + Math.round(day.precip) + '%' : ''}`
    : '天気データ未取得';
  const latest = e.catchInfo.latest;
  const catchLine = e.catchInfo.unconfirmed
    ? esc(e.catchInfo.label)
    : `最新 ${esc(latest.date)}（${e.catchInfo.latestAge}日前）${esc(latest.species)}（${latest.kind === 'boat' ? '船' : latest.kind === 'shore' ? '陸っぱり' : '陸/船不明'}）` +
      `・30日以内${e.catchInfo.reports.length}件<br>` +
      `<a href="${esc(latest.sourceUrl)}" target="_blank" rel="noopener">${esc(latest.sourceName)}</a>`;
  return `
  <button class="rank-card" data-region="${esc(e.regionId)}">
    <div class="rank-head">
      <span class="rank-num">${rank ?? '—'}</span>
      <span class="rank-title">${e.arrow} ${e.dirName}・${esc(e.seaName)}<br><small>${esc(e.areasLabel)}</small>
      ${e.comfort.danger ? '<span class="danger-tag">中止推奨</span>' : ''}</span>
      <span class="rank-score">${e.total}<small>点</small></span>
    </div>
    <div class="score-bars">
      <div class="score-row"><span class="label">快適さ <span class="mark ${cc}">${cm}</span></span><div class="bar"><div style="width:${e.comfort.score}%"></div></div><span class="val">${e.comfort.score}</span></div>
      <div class="score-row"><span class="label">釣果期待 <span class="mark ${kc}">${km}</span></span><div class="bar"><div style="width:${e.catchInfo.score}%"></div></div><span class="val">${e.catchInfo.score}</span></div>
      <div class="score-row"><span class="label">移動負担</span><div class="bar"><div style="width:${travelScore(e.route)}%"></div></div><span class="val">${travelScore(e.route)}</span></div>
    </div>
    <div class="rank-reason">${esc(reasonText(e))}</div>
    <div class="rank-meta">${esc(cond)}（まずめ時間帯・代表港${esc(e.nearest.name)}漁港付近）</div>
    ${selectedDate === todayStr() && e.warnings?.length
      ? `<div class="rank-meta">⚠ 気象庁：${e.warnings.map(w => `${esc(w.pref)}に${w.names.map(esc).join('・')}`).join('／')} 発表中（県内のどこか。詳細は公式確認）</div>`
      : ''}
    <div class="rank-meta">${catchLine}</div>
    <div class="rank-meta">${esc(e.nearest.muni)}・${esc(e.nearest.name)}漁港まで ${esc(routeLabel(e.route))}${e.ferry ? '・フェリー等が必要' : ''}</div>
  </button>`;
}
function renderDirections() {
  const area = $('#directionArea');
  if (!lastDirections) { area.innerHTML = '<div class="loading">計算中…</div>'; return; }
  const {normal, rest} = rankedFor(selectedDate);
  if (!normal.length && !rest.length) {
    area.innerHTML = '<div class="card">候補の海が見つかりませんでした。起点を確認してください。</div>';
    return;
  }
  let html = '';
  if (normal.length) {
    const topE = normal[0];
    const next = normal[1];
    html += `<div class="conclusion"><div class="headline">${topE.arrow} ${topE.dirName}・${esc(topE.seaName)}がおすすめ</div>
      <div class="detail">${dateLabel(selectedDate)}・総合${topE.total}点（快適さ${topE.comfort.score}・釣果期待${topE.catchInfo.score}・移動${travelScore(topE.route)}）。
      ${esc(reasonText(topE))}。${next ? `次点は${next.dirName}・${esc(next.seaName)}（${next.total}点）。` : ''}</div></div>`;
    html += normal.slice(0, 5).map((e, i) => directionCard(e, i + 1)).join('');
    if (normal.length > 5) {
      html += `<details class="fold"><summary>ほかの方面（${normal.length - 5}件）</summary>` +
        normal.slice(5).map((e, i) => directionCard(e, i + 6)).join('') + '</details>';
    }
  } else {
    html += '<div class="card">条件（200km以内・移動時間上限）に合う方面がありません。下の遠征枠を確認するか、条件を緩めてください。</div>';
  }
  if (rest.length) {
    html += `<details class="fold"><summary>遠征枠（200km超・フェリー必須・時間上限超：${rest.length}件）</summary>` +
      rest.map(e => directionCard(e, null)).join('') + '</details>';
  }
  area.innerHTML = html;
  $$('#directionArea .rank-card').forEach(card =>
    card.addEventListener('click', () => openPorts(card.dataset.region)));
  renderCalendar();
}
function renderCalendar() {
  const area = $('#calendarArea');
  if (!lastDirections) { area.innerHTML = '<div class="loading">計算中…</div>'; return; }
  const rows = [];
  let best = null;
  for (let i = 0; i < 7; i++) {
    const ds = todayStr(i);
    const {normal} = rankedFor(ds);
    const topE = normal[0] || null;
    rows.push({ds, topE});
    if (topE && (!best || topE.total > best.topE.total)) best = {ds, topE};
  }
  let html = '';
  if (best) {
    html += `<div class="best-week"><strong>今週の狙い目：${dateLabel(best.ds)} ${best.topE.arrow} ${best.topE.dirName}・${esc(best.topE.seaName)}（${best.topE.total}点）</strong><br>${esc(reasonText(best.topE))}</div>`;
  }
  html += '<div class="calendar">' + rows.map(({ds, topE}) => `
    <button class="cal-row ${ds === selectedDate ? 'selected' : ''}" data-date="${ds}">
      <span class="cal-date">${dateLabel(ds)}</span>
      <span class="cal-best">${topE ? `${topE.arrow} ${topE.dirName}・${esc(topE.seaName)}${topE.comfort.danger ? '<span class="danger-tag">中止推奨</span>' : ''}` : '条件に合う方面なし'}</span>
      <span class="cal-score">${topE ? topE.total + '点' : '—'}</span>
    </button>`).join('') + '</div>';
  area.innerHTML = html;
  $$('#calendarArea .cal-row').forEach(row =>
    row.addEventListener('click', () => { selectedDate = row.dataset.date; renderDirections(); window.scrollTo({top: 0, behavior: 'smooth'}); }));
}

/* ---------- 方面内の漁港ランキング ---------- */
function portBadges(port) {
  const badges = [];
  const area = researchedArea(port);
  if (area) {
    badges.push('<span class="badge researched">調査済みエリア</span>');
    const rules = DETAIL.rules.filter(r => r.area === area.area);
    badges.push(rules.length ? '<span class="badge researched">ルール確認済み</span>' : '<span class="badge">ルール未確認</span>');
    badges.push(rules.some(r => r.spot.includes('駐車場'))
      ? '<span class="badge researched">駐車場情報あり</span>' : '<span class="badge">駐車場未確認</span>');
    const warn = rules.find(r => r.rule.includes('釣り禁止') || r.rule.includes('立入禁止'));
    if (warn) badges.push(`<span class="badge warn">注意：${esc(warn.spot)}</span>`);
  } else {
    badges.push('<span class="badge">未調査</span>');
    badges.push('<span class="badge">ルール・駐車場未確認</span>');
  }
  badges.push('<span class="badge">現地表示優先</span>');
  return badges.join('');
}
function isProhibited(port) {
  if (!DETAIL) return false;
  return DETAIL.rules.some(r => r.spot.includes(port.name) && r.rule.includes('禁止'));
}
async function openPorts(regionId) {
  openRegionId = regionId;
  const entry = (lastDirections || []).find(e => e.regionId === regionId);
  const area = $('#portArea');
  if (!entry) return;
  area.innerHTML = '<div class="loading">漁港ランキングを計算中…</div>';
  area.scrollIntoView({behavior: 'smooth'});
  const all = entry.ports.filter(p => !isProhibited(p));
  const excluded = entry.ports.length - all.length;
  const candidates = all.slice(0, 15);
  const [routes, weather] = await Promise.all([
    fetchRoutes(candidates.map(p => ({key: p.code, lat: p.lat, lon: p.lon}))),
    fetchWeather(candidates.map(p => ({key: p.code, lat: p.lat, lon: p.lon})))
  ]);
  if (openRegionId !== regionId) return;
  const catchBase = entry.catchInfo.score;
  const scored = candidates.map(p => {
    const route = routes.get(p.code);
    const day = (weather.get(p.code) || new Map()).get(selectedDate) || null;
    const comfort = comfortScore(day);
    const mentioned = entry.catchInfo.reports.some(r =>
      (r.area || '').includes(p.name) || (r.detail || '').includes(p.name));
    const catchScorePort = clamp(catchBase + (mentioned ? 5 : 0), 0, 100);
    let total = comfort.score * 0.4 + catchScorePort * 0.35 + travelScore(route) * 0.25;
    if (comfort.danger) total = Math.min(total, 35);
    return {port: p, route, day, comfort, catchScorePort, mentioned, total: Math.round(total)};
  }).sort((a, b) => b.total - a.total);
  const top3 = scored.slice(0, 3);
  const rest = scored.slice(3);
  const card = (s, rank) => `
    <div class="rank-card" data-port="${esc(s.port.code)}">
      <div class="rank-head">
        <span class="rank-num">${rank}</span>
        <span class="rank-title">${esc(s.port.name)}漁港<br><small>${esc(s.port.pref)} ${esc(s.port.muni)}</small>
        ${s.comfort.danger ? '<span class="danger-tag">中止推奨</span>' : ''}</span>
        <button class="star-btn ${favorites.has(s.port.code) ? 'on' : ''}" data-fav="${esc(s.port.code)}" aria-label="お気に入り">★</button>
        <span class="rank-score">${s.total}<small>点</small></span>
      </div>
      <div class="score-bars">
        <div class="score-row"><span class="label">快適さ</span><div class="bar"><div style="width:${s.comfort.score}%"></div></div><span class="val">${s.comfort.score}</span></div>
        <div class="score-row"><span class="label">釣果期待</span><div class="bar"><div style="width:${s.catchScorePort}%"></div></div><span class="val">${s.catchScorePort}</span></div>
        <div class="score-row"><span class="label">移動負担</span><div class="bar"><div style="width:${travelScore(s.route)}%"></div></div><span class="val">${travelScore(s.route)}</span></div>
      </div>
      <div class="rank-meta">${s.day ? `${windLabel(s.day)}・突風${s.day.gust != null ? s.day.gust.toFixed(1) + 'm/s' : '—'}・波${s.day.wave != null ? s.day.wave.toFixed(1) + 'm' : '—'}${s.day.sst != null ? '・海水温' + s.day.sst.toFixed(1) + '℃' : ''}` : '天気データ未取得'}
      ／ ${esc(routeLabel(s.route))}${s.mentioned ? '／直近釣果に港名の言及あり' : ''}</div>
      <div class="rank-meta">${portBadges(s.port)}</div>
      <div class="port-detail hidden" id="detail-${esc(s.port.code)}"></div>
    </div>`;
  area.innerHTML = `
    <button class="ghost-btn back-btn" id="backBtn">← 方面ランキングに戻る</button>
    <h2 class="section-title">${entry.arrow} ${entry.dirName}・${esc(entry.seaName)}の漁港ランキング（${dateLabel(selectedDate)}）</h2>
    <p class="hint">起点から近い順に15港を評価し、上位を表示しています。港をタップすると潮汐・ルールの詳細が出ます。
    ${excluded ? `釣り禁止が判明している${excluded}港は除外しました。` : ''}未調査の港はルール・駐車場が未確認です。現地の表示を必ず優先してください。</p>
    ${top3.map((s, i) => card(s, i + 1)).join('')}
    ${rest.length ? `<details class="fold"><summary>次点（${rest.length}件）</summary>${rest.map((s, i) => card(s, i + 4)).join('')}</details>` : ''}`;
  $('#backBtn').addEventListener('click', () => {
    openRegionId = null;
    area.innerHTML = '';
    window.scrollTo({top: 0, behavior: 'smooth'});
  });
  $$('#portArea .star-btn').forEach(btn => btn.addEventListener('click', ev => {
    ev.stopPropagation();
    const code = btn.dataset.fav;
    if (favorites.has(code)) favorites.delete(code); else favorites.add(code);
    store.set('favorites', [...favorites]);
    btn.classList.toggle('on');
  }));
  $$('#portArea .rank-card').forEach(cardEl => cardEl.addEventListener('click', () => {
    const code = cardEl.dataset.port;
    const s = scored.find(x => x.port.code === code);
    if (s) togglePortDetail(s.port);
  }));
}
async function togglePortDetail(port) {
  const el = document.getElementById('detail-' + port.code);
  if (!el) return;
  if (!el.classList.contains('hidden')) { el.classList.add('hidden'); return; }
  el.classList.remove('hidden');
  el.innerHTML = '潮汐を取得中…';
  const station = nearestStation(port);
  let tideHtml = '潮汐点が見つかりませんでした。';
  if (station) {
    const [y, m, d] = todayStr().split('-').map(Number);
    const url = `https://tide736.net/api/get_tide.php?pc=${station.pc}&hc=${station.hc}&yr=${y}&mn=${m}&dy=${d}&rg=week`;
    try {
      const data = await fetchJson(url, `tide_${station.pc}_${station.hc}_${todayStr()}`, 24 * 3600 * 1000);
      const day = data?.tide?.chart?.[selectedDate];
      if (day) {
        const fmt = arr => (arr || []).map(t => `${t.time}（${t.cm}cm）`).join('、') || '—';
        tideHtml = `${esc(day.moon?.title || '')}・満潮 ${esc(fmt(day.flood))}／干潮 ${esc(fmt(day.edd))}` +
          `${day.sun ? `・日の出 ${esc(day.sun.rise)}／日の入り ${esc(day.sun.set)}` : ''}`;
      } else tideHtml = '選択日の潮汐データがありませんでした。';
    } catch { tideHtml = '潮汐データを取得できませんでした（オフライン等）。'; }
    tideHtml += `<br>最寄り潮汐点：${esc(station.name)}（直線約${station.distKm.toFixed(0)}km）。` +
      `出典：<a href="https://tide736.net/" target="_blank" rel="noopener">tide736.net</a>（海上保安庁 書誌第742号の調和定数に基づく推算。航海用ではありません）`;
  }
  const area = researchedArea(port);
  const rules = area ? DETAIL.rules.filter(r => r.area === area.area) : [];
  const rulesHtml = rules.length
    ? rules.map(r => `<br>・${esc(r.spot)}：${esc(r.rule)}（<a href="${esc(r.source_url)}" target="_blank" rel="noopener">${esc(r.source_name)}</a>）`).join('')
    : '<br>ルール・駐車場は未調査です。現地の表示を必ず確認してください。';
  el.innerHTML = `<strong>潮汐（${dateLabel(selectedDate)}）</strong><br>${tideHtml}` +
    `<br><strong>ルール・駐車場</strong>${rulesHtml}` +
    `<br><a href="https://www.google.com/maps/search/${encodeURIComponent(port.pref + port.muni + port.name + '漁港')}" target="_blank" rel="noopener">Googleマップで開く</a>` +
    `<br>漁港は漁業者の作業場です。立入禁止区域・駐車ルール・現地の掲示を優先し、ライフジャケットを着用してください。`;
}

/* ---------- 起点・条件・魚種 ---------- */
function renderOrigin() {
  $('#originTitle').textContent = `${origin.label}から、どっち方面の海へ？`;
  let sub = origin.pref ? `${origin.pref}・起点は保存されます` : '起点は保存されます';
  if (origin.kind === 'current' && origin.locatedAt) {
    const d = new Date(origin.locatedAt);
    sub = `現在地（${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}取得` +
      `${origin.accuracyM ? '・精度約' + Math.round(origin.accuracyM) + 'm' : ''}）`;
  }
  $('#originSub').textContent = sub;
}
function renderControls() {
  $$('#modeChips button').forEach(b => b.classList.toggle('active', b.dataset.mode === prefs.mode));
  $$('#capChips button').forEach(b =>
    b.classList.toggle('active', (b.dataset.cap === '' ? null : +b.dataset.cap) === prefs.capMin));
  $('#speciesChips').innerHTML = SPECIES.map(([id, label]) =>
    `<button data-species="${id}" class="${(id === 'none' ? !speciesIds.size : speciesIds.has(id)) ? 'active' : ''}">${label}</button>`).join('');
  $$('#speciesChips button').forEach(b => b.addEventListener('click', () => {
    const id = b.dataset.species;
    if (id === 'none') speciesIds.clear();
    else if (speciesIds.has(id)) speciesIds.delete(id);
    else speciesIds.add(id);
    store.set('speciesList', [...speciesIds]);
    renderControls();
    refresh();
  }));
}
async function refresh() {
  $('#directionArea').innerHTML = '<div class="loading">方面を計算中…</div>';
  $('#portArea').innerHTML = '';
  openRegionId = null;
  try {
    await computeDirections();
    renderDirections();
  } catch (e) {
    $('#directionArea').innerHTML = '<div class="card">計算に失敗しました。通信状況を確認して「更新」を押してください。</div>';
  }
}
function setupOriginSheet() {
  const sheet = $('#originSheet');
  $('#originBtn').addEventListener('click', () => sheet.classList.remove('hidden'));
  $('#originClose').addEventListener('click', () => sheet.classList.add('hidden'));
  sheet.addEventListener('click', e => { if (e.target === sheet) sheet.classList.add('hidden'); });
  const apply = o => {
    origin = o;
    store.set('origin2', origin);
    renderOrigin();
    sheet.classList.add('hidden');
    refresh();
  };
  $('#originReset').addEventListener('click', () => apply({...DEFAULT_ORIGIN}));
  $('#geoBtn').addEventListener('click', () => {
    const hint = $('#geoHint');
    if (!navigator.geolocation) { hint.textContent = 'この端末では現在地を取得できません。現在の起点のままです。'; return; }
    hint.textContent = '現在地を取得中…';
    navigator.geolocation.getCurrentPosition(
      pos => apply({
        kind: 'current', label: '現在地', pref: '',
        lat: pos.coords.latitude, lng: pos.coords.longitude,
        accuracyM: pos.coords.accuracy, locatedAt: new Date().toISOString()
      }),
      err => { hint.textContent = `現在地を取得できませんでした（${err.message}）。現在の起点のままです。`; },
      {timeout: 10000}
    );
  });
  let timer = null;
  $('#muniSearch').addEventListener('input', e => {
    clearTimeout(timer);
    const q = e.target.value.trim();
    if (q.length < 2) { $('#muniResults').innerHTML = ''; return; }
    timer = setTimeout(async () => {
      const search = async name => {
        const url = `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(name)}&count=8&language=ja&countryCode=JP`;
        const data = await fetchJson(url, null, 0);
        return data.results || [];
      };
      try {
        let results = await search(q);
        if (!results.length && /[市町村区]$/.test(q)) results = await search(q.replace(/[市町村区]$/, ''));
        $('#muniResults').innerHTML = results.length
          ? results.map((r, i) => `<button class="muni-result" data-i="${i}">${esc(r.admin1 || '')} ${esc(r.admin2 || r.name)}${r.admin2 && r.admin2 !== r.name ? '（' + esc(r.name) + '）' : ''}</button>`).join('')
          : '<p class="hint">見つかりませんでした。「仙台」のように市町村名の語幹で検索してみてください。</p>';
        $$('#muniResults .muni-result').forEach(btn => btn.addEventListener('click', () => {
          const r = results[+btn.dataset.i];
          apply({kind: 'muni', label: r.admin2 || r.name, pref: r.admin1 || '', lat: r.latitude, lng: r.longitude});
        }));
      } catch {
        $('#muniResults').innerHTML = '<p class="hint">検索に失敗しました。通信状況を確認してください。</p>';
      }
    }, 400);
  });
}

/* ---------- その他タブ（記録・チェックリスト） ---------- */
const DEFAULT_CHECKLIST = ['ライフジャケット','竿・リール','仕掛け・予備の針','エサ・ルアー','クーラーボックス・氷','タオル・手袋','ヘッドライト','飲み物・食料','ゴミ袋','スマホ充電・モバイルバッテリー'];
function renderRecords() {
  const records = store.get('records', []);
  $('#recordList').innerHTML = records.length
    ? records.slice().reverse().map(r =>
      `<div class="record-item"><strong>${esc(r.place)}</strong>・${esc(r.species)}${r.date ? '・' + esc(r.date) : ''}` +
      `${r.count ? '・' + esc(r.count) + '匹' : ''}${r.size ? '・最大' + esc(r.size) + 'cm' : ''}` +
      `${r.memo ? '<br>' + esc(r.memo) : ''}</div>`).join('')
    : '<p class="hint">まだ記録がありません。</p>';
  const checked = store.get('checklist', {});
  $('#checklist').innerHTML = DEFAULT_CHECKLIST.map((item, i) =>
    `<label class="check-item"><input type="checkbox" data-check="${i}" ${checked[i] ? 'checked' : ''}>${esc(item)}</label>`).join('');
  $$('#checklist input').forEach(cb => cb.addEventListener('change', () => {
    const c = store.get('checklist', {});
    c[cb.dataset.check] = cb.checked;
    store.set('checklist', c);
  }));
}
function setupOther() {
  $('#recordForm').addEventListener('submit', e => {
    e.preventDefault();
    const records = store.get('records', []);
    records.push({
      place: $('#recPlace').value.trim(), species: $('#recSpecies').value.trim(),
      date: $('#recDate').value, count: $('#recCount').value,
      size: $('#recSize').value, memo: $('#recMemo').value.trim()
    });
    store.set('records', records);
    e.target.reset();
    renderRecords();
  });
  $('#checkReset').addEventListener('click', () => { store.set('checklist', {}); renderRecords(); });
  renderRecords();
}

/* ---------- 出典・評価方法 ---------- */
function renderNotes() {
  const gen = CATCH ? new Date(CATCH.generatedAt) : null;
  const genLabel = gen ? `${gen.getFullYear()}年${gen.getMonth() + 1}月${gen.getDate()}日` : '不明';
  const ageDays = gen ? Math.floor((Date.now() - gen.getTime()) / 86400000) : null;
  if (ageDays != null && ageDays >= 2) {
    $('#catchAgeBanner').innerHTML =
      `<div class="age-banner">釣果データは${genLabel}時点のものです（${ageDays}日前）。毎日の自動更新が止まっている可能性があります。最新の釣果は出典リンク先で確認してください。</div>`;
  }
  const cov = CATCH?.coverage;
  $('#methodNotes').innerHTML = `
    <p><strong>評価方法</strong>：総合＝快適さ40%＋釣果期待40%＋移動負担20%。強風・高波（突風15m/s以上／風12m/s以上／波2.5m以上）は中止推奨とし総合35点上限にします。</p>
    <p>方面は起点から道路経路（OSRM公開API）で200km以内の海域を通常ランキングとし、200km超・フェリー必須・移動時間上限超は遠征枠に分けます。経路が取れない場合は直線距離からの推定と明記します。方面の代表港はその海域で起点に最も近い漁港です。</p>
    <p>快適さは、まずめ前後（4〜9時・15〜20時）の風・突風・波・降水確率・気温から計算します。天気・風・波・海水温は
    <a href="https://open-meteo.com/" target="_blank" rel="noopener">Open-Meteo</a>、取得できないときは予備としてData from MET Norway（モデル値で実測ではありません。予備使用時は波・突風なしで判定します）。</p>
    <p>釣果期待は、直近30日以内の報告について、報告量（出典信頼度と新しさで重み付け）・最新報告の新しさ・サイズ/匹数・出典信頼度で差をつけます。
    分類が不明・信頼度の低い報告は点数に効かせすぎません。報告がない魚種・方面はゼロ扱いせず「釣果未確認」と表示します。</p>
    <p><strong>釣果データ</strong>：${genLabel}生成のスナップショット（${CATCH ? CATCH.reports.length : 0}件同梱）。
    ${cov ? `収集時は${cov.sourcesTotal}情報源・${cov.regionsCollected}/${cov.regionsTotal}海域・${cov.itemsCollected}件取得。` : ''}
    GitHub Actionsで毎日収集して更新します（tools/collect_catch.py）。各報告の出典・報告日を表示します。</p>
    <p>漁港一覧：水産庁「漁港一覧」令和8年4月1日現在。座標：国土交通省 国土数値情報 漁港データ。座標が確認できない港はランキング対象外です。</p>
    <p>潮汐：<a href="https://tide736.net/" target="_blank" rel="noopener">tide736.net</a>（海上保安庁 書誌第742号の調和定数に基づく推算。最寄り潮汐点の値で航海用ではありません）。</p>
    <p><strong>安全注意</strong>：漁港は漁業者の作業場です。立入禁止区域・釣り禁止・駐車ルールは現地の表示を必ず優先してください。
    ライフジャケットを着用し、津波・雷・強風・高波時は中止してください。スコアは目安であり釣果を保証しません。</p>`;
  $('#sourceNotes').innerHTML = $('#methodNotes').innerHTML;
}

/* ---------- 初期化 ---------- */
async function init() {
  renderOrigin();
  renderControls();
  setupOriginSheet();
  setupOther();
  $$('#modeChips button').forEach(b => b.addEventListener('click', () => {
    prefs.mode = b.dataset.mode;
    store.set('guidePrefs', prefs);
    renderControls();
    refresh();
  }));
  $$('#capChips button').forEach(b => b.addEventListener('click', () => {
    prefs.capMin = b.dataset.cap === '' ? null : +b.dataset.cap;
    store.set('guidePrefs', prefs);
    renderControls();
    if (lastDirections) renderDirections(); else refresh();
  }));
  $$('#bottomNav button').forEach(b => b.addEventListener('click', () => {
    $$('#bottomNav button').forEach(x => x.classList.toggle('active', x === b));
    $$('.tab').forEach(t => t.classList.toggle('active', t.id === 'tab-' + b.dataset.tab));
  }));
  $('#refreshBtn').addEventListener('click', refresh);
  const updateOffline = () => $('#offlineBanner').classList.toggle('hidden', navigator.onLine);
  window.addEventListener('online', updateOffline);
  window.addEventListener('offline', updateOffline);
  updateOffline();
  let deferredPrompt = null;
  window.addEventListener('beforeinstallprompt', e => {
    e.preventDefault();
    deferredPrompt = e;
    $('#installBtn').classList.remove('hidden');
  });
  $('#installBtn').addEventListener('click', async () => {
    if (!deferredPrompt) return;
    deferredPrompt.prompt();
    await deferredPrompt.userChoice;
    deferredPrompt = null;
    $('#installBtn').classList.add('hidden');
  });
  try {
    const [portsData, tideData, detail, catchData] = await Promise.all([
      fetch('data/ports.json').then(r => r.json()),
      fetch('data/tide-stations.json').then(r => r.json()),
      fetch('data/detail.json').then(r => r.json()),
      fetch('data/catch-data.json').then(r => r.json())
    ]);
    PORTS = portsData.ports
      .filter(p => p[6] && p[7])
      .map(p => ({
        code: p[0], name: p[1], reading: p[2], pref: portsData.prefs[p[3]],
        muni: p[4], type: p[5], lat: p[6], lon: p[7]
      }));
    for (const p of PORTS) p.regionId = assignRegion(p);
    STATIONS = tideData.stations.map(s => ({pc: s[0], hc: s[1], name: s[2], lat: s[3], lon: s[4]}));
    DETAIL = detail;
    CATCH = catchData;
    renderNotes();
    await refresh();
  } catch (e) {
    $('#directionArea').innerHTML = '<div class="card">データの読み込みに失敗しました。再読み込みしてください。</div>';
  }
  if ('serviceWorker' in navigator) {
    let reloading = false;
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (reloading) return;
      reloading = true;
      location.reload();
    });
    navigator.serviceWorker.register('sw.js')
      .then(reg => reg.update())
      .catch(() => {});
  }
}
document.addEventListener('DOMContentLoaded', init);
