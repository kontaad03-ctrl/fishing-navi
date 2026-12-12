'use strict';
/* フィッシングナビ PWA
   データ出典:
   - 漁港一覧: 水産庁「漁港一覧」令和8年4月1日現在 / 座標: 国土交通省 国土数値情報 漁港データ C09-06
   - 天気・風・波・海水温: Open-Meteo (forecast / marine API)
   - 潮汐: tide736.net（海上保安庁 書誌第742号 日本沿岸潮汐調和定数表に基づく推算）
   - 釣果・ルール: data/detail.json 内の各出典（報告日・確認日付き） */
const $ = s => document.querySelector(s);
const $$ = s => [...document.querySelectorAll(s)];
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const store = {
  get(k, d) { try { const v = localStorage.getItem('fn_' + k); return v ? JSON.parse(v) : d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem('fn_' + k, JSON.stringify(v)); } catch {} }
};
const REGIONS = {
  '北海道': ['北海道'],
  '東北': ['青森県','岩手県','宮城県','秋田県','山形県','福島県'],
  '関東': ['茨城県','栃木県','群馬県','埼玉県','千葉県','東京都','神奈川県'],
  '中部': ['新潟県','富山県','石川県','福井県','山梨県','長野県','岐阜県','静岡県','愛知県'],
  '近畿': ['三重県','滋賀県','京都府','大阪府','兵庫県','奈良県','和歌山県'],
  '中国': ['鳥取県','島根県','岡山県','広島県','山口県'],
  '四国': ['徳島県','香川県','愛媛県','高知県'],
  '九州・沖縄': ['福岡県','佐賀県','長崎県','熊本県','大分県','宮崎県','鹿児島県','沖縄県']
};
const INLAND_PREFS = new Set(['滋賀県']); // 内水面（琵琶湖）: 海の潮汐を表示しない
let PORTS = [], PREFS = [], STATIONS = [], DETAIL = null;
let scope = store.get('scope', {kind: 'pref', pref: '青森県', label: '青森県'});
let favorites = new Set(store.get('favorites', []));
let selectedDate = todayStr();
let selectedPort = null;
let lastRanking = store.get('lastRanking', null);
let rankingSeq = 0;

