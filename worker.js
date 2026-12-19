/* Gleisblick / Train-Radar – Cloudflare Worker
 *
 * Läuft nur für Adressen unter /api/ (siehe wrangler.toml, run_worker_first).
 * Alles andere liefert Cloudflare direkt als statische Datei aus.
 *
 * /api/status   → { db, tw }  (sind DB-Schlüssel bzw. Träwelling-Zugang hinterlegt?)
 * /api/tw/…     → Träwelling-Anbindung (Anmeldung, Check-in), siehe unten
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
    if (url.pathname.startsWith('/api/tw/')) return handleTw(request, env, url);
    if (request.method !== 'GET') return json({ error: 'Nur GET' }, 405);
    // Nur Aufrufe aus der eigenen Seite (Browser schicken diese Kopfzeilen mit)
    const site = request.headers.get('Sec-Fetch-Site');
    const origin = request.headers.get('Origin');
    if ((site && site !== 'same-origin' && site !== 'none') || (origin && safeHost(origin) !== url.host)) {
      return json({ error: 'Nicht erlaubt' }, 403);
    }
    const hasKey = !!(env.DB_CLIENT_ID && env.DB_API_KEY);
    if (url.pathname === '/api/status') return json({ db: hasKey, tw: !!(env.TW_CLIENT_ID && env.TW_CLIENT_SECRET), v: 3, api: 'openboards' });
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

/* ======================================================================
 * Träwelling: Verbindung per OAuth 2 (Authorization Code + PKCE)
 *
 * /api/tw/login      → leitet zur Anmeldung bei traewelling.de weiter
 * /api/tw/callback   → Rückkehr von Träwelling, tauscht den Code gegen Tokens
 * /api/tw/me         → { connected, user }
 * /api/tw/active     → aktueller Check-in oder null
 * /api/tw/trip       → Halte der Fahrt laut Träwelling (?tripId=&lineName=)
 * /api/tw/checkin    → POST, checkt ein
 * /api/tw/logout     → POST, meldet ab und löscht die Cookies
 *
 * Secrets in Cloudflare: TW_CLIENT_ID, TW_CLIENT_SECRET (Anwendung unter traewelling.de/settings/applications,
 * „Vertraulich“ an, Weiterleitungs-URL https://<deine-adresse>/api/tw/callback).
 * Die Tokens liegen verschlüsselt (AES-GCM) in HttpOnly-Cookies. Das JavaScript der Seite sieht sie nie.
 * Träwelling ruft die Fahrten bei Transitous ab, daher passen die Fahrt-IDs von Gleisblick direkt.
 * ====================================================================== */

const TW = 'https://traewelling.de';
const TW_SCOPES = 'read-statuses write-statuses';
const CK_A = '__Host-tw_a', CK_R = '__Host-tw_r', CK_O = '__Host-tw_o';
const UA = 'Gleisblick/1.6 (Train-Radar; +https://github.com/PixlCheesecake/Train-Radar)';
const GRUND = new Set(['abgelehnt', 'sitzung', 'token', 'nicht-eingerichtet', 'fehler']);

async function handleTw(request, env, url) {
  const p = url.pathname.slice('/api/tw/'.length), m = request.method;
  const configured = !!(env.TW_CLIENT_ID && env.TW_CLIENT_SECRET);
  if (p === 'login' && m === 'GET') return twLogin(env, url, configured);
  if (p === 'callback' && m === 'GET') return twCallback(request, env, url, configured);
  // Alles Weitere nur aus der eigenen Seite
  const site = request.headers.get('Sec-Fetch-Site'), origin = request.headers.get('Origin');
  if ((site && site !== 'same-origin' && site !== 'none') || (origin && safeHost(origin) !== url.host)) return json({ error: 'Nicht erlaubt' }, 403);
  if (m === 'POST' && request.headers.get('X-Gleisblick') !== '1') return json({ error: 'Nicht erlaubt' }, 403);
  if (!configured) return json({ error: 'Träwelling ist nicht eingerichtet', code: 'setup' }, 501);
  const ctx = { env, set: [], cookies: parseCookies(request), at: null, refreshed: false };
  let res;
  try {
    if (p === 'me' && m === 'GET') res = await twMe(ctx);
    else if (p === 'active' && m === 'GET') res = await twActive(ctx);
    else if (p === 'trip' && m === 'GET') res = await twTrip(ctx, url.searchParams);
    else if (p === 'checkin' && m === 'POST') res = await twCheckin(ctx, request);
    else if (p === 'logout' && m === 'POST') res = await twLogout(ctx);
    else res = json({ error: 'Nicht gefunden' }, 404);
  } catch (e) {
    if (e.code === 'login' && p === 'me') res = json({ connected: false });
    else res = json({ error: e.message || 'Fehler', code: e.code || null }, e.status || 502);
  }
  return withCookies(res, ctx.set);
}

