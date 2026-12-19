/* Gleisblick / Train-Radar – Cloudflare Worker
 *
 * Läuft nur für Adressen unter /api/ (siehe wrangler.toml, run_worker_first).
 * Alles andere liefert Cloudflare direkt als statische Datei aus.
 *
 * /api/status   → { db: true|false }  (ist ein DB-API-Schlüssel hinterlegt?)
 * /api/db/zug   → Verspätungsgründe, Hinweise und Störungen der DB für einen Zug an einem Halt
 *                 ?eva=8000105&t=<geplante Zeit, ms>&nr=593&kat=ICE&linie=
 *
 * Datenquelle: DB Timetables API (DB API Marketplace), Lizenz CC BY 4.0.
 * Die Zugangsdaten liegen als Secrets in Cloudflare (DB_CLIENT_ID, DB_API_KEY)
 * und gelangen nie in den Browser.
 */

const DB_BASE = 'https://apis.deutschebahn.com/db-api-marketplace/apis/timetables/v1';
const PLAN_TTL = 30 * 60e3;   // Fahrplan einer Stunde ändert sich kaum
const FCHG_TTL = 60e3;        // Änderungen: höchstens einmal pro Minute und Bahnhof abrufen
const mem = new Map();        // Zwischenspeicher dieser Worker-Instanz (rohe XML-Antworten)
const planMemo = new Map();   // bereits gelesene Fahrpläne

/* Meldungscodes der DB (Timetables/IRIS) → Text.
   Zusammengestellt nach Travel::Status::DE::IRIS (derf), dort aus DB-Unterlagen. */
