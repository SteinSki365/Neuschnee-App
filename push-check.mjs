// Neuschnee – Prüfung für Push-Mitteilungen (läuft alle 2 Stunden über GitHub Actions)
// Rechnet wie die App: Median aus drei Modellen, Schneeanteil nach Temperatur, Abgleich mit Messstationen.
import fs from 'node:fs';
import webpush from 'web-push';

const FALLEN_MIN = Number(process.env.FALLEN_MIN || 10);     // cm in den letzten 24 h
const EXPECTED_MIN = Number(process.env.EXPECTED_MIN || 10); // cm in den nächsten 24 h
const QUIET = [22, 7];                                       // Ruhezeit (Uhr, Europe/Berlin)
const TZ = 'Europe/Berlin';
const APP_URL = 'https://steinski365.github.io/Neuschnee-App/';
const VAPID_PUBLIC = 'BJwcWgc4El3cr2aP8iXn2_7oab1XNbEBmesmba7nyTH1-kkKqAX7qCNpBf6pB08oMMh6RKjixqdLTwZkSVyZKx0';
const TEST = String(process.env.TEST) === 'true';
const DRY = !!process.env.DRY_RUN;

const MODELS = ['geosphere_seamless', 'dwd_icon_seamless', 'ecmwf_ifs'];
const ST_KITZ = ['Kitzbüheler Horn Schneestation', 'Fieberbrunn-Reckmoos'];
const AREAS = [
  {id: 'chiemgau', name: 'Chiemgauer Alpen', st: {names: ST_KITZ, w: .25}, berg: [
    {n: 'Kampenwand', lat: 47.7553, lon: 12.3657, el: 1669}, {n: 'Hochries', lat: 47.7476, lon: 12.2491, el: 1569}, {n: 'Hochfelln', lat: 47.7626, lon: 12.5574, el: 1674}]},
  {id: 'steinplatte', name: 'Steinplatte', st: {names: ST_KITZ, w: .5}, berg: [{n: 'Steinplatte Bergstation', lat: 47.6100, lon: 12.5810, el: 1860}]},
  {id: 'hochfuegen', name: 'Hochfügen', st: {names: ['Penken', 'Tuxerjoch Schneestation'], w: .5}, berg: [{n: 'Waidoffen Bergstation', lat: 47.2500, lon: 11.8700, el: 2430}]},
  {id: 'lofer', name: 'Lofer', st: {names: ST_KITZ, w: .5}, berg: [{n: 'Grubhörndl', lat: 47.5960, lon: 12.6500, el: 1747}]},
  {id: 'hofgastein', name: 'Bad Hofgastein', st: {names: [], w: 0}, berg: [{n: 'Schlossalm Kleine Scharte', lat: 47.1530, lon: 13.0640, el: 2050}]}
];
const SETZUNG = 1.10;