/* ---------- Anmeldung ---------- */
async function twLogin(env, url, configured) {
  const back = safeBack(url.searchParams.get('b'));
  if (!configured) return redirect('/?tw=fehler&grund=nicht-eingerichtet' + back, []);
  const state = rnd(24), verifier = rnd(48);
  const challenge = b64u(new Uint8Array(await crypto.subtle.digest('SHA-256', enc(verifier))));
  const sealed = await seal(env, CK_O, { s: state, v: verifier, b: back, t: Date.now() });
  const au = new URL(TW + '/oauth/authorize');
  au.search = new URLSearchParams({
    client_id: env.TW_CLIENT_ID, redirect_uri: url.origin + '/api/tw/callback', response_type: 'code',
    scope: TW_SCOPES, state, code_challenge: challenge, code_challenge_method: 'S256'
  }).toString();
  return redirect(au.toString(), [cookie(CK_O, sealed, 600)]);
}

async function twCallback(request, env, url, configured) {
  const ck = parseCookies(request);
  const o = configured && ck[CK_O] ? await unseal(env, CK_O, ck[CK_O]) : null;
  const clear = cookie(CK_O, '', 0), back = (o && safeBack(o.b)) || '';
  const fail = g => redirect('/?tw=fehler&grund=' + (GRUND.has(g) ? g : 'fehler') + back, [clear]);
  if (!configured) return fail('nicht-eingerichtet');
  const err = url.searchParams.get('error');
  if (err) return fail(err === 'access_denied' ? 'abgelehnt' : 'fehler');
  const code = url.searchParams.get('code'), state = url.searchParams.get('state');
  if (!o || !code || !state || state !== o.s || Date.now() - o.t > 600e3) return fail('sitzung');
  let tok;
  try {
    tok = await tokenRequest(env, { grant_type: 'authorization_code', code, redirect_uri: url.origin + '/api/tw/callback', code_verifier: o.v });
  } catch (e) { return fail('token'); }
  if (!tok || tok.invalid) return fail('token');
  return redirect('/?tw=ok' + back, [clear, ...await tokenCookies(env, tok)]);
}

/* Fehler 400/401 bei Träwelling: Token ungültig → { invalid: true }. Netz- oder Serverfehler → Ausnahme. */
async function tokenRequest(env, params) {
  const r = await fetch(TW + '/oauth/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json', 'User-Agent': UA },
    body: new URLSearchParams({ client_id: env.TW_CLIENT_ID, client_secret: env.TW_CLIENT_SECRET, ...params }).toString()
  });
  if (r.status === 400 || r.status === 401) return { invalid: true };
  if (!r.ok) throw twErr(502, 'Träwelling antwortet gerade nicht (HTTP ' + r.status + ')');
  const j = await r.json().catch(() => null);
  if (!j || !j.access_token) throw twErr(502, 'Unerwartete Antwort von Träwelling');
  return j;
}

async function tokenCookies(env, tok) {
  const out = [];
  const a = await seal(env, CK_A, { t: tok.access_token });
  // Zu lange Cookies verwerfen Browser stillschweigend; dann wird bei Bedarf über das Refresh-Token erneuert
  if (a.length < 3900) out.push(cookie(CK_A, a, Math.max(60, (+tok.expires_in || 3600) - 120)));
  if (tok.refresh_token) out.push(cookie(CK_R, await seal(env, CK_R, { t: tok.refresh_token }), 29 * 86400));
  return out;
}