const TEXT = {
  2: 'Polizeieinsatz', 3: 'Feuerwehreinsatz auf der Strecke', 4: 'Kurzfristiger Personalausfall',
  5: 'Ärztliche Versorgung eines Fahrgastes', 6: 'Betätigen der Notbremse', 7: 'Unbefugte Personen auf der Strecke',
  8: 'Notarzteinsatz auf der Strecke', 9: 'Streikauswirkungen', 10: 'Tiere auf der Strecke', 11: 'Unwetter',
  12: 'Warten auf ein verspätetes Schiff', 13: 'Pass- und Zollkontrolle', 14: 'Defekt am Bahnhof',
  15: 'Beeinträchtigung durch Vandalismus', 16: 'Entschärfung einer Fliegerbombe', 17: 'Beschädigung einer Brücke',
  18: 'Umgestürzter Baum auf der Strecke', 19: 'Unfall an einem Bahnübergang', 20: 'Tiere im Gleis',
  21: 'Warten auf Anschlussreisende', 22: 'Witterungsbedingte Beeinträchtigungen', 23: 'Betriebsstabilisierung',
  24: 'Verspätung im Ausland', 25: 'Bereitstellung weiterer Wagen', 26: 'Abhängen von Wagen',
  27: 'Technische Störung am Bus', 28: 'Gegenstände auf der Strecke', 29: 'Ersatzverkehr mit Bus ist eingerichtet',
  30: 'Personalausfall im Stellwerk', 31: 'Bauarbeiten', 32: 'Längere Haltezeit am Bahnhof',
  33: 'Defekt an der Oberleitung', 34: 'Defekt an einem Signal', 35: 'Streckensperrung',
  36: 'Technische Störung am Zug', 37: 'Kurzfristiger Fahrzeugausfall', 38: 'Defekt an der Strecke',
  39: 'Stau / hohes Verkehrsaufkommen', 40: 'Defektes Stellwerk', 41: 'Defekt an einem Bahnübergang',
  42: 'Außerplanmäßige Geschwindigkeitsbeschränkung', 43: 'Verspätung eines vorausfahrenden Zuges',
  44: 'Warten auf einen entgegenkommenden Zug', 45: 'Vorfahrt eines anderen Zuges', 46: 'Vorfahrt eines anderen Zuges',
  47: 'Verspätete Bereitstellung', 48: 'Verspätung aus vorheriger Fahrt', 49: 'Kurzfristiger Personalausfall',
  50: 'Kurzfristige Erkrankung von Personal', 51: 'Verspätetes Personal aus vorheriger Fahrt', 52: 'Streik',
  53: 'Unwetterauswirkungen', 54: 'Verfügbarkeit der Gleise derzeit eingeschränkt',
  55: 'Technischer Defekt an einem anderen Zug', 56: 'Laden der Antriebsbatterie', 57: 'Zusätzlicher Halt',
  58: 'Umleitung', 59: 'Schnee und Eis', 60: 'Witterungsbedingt verminderte Geschwindigkeit', 61: 'Defekte Tür',
  62: 'Behobener Defekt am Zug', 63: 'Technische Untersuchung am Zug', 64: 'Defekt an einer Weiche',
  65: 'Erdrutsch', 66: 'Hochwasser', 67: 'Behördliche Maßnahme', 68: 'Hohes Fahrgastaufkommen',
  69: 'Zug verkehrt mit verminderter Geschwindigkeit', 70: 'WLAN nicht verfügbar', 71: 'Eingeschränktes WLAN',
  72: 'Info/Entertainment nicht verfügbar', 73: 'Heute: Mehrzweckabteil vorne', 74: 'Heute: Mehrzweckabteil hinten',
  75: 'Heute: 1. Klasse vorne', 76: 'Heute: 1. Klasse hinten', 77: '1. Klasse fehlt',
  78: 'Ersatzverkehr mit Bus ist eingerichtet', 79: 'Mehrzweckabteil fehlt', 80: 'Abweichende Wagenreihung',
  81: 'Fahrzeugtausch', 82: 'Mehrere Wagen fehlen', 83: 'Heute ohne fahrzeuggebundene Einstiegshilfe',
  84: 'Zug verkehrt richtig gereiht', 85: 'Ein Wagen fehlt', 86: 'Gesamter Zug ohne Reservierung',
  87: 'Einzelne Wagen ohne Reservierung', 88: 'Keine Qualitätsmängel', 89: 'Reservierungen sind wieder vorhanden',
  90: 'Kein gastronomisches Angebot', 91: 'Fahrradmitnahme nicht möglich',
  92: 'Fahrradmitnahme kann nicht garantiert werden', 93: 'Behindertengerechte Einrichtung fehlt',
  94: 'Ersatzbewirtschaftung', 95: 'Universaltoilette fehlt', 96: 'Zustieg kann nicht garantiert werden',
  97: 'Hohe Auslastung', 98: 'Sonstige Qualitätsmängel', 99: 'Verzögerungen im Betriebsablauf'
};
// Eine neuere Meldung hebt ältere auf (z. B. „richtig gereiht“ nach „abweichende Wagenreihung“)
const RESOLVES = { 84: [80, 81, 82, 85], 89: [86, 87], 62: [36, 61, 63] };

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (request.method !== 'GET') return json({ error: 'Nur GET' }, 405);
    // Nur Aufrufe aus der eigenen Seite (Browser schicken diese Kopfzeilen mit)
    const site = request.headers.get('Sec-Fetch-Site');
    const origin = request.headers.get('Origin');
    if ((site && site !== 'same-origin' && site !== 'none') || (origin && safeHost(origin) !== url.host)) {
      return json({ error: 'Nicht erlaubt' }, 403);
    }
    const hasKey = !!(env.DB_CLIENT_ID && env.DB_API_KEY);
    if (url.pathname === '/api/status') return json({ db: hasKey, v: 1 });
    if (url.pathname === '/api/db/zug') {
      if (!hasKey) return json({ error: 'Kein DB-API-Schlüssel hinterlegt' }, 501);
      try {
        return json(await zugInfo(url.searchParams, env, ctx), 200, 30);
      } catch (e) {
        const status = e.status || 502;
        return json({ error: e.message || 'Fehler', upstream: e.upstream || null }, status);
      }
    }
    if (env.ASSETS) return env.ASSETS.fetch(request);
    return json({ error: 'Nicht gefunden' }, 404);
  }
};

function safeHost(u) { try { return new URL(u).host; } catch (e) { return ''; } }

function json(obj, status = 200, maxAge = 0) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': maxAge ? 'private, max-age=' + maxAge : 'no-store',
      'X-Content-Type-Options': 'nosniff'
    }
  });
}

function bad(msg) { const e = new Error(msg); e.status = 400; return e; }

async function zugInfo(q, env, ctx) {
  const eva = q.get('eva') || '';
  const t = Number(q.get('t'));
  const nr = (q.get('nr') || '').trim();
  const kat = (q.get('kat') || '').trim().toUpperCase();
  const linie = (q.get('linie') || '').trim().toUpperCase();
  if (!/^\d{6,8}$/.test(eva)) throw bad('eva fehlt');
  if (!Number.isFinite(t) || Math.abs(t - Date.now()) > 36 * 3600e3) throw bad('t ungültig');
  if (nr && !/^\d{1,6}$/.test(nr)) throw bad('nr ungültig');
  if (kat && !/^[A-ZÄÖÜ]{1,6}$/.test(kat)) throw bad('kat ungültig');
  if (linie && !/^[A-Z0-9]{1,6}$/.test(linie)) throw bad('linie ungültig');
  if (!nr && !linie && !kat) throw bad('nr, linie oder kat angeben');

  const want = berlinMinutes(t);
  const hours = [0, -1, 1].map(o => berlinParts(t + o * 3600e3));
  let station = '', found = null;
  for (const h of hours) {
    const plan = await getPlan('plan/' + eva + '/' + h.date + '/' + h.hour, env, ctx);
    if (plan.station) station = plan.station;
    found = pick(plan.list, { nr, kat, linie, want });
    if (found) break;
  }
  if (!found) return { ok: true, gefunden: false, station, eva };

  // Die Änderungsliste großer Bahnhöfe ist lang: nur den einen Zug herauslösen (spart Rechenzeit)
  const chgXml = await cached('fchg/' + eva, FCHG_TTL, env, ctx);
  const c = findS(chgXml, found.id);
  return { ok: true, gefunden: true, station: station || stationOf(chgXml), eva, ...describe(found, c) };
}