const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const snowFrac = T => T == null ? 0 : T <= 0 ? 1 : T >= 2 ? 0 : 1 - T / 2;
const median = a => { const v = a.filter(x => x != null && !isNaN(x)).sort((x, y) => x - y); if (!v.length) return null; const m = v.length >> 1; return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2; };
const sum = (a, i0, i1) => { let s = 0, n = 0; for (let i = Math.max(0, i0); i <= Math.min(a.length - 1, i1); i++) if (a[i] != null) { s += a[i]; n++; } return n ? s : null; };
const dayKey = d => new Intl.DateTimeFormat('en-CA', {timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit'}).format(d);
const hourBerlin = d => Number(new Intl.DateTimeFormat('en-GB', {timeZone: TZ, hour: '2-digit', hour12: false}).format(d)) % 24;
const cm = v => String(Math.round(v || 0));

async function getJSON(url){ const r = await fetch(url); if (!r.ok) throw new Error(url.slice(0, 60) + ' → ' + r.status); return r.json(); }

async function stations(){
  const want = new Set(AREAS.flatMap(a => a.st.names));
  try {
    const j = await getJSON('https://static.avalanche.report/weather_stations/stations.geojson'), out = [];
    for (const f of j.features || []) {
      const p = f.properties || {}, c = (f.geometry || {}).coordinates || [];
      if (!want.has(p.name) || c.length < 2) continue;
      const t = Date.parse(p.date); if (!t || Date.now() - t > 36 * 36e5) continue;
      const num = v => v == null || v === '' || isNaN(+v) ? null : Math.max(0, +v);
      out.push({name: p.name, lat: +c[1], lon: +c[0], alt: +(c[2] || 0), t, h: [num(p.HSD24), num(p.HSD48), num(p.HSD72)]});
    }
    return out;
  } catch (e) { console.log('Stationen nicht verfügbar:', e.message); return []; }
}

async function compute(){
  const st = await stations();
  const pts = AREAS.flatMap((a, ai) => a.berg.map(p => ({...p, ai}))).concat(st.map((s, si) => ({n: s.name, lat: s.lat, lon: s.lon, el: Math.round(s.alt), si})));
  const q = m => 'https://api.open-meteo.com/v1/forecast?' + new URLSearchParams({
    latitude: pts.map(p => p.lat.toFixed(4)).join(','), longitude: pts.map(p => p.lon.toFixed(4)).join(','), elevation: pts.map(p => p.el).join(','),
    hourly: 'precipitation,temperature_2m', models: m, past_days: '4', forecast_days: '3', timeformat: 'unixtime', timezone: TZ});
  const res = await Promise.allSettled(MODELS.map(m => getJSON(q(m))));
  const raw = res.map(r => r.status === 'fulfilled' ? (Array.isArray(r.value) ? r.value : [r.value]) : null).filter(r => r && r.length === pts.length);
  if (!raw.length) throw new Error('Keine Modelldaten');
  const base = raw[0][0].hourly.time, now = Date.now() / 1000;
  const lastIdx = t => Math.max(0, base.findLastIndex(x => x <= t)), ni = lastIdx(now);
  const snowOf = k => base.map((t, i) => median(raw.map(r => { const h = r[k].hourly, j = h.time.indexOf(t); if (j < 0) return null;
    const P = h.precipitation[j], T = h.temperature_2m[j]; return P == null || T == null ? null : P * snowFrac(T); })));
  const series = pts.map((_, k) => snowOf(k));
  const kSt = {};
  st.forEach((s, si) => { const k = pts.findIndex(p => p.si === si), a = series[k], i = lastIdx(s.t / 1000);
    const M = [sum(a, i - 23, i), sum(a, i - 47, i), sum(a, i - 71, i)]; let sm = 0, sh = 0;
    M.forEach((m, j) => { if (m != null && s.h[j] != null) { sm += m; sh += s.h[j] * SETZUNG; } });
    if (sm >= 3) kSt[s.name] = clamp(sh / sm, .5, 1.8); });
  return AREAS.map((a, ai) => {
    const ks = a.st.names.map(n => kSt[n]).filter(v => v != null);
    const f = ks.length ? 1 + a.st.w * (ks.reduce((x, y) => x + y, 0) / ks.length - 1) : 1;
    const vals = pts.map((p, k) => p.ai === ai ? {n: p.n, el: p.el, p24: (sum(series[k], ni - 23, ni) || 0) * f, n24: (sum(series[k], ni + 1, ni + 24) || 0) * f} : null).filter(Boolean);
    const main = vals.reduce((b, v) => v.p24 + v.n24 > b.p24 + b.n24 ? v : b, vals[0]);
    return {...a, ...main, f};
  });
}

function readSubs(){
  // Codes kommen aus dem GitHub-Secret PUSH_SUBS (eine Zeile pro Gerät); push-subs.txt nur noch als Altbestand
  const txt = (process.env.PUSH_SUBS || '') + '\n' + (fs.existsSync('push-subs.txt') ? fs.readFileSync('push-subs.txt', 'utf8') : '');
  const seen = new Set();
  return txt.split(/\r?\n/).map(l => l.trim()).filter(l => l && !l.startsWith('#'))
    .map(l => { try { return JSON.parse(l); } catch { console.log('Zeile ist kein gültiger Code und wird übersprungen.'); return null; } })
    .filter(s => s && s.endpoint && !seen.has(s.endpoint) && seen.add(s.endpoint));
}

async function send(subs, msg){
  if (DRY) { console.log('[Probelauf] würde senden:', JSON.stringify(msg)); return; }
  for (const s of subs) {
    try { await webpush.sendNotification(s, JSON.stringify(msg), {TTL: 6 * 3600}); console.log('gesendet an', new URL(s.endpoint).host); }
    catch (e) { console.log('Fehler', e.statusCode || '', (e.body || e.message || '').toString().slice(0, 120), e.statusCode === 410 || e.statusCode === 404 ? '(Gerät abgemeldet, Zeile kann gelöscht werden)' : ''); }
  }
}

const statePath = 'push-state.json';
const state = fs.existsSync(statePath) ? JSON.parse(fs.readFileSync(statePath, 'utf8')) : {sent: {}};
if (!DRY) {
  // Leerzeichen, Zeilenumbrüche oder versehentlich mitkopierter Text im Secret stören nicht: gesucht wird der 43 Zeichen lange Schlüssel
  const raw = process.env.VAPID_PRIVATE_KEY || '';
  const key = (raw.match(/(?<![A-Za-z0-9_-])[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/) || [])[0];
  if (!raw.trim()) throw new Error('Secret VAPID_PRIVATE_KEY fehlt (Settings → Secrets and variables → Actions).');
  if (!key) throw new Error(`Secret VAPID_PRIVATE_KEY enthält keinen gültigen Schlüssel (erwartet: 43 Zeichen aus Buchstaben, Ziffern, - und _; gefunden: ${raw.trim().length} Zeichen). Bitte den Inhalt von vapid-private.txt neu einfügen.`);
  webpush.setVapidDetails(APP_URL, VAPID_PUBLIC, key);
}
const subs = readSubs();
console.log('Geräte:', subs.length);
const nowD = new Date(), today = dayKey(nowD);

const areas = await compute();
areas.forEach(a => console.log(`${a.name}: letzte 24 h ${a.p24.toFixed(1)} cm, nächste 24 h ${a.n24.toFixed(1)} cm (${a.n}, Faktor ${a.f.toFixed(2)})`));

if (TEST) {
  const top = areas.slice().sort((x, y) => y.p24 - x.p24)[0];
  await send(subs, {title: '❄️ Test: Neuschnee-App', body: `Mitteilungen funktionieren. Aktuell: ${top.name} ${cm(top.p24)} cm in 24 h.`, tag: 'test', url: APP_URL});
} else if ((process.env.FAKE_HOUR ? +process.env.FAKE_HOUR : hourBerlin(nowD)) >= QUIET[0] || (process.env.FAKE_HOUR ? +process.env.FAKE_HOUR : hourBerlin(nowD)) < QUIET[1]) {
  console.log('Ruhezeit, keine Mitteilung. Wird nach', QUIET[1], 'Uhr nachgeholt.');
} else {
  const fallen = areas.filter(a => a.p24 >= FALLEN_MIN && !state.sent[`${a.id}|fallen|${today}`]);
  const expected = areas.filter(a => a.n24 >= EXPECTED_MIN && !state.sent[`${a.id}|expected|${today}`]);
  if (fallen.length) {
    fallen.sort((x, y) => y.p24 - x.p24);
    await send(subs, {title: '❄️ Neuschnee gefallen', body: fallen.map(a => `${a.name} ${cm(a.p24)} cm`).join(' · ') + ' in den letzten 24 h', tag: 'fallen', url: APP_URL});
    fallen.forEach(a => state.sent[`${a.id}|fallen|${today}`] = Date.now());
  }
  if (expected.length) {
    expected.sort((x, y) => y.n24 - x.n24);
    await send(subs, {title: '🌨️ Neuschnee erwartet', body: expected.map(a => `${a.name} ${cm(a.n24)} cm`).join(' · ') + ' in den nächsten 24 h', tag: 'expected', url: APP_URL});
    expected.forEach(a => state.sent[`${a.id}|expected|${today}`] = Date.now());
  }
  if (!fallen.length && !expected.length) console.log('Nichts Neues zu melden.');
}
// alte Einträge (älter als 10 Tage) entfernen
for (const k of Object.keys(state.sent)) if (Date.now() - state.sent[k] > 10 * 864e5) delete state.sent[k];
fs.writeFileSync(statePath, JSON.stringify(state, null, 1) + '\n');