async function access(ctx, force) {
  if (!force) {
    if (ctx.at) return ctx.at;
    const a = ctx.cookies[CK_A] ? await unseal(ctx.env, CK_A, ctx.cookies[CK_A]) : null;
    if (a && a.t) return (ctx.at = a.t);
  }
  if (ctx.refreshed) return null;
  const r = ctx.cookies[CK_R] ? await unseal(ctx.env, CK_R, ctx.cookies[CK_R]) : null;
  if (!r || !r.t) return null;
  ctx.refreshed = true;
  const tok = await tokenRequest(ctx.env, { grant_type: 'refresh_token', refresh_token: r.t });
  if (tok.invalid) { dropTokens(ctx); return null; }
  ctx.set.push(...await tokenCookies(ctx.env, tok));
  return (ctx.at = tok.access_token);
}
function dropTokens(ctx) { ctx.set.push(cookie(CK_A, '', 0), cookie(CK_R, '', 0)); ctx.cookies = {}; ctx.at = null; }

async function twApi(ctx, method, path, body) {
  let at = await access(ctx, false);
  if (!at) throw twErr(401, 'Nicht mit Träwelling verbunden', 'login');
  const call = t => fetch(TW + path, {
    method,
    headers: Object.assign({ Authorization: 'Bearer ' + t, Accept: 'application/json', 'User-Agent': UA }, body ? { 'Content-Type': 'application/json' } : {}),
    body: body ? JSON.stringify(body) : undefined
  });
  let r = await call(at);
  if (r.status === 401) {
    at = await access(ctx, true);
    if (!at) { dropTokens(ctx); throw twErr(401, 'Verbindung zu Träwelling abgelaufen', 'login'); }
    r = await call(at);
    if (r.status === 401) { dropTokens(ctx); throw twErr(401, 'Verbindung zu Träwelling abgelaufen', 'login'); }
  }
  return r;
}

async function upstreamError(r, fallback) {
  const j = await r.json().catch(() => null);
  const msg = j && typeof j.message === 'string' ? j.message.slice(0, 200) : '';
  const e = twErr(r.status >= 400 && r.status < 600 ? r.status : 502, fallback + (msg ? ' (' + msg + ')' : ''));
  if (r.status === 406 || /privacy/i.test(msg)) { e.code = 'privacy'; e.message = 'Bitte bei Träwelling zuerst die aktuelle Datenschutzerklärung bestätigen.'; }
  if (r.status === 403 && /scope/i.test(msg)) { e.code = 'login'; e.message = 'Berechtigung fehlt, bitte neu verbinden.'; }
  return e;
}

/* ---------- Abfragen ---------- */
async function twMe(ctx) {
  const r = await twApi(ctx, 'GET', '/api/v1/auth/user');
  if (!r.ok) throw await upstreamError(r, 'Profil nicht abrufbar');
  const j = await r.json(), u = j.data || j;
  return json({
    connected: true,
    user: {
      username: str(u.username, 60), name: str(u.displayName, 80),
      points: u.pointsEnabled === false ? null : num(u.points), distance: num(u.totalDistance), duration: num(u.totalDuration),
      visibility: [0, 1, 2, 3, 4, 5].includes(u.defaultStatusVisibility) ? u.defaultStatusVisibility : 0
    }
  });
}

async function twActive(ctx) {
  const r = await twApi(ctx, 'GET', '/api/v1/user/statuses/active');
  if (r.status === 204 || r.status === 404) return json({ status: null });
  if (!r.ok) throw await upstreamError(r, 'Aktueller Check-in nicht abrufbar');
  const j = await r.json().catch(() => null), s = j && (j.data || j);
  return json({ status: s && s.checkin ? redStatus(s) : null });
}