function pick(list, { nr, kat, linie, want }) {
  let best = null, bd = 1e9;
  for (const s of list) {
    if (!s.tl) continue;
    const times = [s.ar && s.ar.pt, s.dp && s.dp.pt].filter(Boolean).map(irisMinutes);
    if (!times.length) continue;
    const d = Math.min(...times.map(x => Math.abs(x - want)));
    if (d > 3) continue;
    let ok;
    if (nr) ok = s.tl.n === nr;
    else {
      const l = ((s.ar && s.ar.l) || (s.dp && s.dp.l) || '').toUpperCase();
      const c = (s.tl.c || '').toUpperCase();
      ok = (!kat || c === kat) && (!linie || l === linie || c + l === linie);
    }
    if (ok && d < bd) { best = s; bd = d; }
  }
  return best;
}

function describe(p, c) {
  const msgs = [];
  for (const m of [...p.m, ...(c ? c.m : [])]) msgs.push(m);
  const seen = new Set(), gruende = [], hinweise = [], stoerungen = [];
  // neueste zuerst
  msgs.sort((a, b) => (b.ts || '').localeCompare(a.ts || ''));
  const resolved = new Set();
  for (const m of msgs) {
    const code = Number(m.c);
    const key = (m.t || '') + '|' + (m.c || m.cat || m.id);
    if (seen.has(key)) continue;
    seen.add(key);
    if ((m.t === 'd' || m.t === 'q') && code > 1 && code < 100 && TEXT[code]) {
      if (resolved.has(code)) continue;
      for (const r of RESOLVES[code] || []) resolved.add(r);
      (m.t === 'd' ? gruende : hinweise).push({ code, text: TEXT[code], zeit: hhmm(m.ts) });
    } else if (m.t === 'h' && m.cat) {
      stoerungen.push({ text: m.cat, zeit: hhmm(m.ts), von: hhmm(m.from), bis: hhmm(m.to) });
    }
  }
  const ar = merge(p.ar, c && c.ar), dp = merge(p.dp, c && c.dp);
  const ausfall = (ar && ar.cs === 'c') || (dp && dp.cs === 'c');
  // Geänderter Laufweg (Umleitung): Halte, die neu hinzukommen oder wegfallen
  let umleitung = null;
  const diff = (plan, ist) => {
    if (!ist || ist === plan) return null;
    const a = (plan || '').split('|').filter(Boolean), b = ist.split('|').filter(Boolean);
    const neu = b.filter(x => !a.includes(x)), weg = a.filter(x => !b.includes(x));
    return neu.length || weg.length ? { neu, weg } : null;
  };
  const u1 = ar && diff(ar.ppth, ar.cpth), u2 = dp && diff(dp.ppth, dp.cpth);
  if (u1 || u2) umleitung = { neu: [...(u1 ? u1.neu : []), ...(u2 ? u2.neu : [])], weg: [...(u1 ? u1.weg : []), ...(u2 ? u2.weg : [])] };
  const zeiten = x => x ? { plan: hhmm(x.pt), ist: hhmm(x.ct || x.pt), gleis: x.cp || x.pp || '', plangleis: x.pp || '' } : null;
  return {
    zug: { kat: p.tl.c || '', nr: p.tl.n || '', linie: (p.ar && p.ar.l) || (p.dp && p.dp.l) || '' },
    an: zeiten(ar), ab: zeiten(dp), ausfall: !!ausfall,
    gruende: gruende.slice(0, 5), hinweise: hinweise.slice(0, 6), stoerungen: stoerungen.slice(0, 4), umleitung,
    quelle: 'Deutsche Bahn, Timetables API (CC BY 4.0)'
  };
}

function merge(a, b) { return a || b ? Object.assign({}, a || {}, b || {}) : null; }

async function getPlan(path, env, ctx) {
  const xml = await cached(path, PLAN_TTL, env, ctx);
  let p = planMemo.get(path);
  if (!p || p.xml !== xml) {
    p = { xml, val: parseTimetable(xml) };
    planMemo.set(path, p);
    if (planMemo.size > 120) planMemo.delete(planMemo.keys().next().value);
  }
  return p.val;
}