function todayStr(offset = 0) {
  const d = new Date(); d.setDate(d.getDate() + offset);
  return d.toISOString().slice(0, 10) === fmtDate(d) ? fmtDate(d) : fmtDate(d);
}
function fmtDate(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
function dateLabel(ds) {
  const d = new Date(ds + 'T00:00:00');
  return `${d.getMonth() + 1}/${d.getDate()}(${'日月火水木金土'[d.getDay()]})`;
}
function moonAge(ds) {
  const synodic = 29.53058867;
  const known = Date.UTC(2000, 0, 6, 18, 14);
  const t = new Date(ds + 'T12:00:00+09:00').getTime();
  let age = ((t - known) / 86400000) % synodic;
  if (age < 0) age += synodic;
  return age;
}
function tideNameApprox(ds) {
  const r = Math.round(moonAge(ds) + 0.4) % 30; // 月齢の目安（実際の潮名は潮汐点データ優先）
  if (r <= 2 || (r >= 14 && r <= 17)) return '大潮';
  if ((r >= 6 && r <= 8) || (r >= 21 && r <= 23)) return '小潮';
  if (r === 9 || r === 24) return '長潮';
  if (r === 10 || r === 25) return '若潮';
  return '中潮';
}
function haversine(lat1, lon1, lat2, lon2) {
  const R = 6371, rad = x => x * Math.PI / 180;
  const dLat = rad(lat2 - lat1), dLon = rad(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}
function nearestStation(port) {
  if (INLAND_PREFS.has(port.pref)) return null;
  let best = null, bestD = 1e9;
  for (const s of STATIONS) {
    const d = haversine(port.lat, port.lon, s.lat, s.lon);
    if (d < bestD) { bestD = d; best = s; }
  }
  return best ? {...best, distKm: bestD} : null;
}
function researchedArea(port) {
  if (!DETAIL) return null;
  return DETAIL.researched_areas.find(a => a.pref === port.pref && a.munis.includes(port.muni)) || null;
}
function latestCatchDate(area) {
  const dates = DETAIL.catches.filter(c => c.area === area).map(c => c.date).sort();
  return dates.length ? dates[dates.length - 1] : null;
}

/* ---------- データ取得（キャッシュ付き） ---------- */
async function fetchJson(url, cacheKey, ttlMs) {
  if (cacheKey) {
    const hit = store.get('cache_' + cacheKey, null);
    if (hit && Date.now() - hit.at < ttlMs) return {data: hit.data, at: hit.at, cached: true};
  }
  const res = await fetch(url);
  if (!res.ok) throw new Error('HTTP ' + res.status);
  const data = await res.json();
  const at = Date.now();
  if (cacheKey) store.set('cache_' + cacheKey, {at, data});
  return {data, at, cached: false};
}
const OM_TTL = 3 * 3600 * 1000;
async function fetchConditions(ports) {
  // Open-Meteo を13地点ずつの並列バッチで取得（100km範囲でも重くならないよう）
  const results = new Map();
  const batches = [];
  for (let i = 0; i < ports.length; i += 13) batches.push(ports.slice(i, i + 13));
  await Promise.all(batches.map(async batch => {
    const lats = batch.map(p => p.lat.toFixed(3)).join(',');
    const lons = batch.map(p => p.lon.toFixed(3)).join(',');
    const keyBase = batch.map(p => p.code).join('-') + '_' + todayStr();
    // 日別集計だけ取得（時間別14日分は重いため）。風は日最大、波は日最大、海水温は日平均
    const fcUrl = `https://api.open-meteo.com/v1/forecast?latitude=${lats}&longitude=${lons}` +
      `&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max,` +
      `wind_speed_10m_max,wind_gusts_10m_max,wind_direction_10m_dominant,sunrise,sunset` +
      `&forecast_days=14&timezone=Asia%2FTokyo&wind_speed_unit=ms`;
    const marUrl = `https://marine-api.open-meteo.com/v1/marine?latitude=${lats}&longitude=${lons}` +
      `&daily=wave_height_max,wave_direction_dominant,sea_surface_temperature_max,sea_surface_temperature_min` +
      `&forecast_days=14&timezone=Asia%2FTokyo`;
    let fc = null, mar = null, at = null;
    try { const r = await fetchJson(fcUrl, 'fc_' + keyBase, OM_TTL); fc = r.data; at = r.at; } catch {}
    try { const r = await fetchJson(marUrl, 'mar_' + keyBase, OM_TTL); mar = r.data; at = Math.max(at || 0, r.at); } catch {}
    const fcArr = Array.isArray(fc) ? fc : (fc ? [fc] : []);
    const marArr = Array.isArray(mar) ? mar : (mar ? [mar] : []);
    batch.forEach((p, i) => results.set(p.code, {fc: fcArr[i] || null, mar: marArr[i] || null, at}));
  }));
  return results;
}
async function fetchTide(station) {
  if (!station) return null;
  // 選択日を含む7日分だけ取得（30日分は重いため）。キャッシュに選択日があれば再利用
  const offset = Math.round((new Date(selectedDate) - new Date(todayStr())) / 86400000);
  const start = offset >= 7 ? selectedDate : todayStr();
  const [y, m, d] = start.split('-').map(Number);
  const url = `https://tide736.net/api/get_tide.php?pc=${station.pc}&hc=${station.hc}` +
    `&yr=${y}&mn=${m}&dy=${d}&rg=week`;
  try {
    const r = await fetchJson(url, `tide_${station.pc}_${station.hc}_${start}`, 24 * 3600 * 1000);
    return {chart: r.data?.tide?.chart || null, at: r.at};
  } catch { return null; }
}
function summarizeDay(cond, ds) {
  // Open-Meteo 日別集計から選択日を取り出す（風・波は日最大、海水温・気温は最大最小の平均）
  const out = {windAvg: null, windMax: null, gustMax: null, windDir: null, precip: null,
    temp: null, waveMax: null, waveAvg: null, sst: null, sunrise: null, sunset: null, code: null};
  const fd = cond?.fc?.daily;
  if (fd?.time) {
    const i = fd.time.indexOf(ds);
    if (i >= 0) {
      out.windMax = fd.wind_speed_10m_max?.[i] ?? null;
      out.windAvg = out.windMax; // 表示・評価は日最大風速で統一
      out.gustMax = fd.wind_gusts_10m_max?.[i] ?? null;
      out.windDir = fd.wind_direction_10m_dominant?.[i] ?? null;
      out.precip = fd.precipitation_probability_max?.[i] ?? null;
      const tmax = fd.temperature_2m_max?.[i], tmin = fd.temperature_2m_min?.[i];
      out.temp = (tmax != null && tmin != null) ? (tmax + tmin) / 2 : (tmax ?? tmin ?? null);
      out.code = fd.weather_code?.[i] ?? null;
      out.sunrise = fd.sunrise?.[i]?.slice(11, 16) || null;
      out.sunset = fd.sunset?.[i]?.slice(11, 16) || null;
    }
  }
  const md = cond?.mar?.daily;
  if (md?.time) {
    const i = md.time.indexOf(ds);
    if (i >= 0) {
      out.waveMax = md.wave_height_max?.[i] ?? null;
      const smax = md.sea_surface_temperature_max?.[i], smin = md.sea_surface_temperature_min?.[i];
      out.sst = (smax != null && smin != null) ? (smax + smin) / 2 : (smax ?? smin ?? null);
    }
  }
  return out;
}
function tideDay(tide, ds) {
  const day = tide?.chart?.[ds];
  if (!day) return null;
  const cms = (day.tide || []).map(t => t.cm);
  const range = cms.length ? Math.max(...cms) - Math.min(...cms) : null;
  // まずめ前後（日の出・日の入り±1時間）の潮位変化量
  const moveAround = hm => {
    if (!hm || !day.tide?.length) return null;
    const mins = t => +t.slice(0, 2) * 60 + +t.slice(3, 5);
    const c = mins(hm);
    const near = day.tide.filter(t => Math.abs(mins(t.time) - c) <= 70).map(t => t.cm);
    return near.length > 1 ? Math.max(...near) - Math.min(...near) : null;
  };
  return {
    title: day.moon?.title || tideNameApprox(ds),
    moonAge: day.moon?.age ? +day.moon.age : moonAge(ds),
    sunrise: day.sun?.rise, sunset: day.sun?.set,
    flood: day.flood || [], edd: day.edd || [], range,
    moveMorning: moveAround(day.sun?.rise), moveEvening: moveAround(day.sun?.set),
    hourly: day.tide || []
  };
}

/* ---------- スコアリング ---------- */
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
function scorePort(port, sum, td, distKm, area) {
  const parts = [];
  const add = (label, pts, max, note) => parts.push({label, pts: Math.round(pts * 10) / 10, max, note});
  // 風 25点
  if (sum.windAvg != null) {
    let p = 25 * clamp(1 - (sum.windAvg - 3) / 9, 0, 1); // 日最大風速で評価
    if (sum.gustMax != null && sum.gustMax > 14) p -= Math.min(6, (sum.gustMax - 14) * 0.8);
    add('風', clamp(p, 0, 25), 25, `日最大${sum.windAvg.toFixed(1)}m/s・突風${sum.gustMax?.toFixed(1) ?? '—'}m/s`);
  } else add('風', 0, 25, '未取得');
  // 波 20点
  if (sum.waveMax != null) add('波', 20 * clamp(1 - (sum.waveMax - 0.3) / 1.9, 0, 1), 20, `最大${sum.waveMax.toFixed(1)}m`);
  else add('波', 0, 20, '未取得');
  // 潮の動き 15点（潮位差。内水面・未取得は0点で明記）
  if (td?.range != null) add('潮の動き', 15 * clamp(Math.log10(td.range + 1) / Math.log10(301), 0, 1), 15, `${td.title}・潮位差約${Math.round(td.range)}cm`);
  else add('潮の動き', 0, 15, INLAND_PREFS.has(port.pref) ? '内水面のため対象外' : '未取得');
  // まずめ時合 15点（日の出・日の入り前後の潮位変化）
  const moves = [td?.moveMorning, td?.moveEvening].filter(v => v != null);
  if (moves.length) {
    const best = Math.max(...moves);
    add('まずめ時合', 15 * clamp(best / 45, 0, 1), 15,
      `朝まずめ潮位変化${td.moveMorning != null ? Math.round(td.moveMorning) + 'cm' : '—'}／夕まずめ${td.moveEvening != null ? Math.round(td.moveEvening) + 'cm' : '—'}`);
  } else add('まずめ時合', 0, 15, '未取得');
  // 近さ 10点（範囲の中心／現在地から）
  if (distKm != null) add('近さ', 10 * clamp(1 - distKm / 110, 0, 1), 10, `直線約${distKm.toFixed(0)}km`);
  else add('近さ', 5, 10, '基準点なし');
  // 海水温 5点（取得できていること＋極端な低温でないこと。魚種別の適温は断定しない）
  if (sum.sst != null) add('海水温', sum.sst >= 8 ? 5 : 5 * clamp(sum.sst / 8, 0, 1), 5, `${sum.sst.toFixed(1)}℃`);
  else add('海水温', 0, 5, '未取得');
  // 釣果の新しさ 10点（調査済みエリアのみ。未調査港は条件のみ評価として分ける）
  let catchNote = '条件のみ・釣果未調査';
  if (area) {
    const latest = latestCatchDate(area.area);
    if (latest) {
      const days = Math.max(0, (new Date(selectedDate) - new Date(latest)) / 86400000);
      add('釣果の新しさ', 10 * clamp(1 - days / 45, 0, 1), 10, `${area.area}直近報告 ${latest}`);
      catchNote = `${area.area}の釣果調査済み（直近 ${latest}）`;
    } else {
      add('釣果の新しさ', 0, 10, `${area.area}の直近釣果は確認できず`);
      catchNote = `${area.area}調査済みだが直近釣果なし`;
    }
  }
  let total = parts.reduce((a, p) => a + p.pts, 0);
  const cancel = (sum.windAvg != null && sum.windAvg >= 12) || (sum.gustMax != null && sum.gustMax >= 18) ||
                 (sum.waveMax != null && sum.waveMax >= 2.0);
  const caution = !cancel && ((sum.windAvg != null && sum.windAvg >= 9) || (sum.waveMax != null && sum.waveMax >= 1.2));
  if (cancel) total = Math.min(total, 39);
  const reasons = [];
  if (cancel) reasons.push('強風・高波のため中止推奨');
  else if (sum.windAvg != null && sum.windAvg <= 5) reasons.push(`風が弱い（最大${sum.windAvg.toFixed(1)}m/s）`);
  else if (sum.windAvg != null) reasons.push(`風は最大${sum.windAvg.toFixed(1)}m/s`);
  if (sum.waveMax != null) reasons.push(sum.waveMax <= 0.6 ? `波が穏やか（最大${sum.waveMax.toFixed(1)}m）` : `波は最大${sum.waveMax.toFixed(1)}m`);
  if (td) reasons.push(`${td.title}・潮位差約${Math.round(td.range ?? 0)}cm`);
  if (moves.length && Math.max(...moves) >= 25) {
    const which = (td.moveEvening ?? 0) > (td.moveMorning ?? 0) ? `夕まずめ（${td.sunset || ''}前後）` : `朝まずめ（${td.sunrise || ''}前後）`;
    reasons.push(`${which}に潮がよく動く`);
  }
  if (sum.sst != null) reasons.push(`海水温${sum.sst.toFixed(1)}℃`);
  if (area && latestCatchDate(area.area)) reasons.push(`${area.area}の直近釣果あり（${latestCatchDate(area.area)}報告）`);
  return {total: Math.round(total), parts, cancel, caution, reasons, catchNote};
}

/* ---------- 範囲と候補 ---------- */
function scopeCandidates() {
  let list = PORTS.filter(p => p.lat != null);
  let center = null;
  if (scope.kind === 'pref') {
    list = list.filter(p => p.pref === scope.pref);
    if (list.length) {
      const med = arr => { const s = [...arr].sort((a, b) => a - b); return s[Math.floor(s.length / 2)]; };
      center = {lat: med(list.map(p => p.lat)), lon: med(list.map(p => p.lon))};
    }
  } else if (scope.kind === 'radius') {
    center = {lat: scope.lat, lon: scope.lon};
    list = list.filter(p => haversine(scope.lat, scope.lon, p.lat, p.lon) <= scope.radius);
  } else if (scope.kind === 'fav') {
    list = list.filter(p => favorites.has(p.code));
    if (scope.lat != null) center = {lat: scope.lat, lon: scope.lon};
  }
  list = list.map(p => ({...p, distKm: center ? haversine(center.lat, center.lon, p.lat, p.lon) : null}));
  const totalInScope = list.length;
  // 性能: 候補が多すぎる場合は中心に近い60港まで絞る（画面に明記）
  list.sort((a, b) => (a.distKm ?? 0) - (b.distKm ?? 0));
  const capped = list.length > 60;
  if (capped) list = list.slice(0, 60);
  return {list, totalInScope, capped, center};
}

async function computeRanking() {
  const seq = ++rankingSeq;
  const {list, totalInScope, capped} = scopeCandidates();
  if (!list.length) return {items: [], totalInScope, capped, fetchedAt: null};
  // 天気・海況と潮汐を同時に取得する
  const stationOf = new Map();
  const uniqueStations = new Map();
  for (const p of list) {
    const st = nearestStation(p);
    stationOf.set(p.code, st);
    if (st) uniqueStations.set(st.pc + '_' + st.hc, st);
  }
  const tideMap = new Map();
  const stations = [...uniqueStations.values()];
  const tidePromise = (async () => {
    for (let i = 0; i < stations.length; i += 8) {
      await Promise.all(stations.slice(i, i + 8).map(async st => {
        tideMap.set(st.pc + '_' + st.hc, await fetchTide(st));
      }));
    }
  })();
  const [condMap] = await Promise.all([fetchConditions(list), tidePromise]);
  if (seq !== rankingSeq) return null;
  let fetchedAt = null;
  const items = list.map(p => {
    const cond = condMap.get(p.code);
    if (cond?.at) fetchedAt = Math.max(fetchedAt || 0, cond.at);
    const sum = summarizeDay(cond, selectedDate);
    const st = stationOf.get(p.code);
    const td = st ? tideDay(tideMap.get(st.pc + '_' + st.hc), selectedDate) : null;
    const area = researchedArea(p);
    const sc = scorePort(p, sum, td, p.distKm, area);
    return {port: p, sum, td, station: st, area, ...sc};
  });
  items.sort((a, b) => b.total - a.total);
  return {items, totalInScope, capped, fetchedAt};
}

/* ---------- 描画 ---------- */
const fmtNum = (v, d = 1, unit = '') => v == null ? '未取得' : v.toFixed(d) + unit;
function dirLabel(deg) {
  if (deg == null) return '';
  return ['北','北東','東','南東','南','南西','西','北西'][Math.round(deg / 45) % 8] + 'の風';
}
function portCard(item, rank, compact = false) {
  const p = item.port, s = item.sum;
  const fav = favorites.has(p.code);
  const badges = [];
  if (item.cancel) badges.push('<span class="badge cancel">中止推奨</span>');
  else if (item.caution) badges.push('<span class="badge caution">強風・高波に注意</span>');
  badges.push(item.area
    ? `<span class="badge researched">${esc(item.catchNote)}</span>`
    : '<span class="badge conditions">条件のみ・釣果未調査</span>');
  if (item.td) badges.push(`<span class="badge">${esc(item.td.title)}・月齢${item.td.moonAge.toFixed(1)}</span>`);
  const conds = compact ? '' : `<div class="cond-grid">
    <div class="cond"><div class="v">${fmtNum(s.windAvg, 1, 'm/s')}</div><div class="k">風（最大）${dirLabel(s.windDir)}</div></div>
    <div class="cond"><div class="v">${fmtNum(s.waveMax, 1, 'm')}</div><div class="k">波（最大）</div></div>
    <div class="cond"><div class="v">${fmtNum(s.sst, 1, '℃')}</div><div class="k">海水温</div></div>
    <div class="cond"><div class="v">${s.precip == null ? '未取得' : Math.round(s.precip) + '%'}</div><div class="k">降水確率（最大）</div></div>
  </div>`;
  const breakdown = compact ? '' : `<details class="breakdown"><summary>スコア内訳</summary><table>${
    item.parts.map(x => `<tr><td>${esc(x.label)}</td><td>${esc(x.note)}</td><td>${x.pts} / ${x.max}</td></tr>`).join('')
  }</table></details>`;
  return `<article class="port-card ${rank === 1 && !compact ? 'top1' : ''}" data-port="${p.code}" tabindex="0">
    <div class="row1"><span class="rank-badge">${rank}位</span>
      <span class="port-name">${esc(p.name)}漁港</span>
      <button class="fav-btn ${fav ? 'on' : ''}" data-fav="${p.code}" aria-label="お気に入り">${fav ? '★' : '☆'}</button>
      <span class="score">${item.total}<small>点</small></span></div>
    <div class="port-meta">${esc(p.pref)} ${esc(p.muni)}${p.distKm != null ? `・直線約${p.distKm.toFixed(0)}km` : ''}${
      item.station ? `・潮汐は最寄りの${esc(item.station.name)}点（約${item.station.distKm.toFixed(1)}km）の推算` : (INLAND_PREFS.has(p.pref) ? '・内水面のため海の潮汐は対象外' : '')}</div>
    <div class="badges">${badges.join('')}</div>
    <ul class="reasons">${item.reasons.map(r => `<li>${esc(r)}</li>`).join('')}</ul>
    ${conds}${breakdown}
  </article>`;
}
function renderRanking(result, isStale = false) {
  const area = $('#rankingArea');
  if (!result || !result.items.length) {
    area.innerHTML = `<div class="card">この範囲に座標確認済みの漁港がありません。範囲を広げるか、お気に入りに港を追加してください。</div>`;
    $('#safetyBanner').innerHTML = '';
    return;
  }
  const researched = result.items.filter(i => i.area);
  const conditions = result.items.filter(i => !i.area);
  const fetched = result.fetchedAt ? new Date(result.fetchedAt).toLocaleString('ja-JP', {month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit'}) : '—';
  let html = `<div class="rank-head">${dateLabel(selectedDate)}のおすすめ トップ3</div>
    <div class="rank-sub">${esc(scope.label)}・範囲内${result.totalInScope}港${result.capped ? 'のうち中心に近い60港' : ''}を比較／天気・海況取得 ${fetched}${isStale ? '（前回の結果を表示中・更新中…）' : ''}</div>`;
  const section = (title, items) => {
    if (!items.length) return '';
    let h = `<h3>${title}</h3>` + items.slice(0, 3).map((it, i) => portCard(it, i + 1)).join('');
    if (items.length > 3) {
      h += `<details><summary style="color:var(--accent2);cursor:pointer;padding:6px 0">次点（4〜${Math.min(10, items.length)}位）を見る</summary><div class="next-list">` +
        items.slice(3, 10).map((it, i) => portCard(it, i + 4, true)).join('') + '</div></details>';
    }
    return h;
  };
  if (researched.length && conditions.length) {
    html += section('釣果調査済みエリアの港（釣果込み評価）', researched);
    html += section('条件のみの港（釣果未調査）', conditions);
  } else if (researched.length) {
    html += section('釣果調査済みエリアの港（釣果込み評価）', researched);
  } else {
    html += section('条件のみの港（釣果未調査）', conditions);
  }
  area.innerHTML = html;
  const top = result.items[0];
  $('#safetyBanner').innerHTML = top?.cancel
    ? `<div class="safety danger">⚠️ ${dateLabel(selectedDate)}は範囲内の上位港でも強風・高波の予報です。<strong>中止推奨</strong>。ライフジャケット着用、津波・雷の情報、現地の立入表示を必ず優先してください。</div>`
    : `<div class="safety">🦺 ライフジャケットを着用し、津波・雷・強風の情報と現地の立入表示を優先してください。漁港は漁業者の作業場です。駐車・立入のルールを守ってください。</div>`;
  bindPortCards();
  if (!selectedPort || !result.items.some(i => i.port.code === selectedPort.code)) {
    selectPort(result.items[0], false);
  } else {
    const cur = result.items.find(i => i.port.code === selectedPort.code);
    if (cur) selectPort(cur, false);
  }
}
function bindPortCards() {
  $$('.port-card').forEach(card => {
    card.addEventListener('click', e => {
      if (e.target.closest('[data-fav]')) return;
      const item = currentItems.find(i => i.port.code === card.dataset.port);
      if (item) { selectPort(item, true); }
    });
  });
  $$('[data-fav]').forEach(btn => btn.addEventListener('click', e => {
    e.stopPropagation();
    const code = btn.dataset.fav;
    favorites.has(code) ? favorites.delete(code) : favorites.add(code);
    store.set('favorites', [...favorites]);
    refreshRanking(false);
  }));
}
let currentItems = [];
async function refreshRanking(showStale = true) {
  $('#scopeLabel').textContent = scope.label;
  if (showStale && lastRanking && lastRanking.scopeLabel === scope.label && lastRanking.date === selectedDate) {
    currentItems = lastRanking.items;
    renderRanking(lastRanking, true);
  } else {
    $('#rankingArea').innerHTML = `<div class="loading">${esc(scope.label)}の漁港を比べて計算中…<br><small>風・波・海水温・潮の動きを取得しています</small></div>`;
  }
  const t0 = performance.now();
  const result = await computeRanking();
  if (!result) return;
  result.scopeLabel = scope.label; result.date = selectedDate;
  result.elapsedMs = Math.round(performance.now() - t0);
  currentItems = result.items;
  // 前回結果として保存（重い生データは除く）
  lastRanking = {...result, items: result.items.map(i => ({...i, td: i.td ? {...i.td, hourly: []} : null}))};
  store.set('lastRanking', lastRanking);
  renderRanking(result, false);
}
function selectPort(item, scroll) {
  selectedPort = item.port;
  renderPortDetail(item);
  renderTideTab(item);
  if (scroll) $('#portDetail').scrollIntoView({behavior: 'smooth', block: 'start'});
}
function tideChartSvg(td) {
  if (!td?.hourly?.length) return '<p class="hint">潮位データ未取得</p>';
  const pts = td.hourly;
  const cms = pts.map(p => p.cm);
  const min = Math.min(...cms), max = Math.max(...cms), span = Math.max(1, max - min);
  const W = 640, H = 150, pad = 8;
  const xy = pts.map((p, i) => [pad + i / (pts.length - 1) * (W - pad * 2),
    H - 18 - (p.cm - min) / span * (H - 36)]);
  const line = xy.map(p => p.map(v => v.toFixed(1)).join(',')).join(' ');
  const floodMarks = (td.flood || []).map(f => {
    const mins = +f.time.slice(0, 2) * 60 + +f.time.slice(3, 5);
    const x = pad + mins / 1440 * (W - pad * 2);
    return `<circle cx="${x}" cy="14" r="4" fill="#2dd4bf"/><text x="${x}" y="30" fill="#9fc3d4" font-size="11" text-anchor="middle">満 ${f.time}</text>`;
  }).join('');
  const eddMarks = (td.edd || []).map(f => {
    const mins = +f.time.slice(0, 2) * 60 + +f.time.slice(3, 5);
    const x = pad + mins / 1440 * (W - pad * 2);
    return `<circle cx="${x}" cy="${H - 6}" r="4" fill="#f59e0b"/><text x="${x}" y="${H - 14}" fill="#9fc3d4" font-size="11" text-anchor="middle">干 ${f.time}</text>`;
  }).join('');
  return `<svg class="tide-chart" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="タイドグラフ">
    <polyline points="${line}" fill="none" stroke="#2dd4bf" stroke-width="2.5"/>${floodMarks}${eddMarks}</svg>`;
}
function renderPortDetail(item) {
  const p = item.port, s = item.sum, td = item.td;
  const area = item.area;
  const catches = area ? DETAIL.catches.filter(c => c.area === area.area) : [];
  const rules = area ? DETAIL.rules.filter(r => r.area === area.area) : [];
  $('#portDetail').innerHTML = `<div class="card">
    <div class="detail-head"><h2>${esc(p.name)}漁港の詳細</h2>
      <a class="map-link" target="_blank" rel="noopener" href="https://www.google.com/maps/search/?api=1&query=${p.lat},${p.lon}">地図で開く</a></div>
    <div class="port-meta" style="margin-left:0">${esc(p.pref)} ${esc(p.muni)}・第${esc(p.type)}種漁港${p.distKm != null ? `・直線約${p.distKm.toFixed(0)}km` : ''}</div>
    ${item.cancel ? '<div class="safety danger">⚠️ 強風・高波のため<strong>中止推奨</strong>です。</div>' : ''}
    <div class="kv">
      <div class="cell"><div class="k">風（日最大）</div><div class="v">${fmtNum(s.windAvg, 1, 'm/s')}</div><div class="src">${dirLabel(s.windDir)}・突風 ${fmtNum(s.gustMax, 1, 'm/s')}</div></div>
      <div class="cell"><div class="k">波（最大）／海水温</div><div class="v">${fmtNum(s.waveMax, 1, 'm')} / ${fmtNum(s.sst, 1, '℃')}</div><div class="src">Open-Meteo 近海モデル値</div></div>
      <div class="cell"><div class="k">潮名・月齢</div><div class="v">${td ? `${esc(td.title)}・${td.moonAge.toFixed(1)}` : '未取得'}</div>
        <div class="src">${item.station ? `最寄り潮汐点 ${esc(item.station.name)}（約${item.station.distKm.toFixed(1)}km）の推算` : '内水面のため海の潮汐は対象外'}</div></div>
      <div class="cell"><div class="k">日の出／日の入り</div><div class="v">${td?.sunrise || s.sunrise || '—'} / ${td?.sunset || s.sunset || '—'}</div>
        <div class="src">満潮 ${(td?.flood || []).map(f => f.time).join('・') || '—'}／干潮 ${(td?.edd || []).map(f => f.time).join('・') || '—'}</div></div>
    </div>
    ${tideChartSvg(td)}
    ${area ? `<h3>${esc(area.area)}の釣果（出典・報告日付き）</h3>
      ${catches.length ? catches.map(c => `<div class="catch-item"><span class="tag ${c.type === 'boat' ? 'boat' : ''}">${c.type === 'boat' ? '船' : '陸っぱり'}</span><strong>${esc(c.species)}</strong> ${esc(c.spot)}<br>${esc(c.detail)}<div class="src">${esc(c.date)}報告・<a target="_blank" rel="noopener" href="${esc(c.source_url)}">${esc(c.source_name)}</a></div></div>`).join('')
        : '<p class="hint">直近の釣果報告は公開情報で確認できませんでした（推測で埋めていません）。</p>'}
      <h3>ルール・駐車場（${esc(DETAIL.checked_date)}確認）</h3>
      ${rules.map(r => `<div class="rule-item"><strong>${esc(r.spot)}</strong><br>${esc(r.rule)}<div class="src"><a target="_blank" rel="noopener" href="${esc(r.source_url)}">${esc(r.source_name)}</a></div></div>`).join('')}`
    : `<h3>釣果・ルール</h3><p class="hint">この港は未調査です。釣果・釣り禁止区域・駐車場は推測で表示しません。現地の掲示と管理者の案内を優先してください。</p>`}
  </div>`;
}
function renderTideTab(item) {
  const p = item.port, s = item.sum, td = item.td;
  $('#tideArea').innerHTML = `<div class="card">
    <h2 style="margin-top:0">${esc(p.name)}漁港（${esc(p.pref)} ${esc(p.muni)}）</h2>
    <p class="hint">${dateLabel(selectedDate)}／${item.station ? `潮汐は最寄りの${esc(item.station.name)}点（直線約${item.station.distKm.toFixed(1)}km）の推算値で、この港そのものの値ではありません。` : '内水面のため海の潮汐は表示しません。'}</p>
    <div class="kv">
      <div class="cell"><div class="k">潮名・月齢</div><div class="v">${td ? `${esc(td.title)}・${td.moonAge.toFixed(1)}` : '未取得'}</div></div>
      <div class="cell"><div class="k">潮位差</div><div class="v">${td?.range != null ? '約' + Math.round(td.range) + 'cm' : '未取得'}</div></div>
      <div class="cell"><div class="k">満潮</div><div class="v">${(td?.flood || []).map(f => `${f.time}(${Math.round(f.cm)}cm)`).join(' ') || '—'}</div></div>
      <div class="cell"><div class="k">干潮</div><div class="v">${(td?.edd || []).map(f => `${f.time}(${Math.round(f.cm)}cm)`).join(' ') || '—'}</div></div>
      <div class="cell"><div class="k">風・波</div><div class="v">${fmtNum(s.windAvg, 1, 'm/s')}・${fmtNum(s.waveMax, 1, 'm')}</div><div class="src">${dirLabel(s.windDir)}／突風 ${fmtNum(s.gustMax, 1, 'm/s')}</div></div>
      <div class="cell"><div class="k">海水温・気温</div><div class="v">${fmtNum(s.sst, 1, '℃')}・${fmtNum(s.temp, 1, '℃')}</div><div class="src">降水確率 最大 ${s.precip == null ? '未取得' : Math.round(s.precip) + '%'}</div></div>
    </div>
    ${tideChartSvg(td)}
    <p class="src">天気・風・波・海水温: Open-Meteo／潮汐: tide736.net（海上保安庁 書誌第742号の調和定数に基づく推算。航海用ではありません）</p>
  </div>`;
}
function renderSpots() {
  const byArea = {};
  for (const c of DETAIL.catches) (byArea[c.area] ||= []).push(c);
  $('#spotsArea').innerHTML = `<p class="hint">釣果・ルール・季節ターゲットは調査済みエリア（青森市・平内町・下北半島・深浦町・能代市）のみ、出典と日付付きで表示します。他の港は未調査として推測で埋めません。最終確認 ${esc(DETAIL.checked_date)}。</p>` +
    DETAIL.researched_areas.map(a => `<div class="card"><h2 style="margin-top:0">${esc(a.area)}</h2>
      <h3>直近の釣果</h3>
      ${(byArea[a.area] || []).length ? byArea[a.area].map(c => `<div class="catch-item"><span class="tag ${c.type === 'boat' ? 'boat' : ''}">${c.type === 'boat' ? '船' : '陸っぱり'}</span><strong>${esc(c.species)}</strong> ${esc(c.spot)}<br>${esc(c.detail)}<div class="src">${esc(c.date)}報告・<a target="_blank" rel="noopener" href="${esc(c.source_url)}">${esc(c.source_name)}</a></div></div>`).join('')
        : '<p class="hint">直近の釣果報告は公開情報で確認できませんでした。</p>'}
      <h3>ルール・駐車場</h3>
      ${DETAIL.rules.filter(r => r.area === a.area).map(r => `<div class="rule-item"><strong>${esc(r.spot)}</strong><br>${esc(r.rule)}<div class="src"><a target="_blank" rel="noopener" href="${esc(r.source_url)}">${esc(r.source_name)}</a></div></div>`).join('')}
    </div>`).join('') +
    `<div class="card"><h2 style="margin-top:0">季節のターゲット</h2>
      ${DETAIL.seasonal.map(s => `<div class="rule-item"><strong>${esc(s.area)}</strong>（${esc(s.season)}）<br>${esc(s.targets)}<div class="src"><a target="_blank" rel="noopener" href="${esc(s.source_url)}">${esc(s.source_name)}</a></div></div>`).join('')}
    </div>`;
}

/* ---------- 記録・チェックリスト ---------- */
const DEFAULT_CHECKLIST = ['ライフジャケット','竿・リール','仕掛け・予備の針と糸','餌・ルアー','クーラーボックス・氷','タモ・フィッシュグリップ','プライヤー・ハサミ','ヘッドライト','防寒着・レインウェア','飲み物・食料','ゴミ袋','タオル'];
function renderRecords() {
  const records = store.get('records', []);
  $('#recordAnalysis').innerHTML = records.length < 5
    ? `<div class="card">記録 ${records.length}件。傾向分析は記録5件以上で表示します（少ない記録から傾向を断定しません）。</div>`
    : (() => {
        const bySpecies = {}, byPlace = {};
        records.forEach(r => { bySpecies[r.species] = (bySpecies[r.species] || 0) + 1; byPlace[r.place] = (byPlace[r.place] || 0) + 1; });
        const top = o => Object.entries(o).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([k, v]) => `${esc(k)} ${v}件`).join('／');
        return `<div class="card"><strong>傾向（${records.length}件）</strong><br>魚種: ${top(bySpecies)}<br>場所: ${top(byPlace)}</div>`;
      })();
  $('#recordList').innerHTML = records.slice().reverse().map((r, ri) => {
    const idx = records.length - 1 - ri;
    return `<div class="card record-item"><div class="grow"><strong>${esc(r.species)}</strong> @ ${esc(r.place)}
      <div class="src">${esc(r.date || '')}${r.count ? `・${esc(r.count)}匹` : ''}${r.size ? `・最大${esc(r.size)}cm` : ''}${r.method ? `・${esc(r.method)}` : ''}</div>
      ${r.memo ? `<div>${esc(r.memo)}</div>` : ''}</div>
      <button class="del-btn" data-del="${idx}" aria-label="削除">✕</button></div>`;
  }).join('') || '<div class="card">まだ記録がありません。</div>';
  $$('[data-del]').forEach(b => b.addEventListener('click', () => {
    const recs = store.get('records', []); recs.splice(+b.dataset.del, 1);
    store.set('records', recs); renderRecords();
  }));
  const checked = store.get('checklist', {});
  $('#checklist').innerHTML = DEFAULT_CHECKLIST.map((item, i) =>
    `<label class="check-item ${checked[i] ? 'done' : ''}"><input type="checkbox" data-check="${i}" ${checked[i] ? 'checked' : ''}><span>${esc(item)}</span></label>`).join('') +
    '<button id="checkReset" class="ghost-btn wide" style="margin-top:10px">チェックをリセット</button>';
  $$('[data-check]').forEach(cb => cb.addEventListener('change', () => {
    const c = store.get('checklist', {}); c[cb.dataset.check] = cb.checked;
    store.set('checklist', c); renderRecords();
  }));
  $('#checkReset').addEventListener('click', () => { store.set('checklist', {}); renderRecords(); });
}

/* ---------- 日付ストリップ ---------- */
function renderDateStrips() {
  const html = Array.from({length: 14}, (_, i) => {
    const ds = fmtDate(new Date(Date.now() + i * 86400000));
    return `<button class="date-chip ${ds === selectedDate ? 'active' : ''}" data-date="${ds}">${dateLabel(ds)}<small>${tideNameApprox(ds)}</small></button>`;
  }).join('');
  $('#dateStrip').innerHTML = html;
  $('#dateStrip2').innerHTML = html;
  $$('.date-chip').forEach(chip => chip.addEventListener('click', () => {
    selectedDate = chip.dataset.date;
    renderDateStrips();
    refreshRanking(true);
  }));
}

/* ---------- 範囲シート ---------- */
function toKatakana(s) {
  return s.replace(/[ぁ-ん]/g, c => String.fromCharCode(c.charCodeAt(0) + 0x60));
}
function openScopeSheet() {
  $('#scopeSheet').classList.remove('hidden');
  $('#regionChips').innerHTML = Object.keys(REGIONS).map(r =>
    `<button data-region="${r}">${r}</button>`).join('');
  $$('#regionChips button').forEach(b => b.addEventListener('click', () => {
    $$('#regionChips button').forEach(x => x.classList.toggle('active', x === b));
    $('#prefChips').innerHTML = REGIONS[b.dataset.region]
      .filter(p => PREFS.includes(p))
      .map(p => `<button data-pref="${p}" class="${scope.kind === 'pref' && scope.pref === p ? 'active' : ''}">${p}</button>`).join('');
    $$('#prefChips button').forEach(pb => pb.addEventListener('click', () => {
      setScope({kind: 'pref', pref: pb.dataset.pref, label: pb.dataset.pref});
    }));
  }));
}
function setScope(newScope) {
  scope = newScope;
  store.set('scope', scope);
  $('#scopeSheet').classList.add('hidden');
  selectedPort = null;
  refreshRanking(false);
}
function bindScopeSheet() {
  $('#scopeBtn').addEventListener('click', openScopeSheet);
  $('#scopeClose').addEventListener('click', () => $('#scopeSheet').classList.add('hidden'));
  $('#scopeSheet').addEventListener('click', e => { if (e.target.id === 'scopeSheet') $('#scopeSheet').classList.add('hidden'); });
  $$('#radiusChips button').forEach(b => b.addEventListener('click', () => {
    const radius = +b.dataset.radius;
    if (!navigator.geolocation) { $('#geoHint').textContent = 'この端末では現在地を取得できません。都道府県か検索で選んでください。'; return; }
    $('#geoHint').textContent = '現在地を取得中…';
    navigator.geolocation.getCurrentPosition(
      pos => setScope({kind: 'radius', lat: pos.coords.latitude, lon: pos.coords.longitude,
                       radius, label: `現在地から${radius}km以内`}),
      () => { $('#geoHint').textContent = '現在地を取得できませんでした。位置情報の許可を確認するか、都道府県・検索で選んでください。'; },
      {timeout: 10000});
  }));
  $('#favScopeBtn').addEventListener('click', () => {
    if (!favorites.size) { $('#geoHint').textContent = 'お気に入りがまだありません。港カードの☆で登録できます。'; return; }
    setScope({kind: 'fav', label: 'お気に入りの港', lat: scope.lat ?? null, lon: scope.lon ?? null});
  });
  $('#portSearch').addEventListener('input', e => {
    const q = e.target.value.trim();
    const box = $('#searchResults');
    if (q.length < 1) { box.innerHTML = ''; return; }
    const qk = toKatakana(q);
    const hits = PORTS.filter(p => p.lat != null &&
      (p.name.includes(q) || p.reading.includes(qk) || p.muni.includes(q) || p.pref.includes(q))).slice(0, 12);
    box.innerHTML = hits.map(p =>
      `<button class="search-item" data-search-port="${p.code}"><span>${esc(p.name)}漁港</span><small>${esc(p.pref)} ${esc(p.muni)}</small></button>`).join('')
      || '<p class="hint">見つかりませんでした。</p>';
    $$('[data-search-port]').forEach(b => b.addEventListener('click', () => {
      const p = PORTS.find(x => x.code === b.dataset.searchPort);
      setScope({kind: 'radius', lat: p.lat, lon: p.lon, radius: 30, label: `${p.name}漁港から30km以内`});
    }));
  });
}

/* ---------- 初期化 ---------- */
async function init() {
  const [portsRes, stationsRes, detailRes] = await Promise.all([
    fetch('data/ports.json').then(r => r.json()),
    fetch('data/tide-stations.json').then(r => r.json()),
    fetch('data/detail.json').then(r => r.json())
  ]);
  PREFS = portsRes.prefs;
  PORTS = portsRes.ports.map(r => ({code: r[0], name: r[1], reading: r[2], pref: PREFS[r[3]],
                                    muni: r[4], type: r[5], lat: r[6], lon: r[7]}));
  STATIONS = stationsRes.stations.map(r => ({pc: r[0], hc: r[1], name: r[2], lat: r[3], lon: r[4]}));
  DETAIL = detailRes;
  $('#sourceNotes').innerHTML = `
    <p>漁港一覧: 水産庁「漁港一覧」令和8年4月1日現在（公式${portsRes.total_official}港中${portsRes.count}港を収録）。座標: 国土交通省 国土数値情報 漁港データ C09-06（平成18年度）で確認できた${portsRes.with_coords}港分。座標が確認できない港は推測で補完せず、ランキング対象外にしています。</p>
    <p>天気・風・波・海水温: <a target="_blank" rel="noopener" href="https://open-meteo.com/">Open-Meteo</a>（近海モデル値。実測ではありません）。</p>
    <p>潮汐: <a target="_blank" rel="noopener" href="https://tide736.net/">tide736.net</a>（海上保安庁 書誌第742号 日本沿岸潮汐調和定数表に基づく推算。最寄り潮汐点の値で、航海用ではありません）。内水面（滋賀県・琵琶湖）の漁港では海の潮汐を表示しません。</p>
    <p>釣果・ルール: 調査済みエリアのみ出典・報告日付きで表示（最終確認 ${esc(DETAIL.checked_date)}）。${esc(DETAIL.note)}</p>
    <p>スコアは風・波・潮の動き・まずめ時合・近さ・海水温・釣果の新しさ（調査済み港のみ）の目安です。釣果が保証されるものではありません。安全判断は現地の表示と最新情報を優先してください。</p>`;
  renderDateStrips();
  renderSpots();
  renderRecords();
  bindScopeSheet();
  $('#scopeLabel').textContent = scope.label;
  await refreshRanking(true);
}
$$('#bottomNav button').forEach(b => b.addEventListener('click', () => {
  $$('#bottomNav button').forEach(x => x.classList.toggle('active', x === b));
  $$('.tab').forEach(t => t.classList.toggle('active', t.id === 'tab-' + b.dataset.tab));
  window.scrollTo({top: 0});
}));
$('#refreshBtn').addEventListener('click', () => {
  // キャッシュを捨てて再取得
  Object.keys(localStorage).filter(k => k.startsWith('fn_cache_')).forEach(k => localStorage.removeItem(k));
  refreshRanking(false);
});
$('#recMoreBtn').addEventListener('click', () => $('#recMore').classList.toggle('hidden'));
$('#recordForm').addEventListener('submit', e => {
  e.preventDefault();
  const records = store.get('records', []);
  records.push({
    place: $('#recPlace').value.trim(), species: $('#recSpecies').value.trim(),
    date: $('#recDate').value || todayStr(), count: $('#recCount').value,
    size: $('#recSize').value, method: $('#recMethod').value.trim(), memo: $('#recMemo').value.trim()
  });
  store.set('records', records);
  e.target.reset();
  renderRecords();
});
function updateOnline() { $('#offlineBanner').classList.toggle('hidden', navigator.onLine); }
window.addEventListener('online', updateOnline);
window.addEventListener('offline', updateOnline);
updateOnline();
let deferredInstall = null;
window.addEventListener('beforeinstallprompt', e => {
  e.preventDefault(); deferredInstall = e;
  $('#installBtn').classList.remove('hidden');
});
$('#installBtn').addEventListener('click', async () => {
  if (!deferredInstall) return;
  deferredInstall.prompt();
  await deferredInstall.userChoice;
  deferredInstall = null;
  $('#installBtn').classList.add('hidden');
});
if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => navigator.serviceWorker.register('sw.js').catch(() => {}));
}
init().catch(err => {
  $('#rankingArea').innerHTML = `<div class="card">データの読み込みに失敗しました。通信環境を確認して再読み込みしてください。<br><small>${esc(err.message)}</small></div>`;
});