function redStop(o) {
  if (!o) return null;
  return {
    name: str(o.station && o.station.name, 120),
    arrPlan: o.arrivalPlanned || null, arr: o.arrivalReal || null,
    depPlan: o.departurePlanned || null, dep: o.departureReal || null
  };
}
function redStatus(s) {
  const c = s.checkin || {};
  return {
    id: num(s.id), uuid: str(s.uuid, 60), url: TW + '/status/' + encodeURIComponent(s.uuid || s.id),
    tripId: str(c.hafasId, 300), lineName: str(c.lineName, 80), number: str(c.journeyNumber || c.number, 20),
    category: str(c.category, 40), distance: num(c.distance), duration: num(c.duration), points: num(c.points),
    from: redStop(c.origin), to: redStop(c.destination), user: str(s.user && s.user.username, 60)
  };
}

async function twTrip(ctx, q) {
  const tripId = q.get('tripId') || '', lineName = (q.get('lineName') || '').trim();
  if (!tripId || tripId.length > 300 || !lineName || lineName.length > 80) throw twErr(400, 'Ungültige Fahrt');
  const r = await twApi(ctx, 'GET', '/api/v1/trains/trip?' + new URLSearchParams({ hafasTripId: tripId, lineName }).toString());
  if (r.status === 404) throw twErr(404, 'Diese Fahrt kennt Träwelling nicht.');
  if (r.status === 503 || r.status === 502) throw twErr(503, 'Träwelling erreicht seine Fahrplandaten gerade nicht.');
  if (!r.ok) throw await upstreamError(r, 'Fahrt bei Träwelling nicht abrufbar');
  const j = await r.json(), d = j.data || j;
  const stops = (d.stopovers || []).filter(s => s && s.station && s.station.id != null).map(s => ({
    id: num(s.station.id), name: str(s.station.name, 120),
    arrPlan: s.arrivalPlanned || null, arr: s.arrivalReal || null,
    depPlan: s.departurePlanned || null, dep: s.departureReal || null,
    cancelled: !!s.cancelled,
    platform: str(s.departurePlatformReal || s.departurePlatformPlanned || s.arrivalPlatformReal || s.arrivalPlatformPlanned || s.platform, 12) || null
  }));
  return json({ tripId: str(d.tripId, 300) || tripId, lineName: str(d.lineName, 80) || lineName, number: str(d.journeyNumber || d.number, 20), checkins: num(d.checkinCount), stops });
}

async function twCheckin(ctx, request) {
  const raw = await request.text();
  if (raw.length > 4000) throw twErr(413, 'Anfrage zu groß');
  let b; try { b = JSON.parse(raw); } catch (e) { throw twErr(400, 'Ungültige Anfrage'); }
  const okDate = v => typeof v === 'string' && v.length < 40 && !isNaN(Date.parse(v));
  if (!b || typeof b.tripId !== 'string' || !b.tripId || b.tripId.length > 300) throw twErr(400, 'Ungültige Fahrt');
  if (typeof b.lineName !== 'string' || !b.lineName.trim() || b.lineName.length > 80) throw twErr(400, 'Ungültige Linie');
  if (!Number.isInteger(b.start) || b.start <= 0 || !Number.isInteger(b.destination) || b.destination <= 0) throw twErr(400, 'Einstieg oder Ausstieg fehlt');
  if (b.start === b.destination) throw twErr(400, 'Einstieg und Ausstieg sind gleich');
  if (!okDate(b.departure) || !okDate(b.arrival)) throw twErr(400, 'Zeiten fehlen');
  if (b.body != null && (typeof b.body !== 'string' || [...b.body].length > 280)) throw twErr(400, 'Text zu lang (höchstens 280 Zeichen)');
  const vis = Number.isInteger(b.visibility) && b.visibility >= 0 && b.visibility <= 5 ? b.visibility : 0;
  const bus = Number.isInteger(b.business) && b.business >= 0 && b.business <= 2 ? b.business : 0;
  const payload = {
    tripId: b.tripId, lineName: b.lineName.trim(), start: b.start, destination: b.destination,
    departure: b.departure, arrival: b.arrival, visibility: vis, business: bus
  };
  if (b.body && b.body.trim()) payload.body = b.body.trim();
  if (b.force === true) payload.force = true;
  const r = await twApi(ctx, 'POST', '/api/v1/trains/checkin', payload);
  if (r.status === 409) {
    const j = await r.json().catch(() => null);
    const list = ((j && j.data && j.data.conflicts) || []).slice(0, 5).map(redStatus);
    return json({ conflict: list }, 409);
  }
  if (!r.ok) throw await upstreamError(r, r.status === 400 ? 'Check-in abgelehnt' : 'Check-in fehlgeschlagen');
  const j = await r.json(), d = j.data || j, st = d.status || {};
  const also = (d.alsoOnThisConnection || []).map(s => s && s.user && s.user.username).filter(Boolean).slice(0, 8).map(u => str(u, 60));
  return json({ ok: true, points: d.points ? num(d.points.points) : null, status: st.checkin ? redStatus(st) : null, also }, 201);
}

