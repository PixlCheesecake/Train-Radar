/* Gleisblick / Train-Radar – Cloudflare Worker
 *
 * Läuft nur für Adressen unter /api/ (siehe wrangler.toml, run_worker_first).
 * Alles andere liefert Cloudflare direkt als statische Datei aus.
 *
 * /api/status   → { db: true|false }  (ist ein DB-API-Schlüssel hinterlegt?)
 * /api/db/zug   → Verspätungsgründe, Hinweise und Störungen der DB für einen Zug an einem Halt
 *                 ?eva=8000105&t=<geplante Zeit, ms>&nr=593&kat=ICE&linie=
 *
 * Datenquelle: DB OpenBoards API (DB API Marketplace), löst die Timetables API ab.
 * Die Zugangsdaten liegen als Secrets in Cloudflare (DB_CLIENT_ID, DB_API_KEY)
 * und gelangen nie in den Browser.
 *
 * Aufbau der Antwort (laut OpenAPI-Beschreibung, Version 1.0.x):
 *   departures[] / arrivals[]  je Halt eines Zuges, mit time, timeSchedule, cancelled, additional,
 *                              messages[] (Nummern), journeyInfo{…, messages[]}, transport{…, via[]}, platform{name}
 *   messages{ risCauseCodes[], risQualityDeviations[], notes[], disruptions[], attributes[] }
 *                              je Eintrag messageID + descriptions[{language, text}]
 *   stopPlaces[]               Haltestellen (für Namen der Via-Halte)
 */

const DB_BASE = 'https://apis.deutschebahn.com/db-api-marketplace/apis/open-boards/v1';
const BUCKET = 10 * 60e3;       // Zeitfenster werden auf 10 Minuten gerastert, damit sich Abrufe teilen lassen
const TTL = 45e3;               // dieselbe Tafel höchstens alle 45 s neu abrufen
const mem = new Map();          // Zwischenspeicher dieser Worker-Instanz
const inflight = new Map();     // laufende Abrufe (gleichzeitige Anfragen teilen sich einen)