function stationOf(xml) {
  const head = xml.match(/<timetable\b([^>]*)>/);
  return head ? (attrs(head[1]).station || '') : '';
}

function findS(xml, id) {
  let i = xml.indexOf('id="' + id + '"');
  if (i < 0) i = xml.indexOf("id='" + id + "'");
  if (i < 0) return null;
  const st = xml.lastIndexOf('<s ', i);
  if (st < 0 || xml.lastIndexOf('>', i) > st) return null;
  const gt = xml.indexOf('>', i);
  if (gt < 0) return null;
  let end;
  if (xml[gt - 1] === '/') end = gt + 1;
  else {
    const close = xml.indexOf('</s>', gt);
    if (close < 0) return null;
    end = close + 4;
  }
  return parseTimetable(xml.slice(st, end)).list[0] || null;
}

/* ---------- Abruf mit Zwischenspeicher ---------- */
async function cached(path, ttl, env, ctx) {
  const now = Date.now();
  const hit = mem.get(path);  // liefert den rohen XML-Text
  if (hit && now - hit.at < ttl) return hit.xml;
  const ckey = new Request('https://cache.train-radar.invalid/' + path);
  let xml = null;
  try {
    const r = await caches.default.match(ckey);
    if (r) xml = await r.text();
  } catch (e) { /* Cache API nicht verfügbar */ }
  if (xml == null) {
    const r = await fetch(DB_BASE + '/' + path, {
      headers: { 'DB-Client-Id': env.DB_CLIENT_ID, 'DB-Api-Key': env.DB_API_KEY, Accept: 'application/xml' }
    });
    if (r.status === 404 || r.status === 410) xml = '<timetable/>';
    else if (!r.ok) {
      const e = new Error(r.status === 401 || r.status === 403 ? 'DB-API-Schlüssel abgelehnt' : r.status === 429 ? 'DB-API: zu viele Anfragen' : 'DB-API antwortet nicht');
      e.status = 502; e.upstream = r.status;
      if (hit) return hit.xml; // lieber etwas ältere Daten als nichts
      throw e;
    } else xml = await r.text();
    try {
      ctx.waitUntil(caches.default.put(ckey, new Response(xml, { headers: { 'Cache-Control': 'max-age=' + Math.round(ttl / 1000) } })));
    } catch (e) { /* egal */ }
  }
  mem.delete(path);
  mem.set(path, { at: now, xml });
  if (mem.size > 80) mem.delete(mem.keys().next().value);
  return xml;
}

/* ---------- XML (einfach gehalten, die DB-Antworten sind flach) ---------- */
const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
function decodeEnt(s) {
  return s.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (m, e) =>
    e[0] === '#' ? String.fromCodePoint(e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10)) : (ENT[e] ?? m));
}
function attrs(s) {
  const o = {};
  s.replace(/([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g, (_, k, v1, v2) => { o[k] = decodeEnt(v1 ?? v2 ?? ''); return ''; });
  return o;
}
function parseTimetable(xml) {
  const head = xml.match(/<timetable\b([^>]*)>/);
  const station = head ? (attrs(head[1]).station || '') : '';
  const list = [];
  const re = /<s\s([^>]*?)(\/>|>([\s\S]*?)<\/s>)/g;
  let m;
  while ((m = re.exec(xml))) {
    const s = Object.assign(attrs(m[1]), { m: [] });
    const body = (m[3] || '').replace(/<ref\b[\s\S]*?<\/ref>/g, '');
    const tre = /<(tl|ar|dp|m)\s([^>]*?)\/?>/g;
    let x;
    while ((x = tre.exec(body))) {
      const a = attrs(x[2]);
      if (x[1] === 'm') s.m.push(a);
      else if (!s[x[1]]) s[x[1]] = a;
    }
    list.push(s);
  }
  return { station, list };
}

/* ---------- Zeit (DB rechnet in deutscher Ortszeit, Format JJMMTTHHMM) ---------- */
const FMT = new Intl.DateTimeFormat('de-DE', {
  timeZone: 'Europe/Berlin', year: '2-digit', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
});
function berlinParts(ms) {
  const p = {};
  for (const x of FMT.formatToParts(new Date(ms))) p[x.type] = x.value;
  return { date: p.year + p.month + p.day, hour: p.hour, minute: p.minute };
}
function berlinMinutes(ms) {
  const p = berlinParts(ms);
  return irisMinutes(p.date + p.hour + p.minute);
}
function irisMinutes(s) {
  if (!s || s.length < 10) return NaN;
  return Date.UTC(2000 + +s.slice(0, 2), +s.slice(2, 4) - 1, +s.slice(4, 6), +s.slice(6, 8), +s.slice(8, 10)) / 60e3;
}
function hhmm(s) { return s && s.length >= 10 ? s.slice(6, 8) + ':' + s.slice(8, 10) : ''; }