async function twLogout(ctx) {
  try {
    const at = await access(ctx, false);
    if (at) await fetch(TW + '/api/v1/auth/logout', { method: 'POST', headers: { Authorization: 'Bearer ' + at, Accept: 'application/json', 'User-Agent': UA } });
  } catch (e) { /* Abmelden hier klappt trotzdem */ }
  dropTokens(ctx);
  return json({ ok: true });
}

/* ---------- Hilfen: Cookies, Verschlüsselung ---------- */
function twErr(status, msg, code) { const e = new Error(msg); e.status = status; if (code) e.code = code; return e; }
const str = (v, n) => (v == null ? '' : String(v)).slice(0, n);
const num = v => (typeof v === 'number' && isFinite(v) ? v : (v != null && v !== '' && isFinite(+v) ? +v : null));
const enc = s => new TextEncoder().encode(s);
function b64u(bytes) { let s = ''; for (const x of bytes) s += String.fromCharCode(x); return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); }
function unb64u(s) { const b = atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4)); return Uint8Array.from(b, c => c.charCodeAt(0)); }
function rnd(n) { return b64u(crypto.getRandomValues(new Uint8Array(n))); }
function safeBack(b) { return typeof b === 'string' && /^#[A-Za-z0-9=%._~:|+\-]{1,300}$/.test(b) ? b : ''; }
function parseCookies(request) {
  const out = {};
  for (const part of (request.headers.get('Cookie') || '').split(';')) {
    const i = part.indexOf('='); if (i < 0) continue;
    out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}
function cookie(name, val, maxAge) { return name + '=' + val + '; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=' + maxAge; }
function redirect(loc, cookies) {
  const h = new Headers({ Location: loc, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
  for (const c of cookies) h.append('Set-Cookie', c);
  return new Response(null, { status: 302, headers: h });
}
function withCookies(res, list) {
  if (!list.length) return res;
  const r = new Response(res.body, res);
  for (const c of list) r.headers.append('Set-Cookie', c);
  return r;
}
const keyCache = new Map();
async function cookieKey(env) {
  const s = env.TW_CLIENT_SECRET;
  if (keyCache.has(s)) return keyCache.get(s);
  const base = await crypto.subtle.importKey('raw', enc(s), 'HKDF', false, ['deriveKey']);
  const k = await crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: enc('gleisblick-tw-cookie-v1'), info: enc('aes-gcm') },
    base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  keyCache.set(s, k);
  return k;
}
async function seal(env, name, obj) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: enc(name) }, await cookieKey(env), enc(JSON.stringify(obj))));
  const all = new Uint8Array(12 + ct.length); all.set(iv); all.set(ct, 12);
  return b64u(all);
}
async function unseal(env, name, val) {
  try {
    const all = unb64u(val);
    const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: all.slice(0, 12), additionalData: enc(name) }, await cookieKey(env), all.slice(12));
    return JSON.parse(new TextDecoder().decode(pt));
  } catch (e) { return null; }
}