/* Rückfall: Texte zu den Gründen, falls die DB nur eine Nummer ohne Text liefert. */
const TEXT = {
  2: 'Polizeieinsatz', 3: 'Feuerwehreinsatz auf der Strecke', 4: 'Kurzfristiger Personalausfall',
  5: 'Ärztliche Versorgung eines Fahrgastes', 6: 'Betätigen der Notbremse', 7: 'Unbefugte Personen auf der Strecke',
  8: 'Notarzteinsatz auf der Strecke', 9: 'Streikauswirkungen', 10: 'Tiere auf der Strecke', 11: 'Unwetter',
  14: 'Defekt am Bahnhof', 15: 'Beeinträchtigung durch Vandalismus', 16: 'Entschärfung einer Fliegerbombe',
  17: 'Beschädigung einer Brücke', 18: 'Umgestürzter Baum auf der Strecke', 19: 'Unfall an einem Bahnübergang',
  20: 'Tiere im Gleis', 21: 'Warten auf Anschlussreisende', 22: 'Witterungsbedingte Beeinträchtigungen',
  23: 'Betriebsstabilisierung', 24: 'Verspätung im Ausland', 28: 'Gegenstände auf der Strecke',
  30: 'Personalausfall im Stellwerk', 31: 'Bauarbeiten', 32: 'Längere Haltezeit am Bahnhof',
  33: 'Defekt an der Oberleitung', 34: 'Defekt an einem Signal', 35: 'Streckensperrung',
  36: 'Technische Störung am Zug', 37: 'Kurzfristiger Fahrzeugausfall', 38: 'Defekt an der Strecke',
  39: 'Stau / hohes Verkehrsaufkommen', 40: 'Defektes Stellwerk', 41: 'Defekt an einem Bahnübergang',
  42: 'Außerplanmäßige Geschwindigkeitsbeschränkung', 43: 'Verspätung eines vorausfahrenden Zuges',
  44: 'Warten auf einen entgegenkommenden Zug', 45: 'Vorfahrt eines anderen Zuges', 46: 'Vorfahrt eines anderen Zuges',
  47: 'Verspätete Bereitstellung', 48: 'Verspätung aus vorheriger Fahrt', 49: 'Kurzfristiger Personalausfall',
  50: 'Kurzfristige Erkrankung von Personal', 51: 'Verspätetes Personal aus vorheriger Fahrt', 52: 'Streik',
  53: 'Unwetterauswirkungen', 54: 'Verfügbarkeit der Gleise derzeit eingeschränkt',
  55: 'Technischer Defekt an einem anderen Zug', 57: 'Zusätzlicher Halt', 58: 'Umleitung', 59: 'Schnee und Eis',
  60: 'Witterungsbedingt verminderte Geschwindigkeit', 61: 'Defekte Tür', 63: 'Technische Untersuchung am Zug',
  64: 'Defekt an einer Weiche', 65: 'Erdrutsch', 66: 'Hochwasser', 67: 'Behördliche Maßnahme',
  68: 'Hohes Fahrgastaufkommen', 69: 'Zug verkehrt mit verminderter Geschwindigkeit', 99: 'Verzögerungen im Betriebsablauf'
};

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
    if (url.pathname === '/api/status') return json({ db: hasKey, v: 2, api: 'openboards' });
    if (url.pathname === '/api/db/zug') {
      if (!hasKey) return json({ error: 'Kein DB-API-Schlüssel hinterlegt' }, 501);
      try {
        return json(await zugInfo(url.searchParams, env), 200, 30);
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

async function zugInfo(q, env) {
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

  let station = '';
  for (const dir of ['departures', 'arrivals']) {   // Endhalte haben keine Abfahrt, Starthalte keine Ankunft
    const board = await getBoard(dir, eva, t, env);
    if (!station) station = stopName(board, eva);
    const hit = pick(board[dir] || [], { nr, kat, linie, t });
    if (hit) return { ok: true, gefunden: true, station, eva, ...describe(hit, dir, board) };
  }
  return { ok: true, gefunden: false, station, eva };
}

/* ---------- Zuordnung des Zuges ---------- */
function numOf(d) {
  const tr = d.transport || {}, ji = d.journeyInfo || {};
  const n = tr.journeyNumber ?? ji.headerJourneyNumber;
  if (n != null) return String(n);
  const m = /(\d{1,6})\s*$/.exec(tr.journeyDescription || '');
  return m ? m[1] : '';
}
function lineOf(d) { return String(((d.transport || {}).line || {}).name || '').toUpperCase().replace(/\s+/g, ''); }
function catOf(d) { return String((d.transport || {}).category || '').toUpperCase(); }

function pick(list, { nr, kat, linie, t }) {
  let best = null, bd = 1e12;
  for (const d of list) {
    const ts = Date.parse(d.timeSchedule || d.time || '');
    const dist = Number.isFinite(ts) ? Math.abs(ts - t) : 0;
    if (dist > 4 * 60e3) continue;
    let ok;
    if (nr) ok = numOf(d) === nr;
    else {
      const l = lineOf(d), c = catOf(d);
      ok = (!kat || c === kat) && (!linie || l === linie || c + l === linie);
    }
    if (ok && dist < bd) { best = d; bd = dist; }
  }
  return best;
}

/* ---------- Aufbereitung ---------- */
function pickText(descs, field) {
  if (!Array.isArray(descs) || !descs.length) return '';
  const de = descs.find(x => x && /^de/i.test(x.language || '')) || descs[0];
  return String((de && (de[field] || (field === 'textShort' ? de.text : de.textShort) || de.text)) || '').trim();
}

function describe(d, dir, board) {
  const ids = new Set([...(d.messages || []), ...((d.journeyInfo || {}).messages || [])].map(String));
  const M = board.messages || {};
  const mine = (arr) => (Array.isArray(arr) ? arr : []).filter(m => m && ids.has(String(m.messageID)));
  const gruende = [], hinweise = [], stoerungen = [], seen = new Set();
  const add = (list, o) => { const k = o.text.toLowerCase(); if (o.text && !seen.has(k)) { seen.add(k); list.push(o); } };

  for (const m of mine(M.risCauseCodes)) {
    let text = pickText(m.descriptions, 'text');
    const code = Number(m.code);
    if (!text && TEXT[code]) text = TEXT[code];
    add(gruende, { code: Number.isFinite(code) ? code : 0, text, zeit: '' });
  }
  for (const m of mine(M.risQualityDeviations)) add(hinweise, { code: Number(m.code) || 0, text: pickText(m.descriptions, 'text'), zeit: '' });
  for (const m of mine(M.notes)) add(hinweise, { code: 0, text: pickText(m.descriptions, 'textShort'), zeit: '' });
  for (const m of mine(M.disruptions)) {
    const de = (m.descriptions || []).find(x => x && /^de/i.test(x.language || '')) || (m.descriptions || [])[0] || {};
    add(stoerungen, { text: String(de.textShort || de.text || '').trim(), zeit: '', von: '', bis: '' });
  }

  // Geänderter Laufweg: Via-Halte, die neu hinzukommen oder wegfallen
  const via = ((d.transport || {}).via) || [];
  const neu = [], weg = [];
  for (const v of via) {
    const nm = stopName(board, v.evaNumber);
    if (!nm) continue;
    if (v.additional && !v.cancelled) neu.push(nm); else if (v.cancelled && !v.additional) weg.push(nm);
  }
  const ji = d.journeyInfo || {};
  const ausfall = !!(d.cancelled || ji.journeyCancelled);
  const zeiten = () => ({
    plan: hhmm(d.timeSchedule), ist: hhmm(d.time || d.timeSchedule),
    gleis: (d.platform || {}).name || (d.platformSchedule || {}).name || '', plangleis: (d.platformSchedule || {}).name || ''
  });
  const z = zeiten();
  return {
    zug: { kat: (d.transport || {}).category || '', nr: numOf(d), linie: ((d.transport || {}).line || {}).name || '' },
    an: dir === 'arrivals' ? z : null, ab: dir === 'departures' ? z : null, ausfall,
    gruende: gruende.slice(0, 5), hinweise: hinweise.slice(0, 6), stoerungen: stoerungen.slice(0, 4),
    umleitung: neu.length || weg.length ? { neu, weg } : null,
    quelle: 'Deutsche Bahn, OpenBoards API (CC BY 4.0)'
  };
}

/* Name einer Haltestelle aus dem Block stopPlaces (Aufbau tolerant gelesen) */
function stopName(board, eva) {
  const list = board && board.stopPlaces;
  if (!Array.isArray(list) || eva == null) return '';
  const sp = list.find(x => x && String(x.evaNumber) === String(eva));
  return sp ? firstName(sp, 0) : '';
}
function firstName(o, depth) {
  if (!o || depth > 3) return '';
  if (typeof o === 'string') return '';
  if (Array.isArray(o)) {
    const de = o.find(x => x && /^de/i.test(x.language || '')) || o[0];
    return firstName(de, depth + 1);
  }
  for (const k of ['name', 'text', 'longName', 'shortName']) if (typeof o[k] === 'string' && o[k]) return o[k];
  for (const k of Object.keys(o)) {
    if (/name/i.test(k)) { const r = firstName(o[k], depth + 1); if (r) return r; }
  }
  return '';
}

/* ---------- Abruf mit Zwischenspeicher ---------- */
async function getBoard(dir, eva, t, env) {
  const start = Math.floor((t - 20 * 60e3) / BUCKET) * BUCKET;
  const key = dir + '|' + eva + '|' + start;
  const now = Date.now();
  const hit = mem.get(key);
  if (hit && now - hit.at < TTL) return hit.data;
  if (inflight.has(key)) return inflight.get(key);
  const p = (async () => {
    const body = {
      stopPlaceOrStation: { evaNumbers: [eva] },
      timeWindow: { timeStart: new Date(start).toISOString(), timeEnd: new Date(start + 95 * 60e3).toISOString() },
      maxViaStops: 12,
      maxEntriesPerTransportType: 100,
      languages: ['deu']
    };
    const r = await fetch(DB_BASE + '/' + dir, {
      method: 'POST',
      headers: {
        'DB-Client-Id': env.DB_CLIENT_ID, 'DB-Api-Key': env.DB_API_KEY,
        'Content-Type': 'application/json', Accept: 'application/vnd.de.db.ris+json'
      },
      body: JSON.stringify(body)
    });
    if (r.status === 404 || r.status === 410) return {};      // Halt unbekannt oder keine Fahrten
    if (!r.ok) {
      if (hit) return hit.data;                                // lieber etwas ältere Daten als nichts
      const e = new Error(r.status === 401 || r.status === 403 ? 'DB-API: Schlüssel oder OpenBoards-Abo fehlt'
        : r.status === 429 ? 'DB-API: zu viele Anfragen' : 'DB-API antwortet nicht (' + r.status + ')');
      e.status = 502; e.upstream = r.status;
      throw e;
    }
    const data = await r.json();
    mem.delete(key);
    mem.set(key, { at: Date.now(), data });
    if (mem.size > 24) mem.delete(mem.keys().next().value);
    return data;
  })();
  inflight.set(key, p);
  try { return await p; } finally { inflight.delete(key); }
}

/* ---------- Zeit ---------- */
const HM = new Intl.DateTimeFormat('de-DE', { timeZone: 'Europe/Berlin', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
function hhmm(iso) {
  const ms = Date.parse(iso || '');
  return Number.isFinite(ms) ? HM.format(new Date(ms)) : '';
}
