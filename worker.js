/* Gleisblick / Train-Radar – Cloudflare Worker
 *
 * Läuft nur für Adressen unter /api/ (siehe wrangler.toml, run_worker_first).
 * Alles andere liefert Cloudflare direkt als statische Datei aus.
 *
 * /api/status   → { db, tw }  (sind DB-Schlüssel bzw. Träwelling-Zugang hinterlegt?)
 * /api/tw/…     → Träwelling-Anbindung (Anmeldung, Check-in), siehe unten
 * /api/osm/rail  → Signale und Gleise an einer Stelle (OpenStreetMap), siehe unten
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
    if (url.pathname.startsWith('/api/push/')) return handlePush(request, env, url);
    if (url.pathname.startsWith('/api/osm/')) return handleOsm(request, env, url, ctx);
    if (request.method !== 'GET') return json({ error: 'Nur GET' }, 405);
    // Nur Aufrufe aus der eigenen Seite (Browser schicken diese Kopfzeilen mit)
    const site = request.headers.get('Sec-Fetch-Site');
    const origin = request.headers.get('Origin');
    if ((site && site !== 'same-origin' && site !== 'none') || (origin && safeHost(origin) !== url.host)) {
      return json({ error: 'Nicht erlaubt' }, 403);
    }
    const hasKey = !!(env.DB_CLIENT_ID && env.DB_API_KEY);
    if (url.pathname === '/api/status') return json({ db: hasKey, tw: !!(env.TW_CLIENT_ID && env.TW_CLIENT_SECRET), push: !!env.WECKER, osm: true, v: 5, api: 'openboards' });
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
 * /api/tw/exit       → POST, Ausstieg ändern
 * /api/tw/friends    → Freunde gerade unterwegs
 * /api/tw/stats      → Statistik eines Jahres (?year=)
 * /api/tw/routemap   → gefahrene Strecken als Linien (?year= oder alle)
 * /api/tw/delete     → POST, Check-in löschen
 *
 * Secrets in Cloudflare: TW_CLIENT_ID, TW_CLIENT_SECRET (Anwendung unter traewelling.de/settings/applications,
 * „Vertraulich“ an, Weiterleitungs-URL https://<deine-adresse>/api/tw/callback).
 * Die Tokens liegen verschlüsselt (AES-GCM) in HttpOnly-Cookies. Das JavaScript der Seite sieht sie nie.
 * Träwelling ruft die Fahrten bei Transitous ab, daher passen die Fahrt-IDs von Gleisblick direkt.
 * ====================================================================== */

const TW = 'https://traewelling.de';
const TW_SCOPES = 'read-statuses write-statuses read-statistics';
const TW_OLD_SCOPES = 'read-statuses write-statuses';
const CK_A = '__Host-tw_a', CK_R = '__Host-tw_r', CK_O = '__Host-tw_o';
const UA = 'Gleisblick/2.0 (Train-Radar; +https://github.com/PixlCheesecake/Train-Radar)';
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
    else if (p === 'exit' && m === 'POST') res = await twExit(ctx, request);
    else if (p === 'friends' && m === 'GET') res = await twFriends(ctx);
    else if (p === 'stats' && m === 'GET') res = await twStats(ctx, url.searchParams);
    else if (p === 'routemap' && m === 'GET') res = await twRouteMap(ctx, url.searchParams);
    else if (p === 'delete' && m === 'POST') res = await twDelete(ctx, request);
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

async function tokenCookies(env, tok, scopes) {
  const out = [];
  const a = await seal(env, CK_A, { t: tok.access_token });
  // Zu lange Cookies verwerfen Browser stillschweigend; dann wird bei Bedarf über das Refresh-Token erneuert
  if (a.length < 3900) out.push(cookie(CK_A, a, Math.max(60, (+tok.expires_in || 3600) - 120)));
  if (tok.refresh_token) out.push(cookie(CK_R, await seal(env, CK_R, { t: tok.refresh_token, s: scopes || TW_SCOPES }), 29 * 86400));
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
  ctx.set.push(...await tokenCookies(ctx.env, tok, r.s || TW_OLD_SCOPES));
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
  if (r.status === 403 && /scope/i.test(msg)) { e.code = 'scope'; e.message = 'Für diese Funktion fehlt eine Berechtigung. Bitte einmal neu mit Träwelling verbinden.'; }
  return e;
}

/* ---------- Abfragen ---------- */
async function twMe(ctx) {
  const r = await twApi(ctx, 'GET', '/api/v1/auth/user');
  if (!r.ok) throw await upstreamError(r, 'Profil nicht abrufbar');
  const j = await r.json(), u = j.data || j;
  const rc = ctx.cookies[CK_R] ? await unseal(ctx.env, CK_R, ctx.cookies[CK_R]) : null;
  const scopes = String((rc && rc.s) || TW_OLD_SCOPES).split(' ');
  return json({
    connected: true, stats: scopes.includes('read-statistics'),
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

async function twExit(ctx, request) {
  const b = await readJson(request);
  if (!Number.isInteger(b.id) || b.id <= 0 || !Number.isInteger(b.destination) || b.destination <= 0) throw twErr(400, 'Ungültige Angaben');
  if (typeof b.arrival !== 'string' || b.arrival.length > 40 || isNaN(Date.parse(b.arrival))) throw twErr(400, 'Ankunftszeit fehlt');
  const r = await twApi(ctx, 'PUT', '/api/v1/status/' + b.id, { destinationId: b.destination, destinationArrivalPlanned: b.arrival });
  if (!r.ok) throw await upstreamError(r, 'Ausstieg konnte nicht geändert werden');
  const j = await r.json().catch(() => null), s = j && (j.data || j);
  return json({ ok: true, status: s && s.checkin ? redStatus(s) : null });
}

async function twDelete(ctx, request) {
  const b = await readJson(request);
  if (!Number.isInteger(b.id) || b.id <= 0) throw twErr(400, 'Ungültige Angaben');
  const r = await twApi(ctx, 'DELETE', '/api/v1/status/' + b.id);
  if (!r.ok && r.status !== 204) throw await upstreamError(r, 'Check-in konnte nicht gelöscht werden');
  return json({ ok: true });
}

async function readJson(request) {
  const raw = await request.text();
  if (raw.length > 4000) throw twErr(413, 'Anfrage zu groß');
  try { const b = JSON.parse(raw); if (b && typeof b === 'object') return b; } catch (e) { /* unten */ }
  throw twErr(400, 'Ungültige Anfrage');
}

/* ---------- Freunde: aktive Check-ins der Leute, denen du folgst ---------- */
async function twFriends(ctx) {
  const r = await twApi(ctx, 'GET', '/api/v1/dashboard');
  if (!r.ok) throw await upstreamError(r, 'Freunde nicht abrufbar');
  const j = await r.json(), list = Array.isArray(j.data) ? j.data : [];
  const now = Date.now(), ms = v => { const t = v ? Date.parse(v) : NaN; return isNaN(t) ? null : t; };
  const out = [];
  for (const s of list) {
    const c = s && s.checkin;
    if (!c || !c.hafasId || !s.user) continue;
    const dep = ms(c.origin && (c.origin.departureReal || c.origin.departurePlanned));
    const arr = ms(c.destination && (c.destination.arrivalReal || c.destination.arrivalPlanned));
    if (dep == null || arr == null || dep > now + 5 * 60e3 || arr < now - 5 * 60e3) continue;
    const pic = typeof s.user.profilePicture === 'string' && s.user.profilePicture.startsWith(TW + '/') ? s.user.profilePicture.slice(0, 300) : '';
    out.push({ user: { username: str(s.user.username, 60), name: str(s.user.displayName, 80), pic }, status: redStatus(s), body: str(s.body, 280) });
  }
  return json({ friends: out.slice(0, 30) });
}

/* ---------- Statistik für ein Jahr (für Übersicht und Jahresrückblick) ---------- */
async function twStats(ctx, q) {
  const y = parseInt(q.get('year'), 10), thisYear = new Date().getUTCFullYear();
  if (!(y >= 2015 && y <= thisYear)) throw twErr(400, 'Ungültiges Jahr');
  const range = yy => new URLSearchParams({ from: yy + '-01-01', until: yy + '-12-31' }).toString();
  const get = async path => {
    const r = await twApi(ctx, 'GET', path);
    if (!r.ok) throw await upstreamError(r, 'Statistik nicht abrufbar');
    const j = await r.json();
    return j.data !== undefined ? j.data : j;
  };
  // Erst eine Abfrage: erneuert bei Bedarf das Token, bevor die übrigen gleichzeitig laufen
  const ov = await get('/api/v1/statistics/overview?' + range(y));
  const [pers, fav, rec, hist, prev] = await Promise.allSettled([
    get('/api/v1/statistics?' + range(y)), get('/api/v1/statistics/favorites?' + range(y)), get('/api/v1/statistics/records?' + range(y)),
    get('/api/v1/statistics/history'), get('/api/v1/statistics/overview?' + range(y - 1))
  ]);
  const ok = p => (p.status === 'fulfilled' ? p.value : null);
  const sum = (ov && ov.summary) || {};
  const sumOf = x => ({
    trips: num(x.total_checkins) || 0, days: num(x.active_days) || 0, km: num(x.total_distance_km) || 0, minutes: num(x.totalDurationMinutes) || 0,
    delay: num(x.totalArrivalDelayMinutes) || 0, punctual: num(x.totalPunctualArrivals) || 0, measured: num(x.totalArrivalsWithActualTime) || 0,
    operators: num(x.totalOperators) || 0, lines: num(x.totalLines) || 0, stations: num(x.totalStations) || 0
  });
  const st = s => (s && s.checkin ? redStatus(s) : null);
  const months = Array.from({ length: 12 }, (_, i) => ({ m: i + 1, km: 0, trips: 0, minutes: 0 }));
  const h = ok(hist);
  for (const row of (h && h.monthly) || []) {
    const [yy, mm] = String(row.period).split('-').map(Number);
    if (yy === y && mm >= 1 && mm <= 12) { months[mm - 1].km = num(row.distance_km) || 0; months[mm - 1].trips = num(row.checkin_count) || 0; }
  }
  const p = ok(pers);
  for (const d of (p && p.time) || []) {
    const [yy, mm] = String(d.date).split('-').map(Number);
    if (yy === y && mm >= 1 && mm <= 12) months[mm - 1].minutes += num(d.duration) || 0;
  }
  const f = ok(fav) || {}, r = ok(rec) || {}, pv = ok(prev);
  const years = ((h && h.yearly) || []).map(x => ({ year: parseInt(x.period, 10), km: num(x.distance_km) || 0, trips: num(x.checkin_count) || 0 })).filter(x => x.year >= 2015).sort((a, b) => a.year - b.year);
  return json({
    year: y, sum: sumOf(sum), prev: pv && pv.summary ? sumOf(pv.summary) : null, months, years,
    cats: ((p && p.categories) || []).slice(0, 10).map(c => ({ name: str(c.name, 30), count: num(c.count) || 0, minutes: num(c.duration) || 0 })),
    operators: ((f.operators || (p && p.operators)) || []).slice(0, 5).map(o => ({ name: str(o.name, 80) || 'unbekannt', count: num(o.count) || 0, km: num(o.distanceKm) })),
    stations: (f.stations || []).slice(0, 5).map(s => ({ name: str(s.name, 120), count: num(s.count) || 0 })),
    lines: (f.lines || []).slice(0, 5).map(l => ({ name: str(l.linename, 40), count: num(l.count) || 0, km: num(l.distance_km), minutes: num(l.durationMinutes) })),
    routes: (f.routes || []).slice(0, 3).map(rt => ({ from: str(rt.origin, 120), to: str(rt.destination, 120), count: num(rt.count) || 0 })),
    longest: st(sum.longest_checkin_by_distance), longestTime: st(sum.longest_checkin_by_duration),
    fastest: st(r.fastest), mostDelayed: st(r.mostDelayed)
  });
}

/* ---------- Gefahrene Strecken als Linien ---------- */
async function twRouteMap(ctx, q) {
  const y = q.get('year');
  const qs = new URLSearchParams({ includeApproximated: '1' });
  if (y && y !== 'alle') {
    const yy = parseInt(y, 10);
    if (!(yy >= 2015 && yy <= new Date().getUTCFullYear())) throw twErr(400, 'Ungültiges Jahr');
    qs.set('from', yy + '-01-01'); qs.set('until', yy + '-12-31');
  }
  const r = await twApi(ctx, 'GET', '/api/v1/route-map?' + qs.toString());
  if (!r.ok) throw await upstreamError(r, 'Strecken nicht abrufbar');
  const j = await r.json(), list = Array.isArray(j.data) ? j.data : [];
  const CAT = ['nationalExpress', 'national', 'regionalExp', 'regional', 'suburban', 'subway', 'tram', 'bus', 'ferry'];
  const segs = [];
  for (const e of list) {
    if (!e || typeof e.polyline !== 'string' || e.polyline.length > 200000) continue;
    const cats = Array.isArray(e.categories) ? e.categories : [];
    const ci = cats.map(c => CAT.indexOf(c)).filter(i => i >= 0).sort((a, b) => a - b)[0];
    segs.push([e.polyline, Number.isInteger(e.polylinePrecision) ? e.polylinePrecision : 5, ci == null ? 3 : ci, e.approximated ? 1 : 0]);
    if (segs.length >= 6000) break;
  }
  const meta = j.meta || {};
  return json({ segs, km: Math.round((num(meta.distance) || 0) / 1000), count: num(meta.count) || segs.length, cats: CAT });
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

/* ======================================================================
 * Ausstiegs-Erinnerung per Web-Push (auch bei geschlossener App)
 *
 * /api/push/key     → öffentlicher VAPID-Schlüssel (wird beim ersten Aufruf erzeugt und gespeichert)
 * /api/push/remind  → POST { sub, tripId, stopId, stopName, train, lead, arrPlan, url }
 * /api/push/cancel  → POST { endpoint }
 * /api/push/msg     → POST { endpoint }  (der Service Worker holt damit den Text der Benachrichtigung)
 *
 * Gespeichert wird in einem Durable Object („Wecker“). Es weckt sich selbst kurz vor der Ankunft,
 * fragt die Echtzeit bei Transitous ab und schickt dann eine Push-Nachricht ohne Inhalt.
 * Den Text holt der Service Worker anschließend hier ab. Dadurch ist keine Verschlüsselung
 * der Nachricht nötig, und es fließen keine Reisedaten über den Push-Dienst.
 * ====================================================================== */

const PUSH_HOSTS = /(^|\.)(fcm\.googleapis\.com|push\.services\.mozilla\.com|push\.apple\.com|notify\.windows\.com)$/;
const TRANSITOUS = 'https://api.transitous.org/api';
const MAX_REM = 60;

async function handlePush(request, env, url) {
  const site = request.headers.get('Sec-Fetch-Site'), origin = request.headers.get('Origin');
  if ((site && site !== 'same-origin' && site !== 'none') || (origin && safeHost(origin) !== url.host)) return json({ error: 'Nicht erlaubt' }, 403);
  if (!env.WECKER) return json({ error: 'Push ist im Worker nicht eingerichtet', code: 'setup' }, 501);
  const p = url.pathname.slice('/api/push/'.length), m = request.method;
  let body = null;
  if (m === 'POST') {
    if (request.headers.get('X-Gleisblick') !== '1') return json({ error: 'Nicht erlaubt' }, 403);
    try { body = await readJson(request); } catch (e) { return json({ error: e.message }, e.status || 400); }
  } else if (p !== 'key') return json({ error: 'Nicht gefunden' }, 404);
  if (!['key', 'remind', 'cancel', 'msg'].includes(p)) return json({ error: 'Nicht gefunden' }, 404);
  const stub = env.WECKER.get(env.WECKER.idFromName('gleisblick'));
  const r = await stub.fetch('https://wecker/' + p, { method: 'POST', body: JSON.stringify({ body, origin: url.origin }) });
  return new Response(r.body, { status: r.status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } });
}

export class Wecker {
  constructor(state, env) { this.state = state; this.env = env; this.storage = state.storage; }

  async fetch(request) {
    const op = new URL(request.url).pathname.slice(1);
    const { body, origin } = await request.json();
    try {
      if (op === 'key') return json({ key: (await this.vapid()).pub });
      if (op === 'remind') return json(await this.remind(body, origin));
      if (op === 'cancel') return json(await this.cancel(body));
      if (op === 'msg') return json(await this.messages(body));
      return json({ error: 'Nicht gefunden' }, 404);
    } catch (e) { return json({ error: e.message || 'Fehler' }, e.status || 500); }
  }

  async vapid() {
    let v = await this.storage.get('vapid');
    if (v) return v;
    const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    const pub = b64u(new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey)));
    const jwk = await crypto.subtle.exportKey('jwk', kp.privateKey);
    v = { pub, jwk };
    await this.storage.put('vapid', v);
    return v;
  }

  async remind(b, origin) {
    const sub = b && b.sub;
    if (!sub || typeof sub.endpoint !== 'string' || sub.endpoint.length > 1000) throw twErr(400, 'Push-Abo fehlt');
    let host = '';
    try { const u = new URL(sub.endpoint); host = u.protocol === 'https:' ? u.hostname : ''; } catch (e) { /* unten */ }
    if (!PUSH_HOSTS.test(host)) throw twErr(400, 'Unbekannter Push-Dienst');
    const s = (v, n) => typeof v === 'string' ? v.slice(0, n) : '';
    const lead = Number.isInteger(b.lead) && b.lead >= 1 && b.lead <= 15 ? b.lead : 3;
    const arrPlan = Number.isFinite(b.arrPlan) ? b.arrPlan : NaN;
    if (!s(b.tripId, 300) || !s(b.stopName, 120) || !Number.isFinite(arrPlan)) throw twErr(400, 'Angaben fehlen');
    const now = Date.now();
    if (arrPlan < now - 30 * 60e3 || arrPlan > now + 36 * 3600e3) throw twErr(400, 'Ankunft liegt nicht in den nächsten 36 Stunden');
    const r = {
      id: rnd(9), endpoint: sub.endpoint, tripId: s(b.tripId, 300), stopId: s(b.stopId, 200), stopName: s(b.stopName, 120),
      train: s(b.train, 60), lead, arrPlan, arr: Number.isFinite(b.arr) ? b.arr : arrPlan, track: '',
      url: typeof b.url === 'string' && /^\/[^\s]{0,300}$/.test(b.url) && !b.url.startsWith('//') ? b.url : '/',
      origin, created: now, next: now
    };
    const list = ((await this.storage.get('rem')) || []).filter(x => x.endpoint !== r.endpoint);
    list.push(r);
    while (list.length > MAX_REM) list.shift();
    await this.storage.put('rem', list);
    await this.plan(list);
    return { ok: true, id: r.id };
  }

  async cancel(b) {
    const ep = b && typeof b.endpoint === 'string' ? b.endpoint : '';
    const list = ((await this.storage.get('rem')) || []).filter(x => x.endpoint !== ep);
    await this.storage.put('rem', list);
    await this.plan(list);
    return { ok: true };
  }

  async messages(b) {
    const ep = b && typeof b.endpoint === 'string' ? b.endpoint : '';
    const all = (await this.storage.get('msg')) || [], now = Date.now();
    const mine = all.filter(x => x.endpoint === ep && now - x.at < 60 * 60e3);
    await this.storage.put('msg', all.filter(x => x.endpoint !== ep && now - x.at < 60 * 60e3));
    return { messages: mine.map(x => ({ title: x.title, body: x.body, tag: x.tag, url: x.url })) };
  }

  async plan(list) {
    if (!list.length) { await this.storage.deleteAlarm(); return; }
    const next = Math.max(Date.now() + 1000, Math.min(...list.map(x => x.next)));
    await this.storage.setAlarm(next);
  }

  async alarm() {
    const now = Date.now(), list = (await this.storage.get('rem')) || [];
    const done = new Map(), trips = new Map();   // id → geänderte Erinnerung oder null (erledigt)
    for (const r0 of list) {
      if (r0.next > now + 1000) continue;
      const r = Object.assign({}, r0);
      // Echtzeit-Ankunft holen (je Fahrt einmal pro Durchlauf)
      if (!trips.has(r.tripId)) trips.set(r.tripId, await fetchTrip(r.tripId));
      const st = findStop(trips.get(r.tripId), r);
      if (st) { r.arr = st.arr ?? r.arr; r.track = st.track || r.track; }
      if (r.arr < now - 20 * 60e3) { done.set(r.id, null); continue; }   // längst angekommen
      const due = r.arr - r.lead * 60e3;
      if (now < due - 15e3) {
        const wait = due - now;
        r.next = now + (wait > 60 * 60e3 ? 30 * 60e3 : wait > 20 * 60e3 ? 10 * 60e3 : wait > 6 * 60e3 ? Math.min(3 * 60e3, wait - 5 * 60e3) : wait);
        done.set(r.id, r);
        continue;
      }
      if (!r.msgAt) {
        // Text zuerst speichern: der Service Worker holt ihn ab, sobald die Push-Nachricht ankommt
        const late = Math.round((r.arr - r.arrPlan) / 60e3), left = Math.max(0, Math.round((r.arr - now) / 60e3));
        const msgs = ((await this.storage.get('msg')) || []).filter(x => now - x.at < 60 * 60e3).slice(-200);
        msgs.push({
          endpoint: r.endpoint, at: now, tag: 'wecker-' + r.id, url: r.url,
          title: left > 0 ? 'In ' + left + ' Min: ' + r.stopName : 'Jetzt: ' + r.stopName,
          body: (r.train ? r.train + ' · ' : '') + 'an ' + hhmm(new Date(r.arr).toISOString()) + (late >= 1 ? ' (+' + late + ')' : '') +
            (r.track ? ' · Gleis ' + r.track : '') + ' · Zeit zum Aussteigen'
        });
        await this.storage.put('msg', msgs);
        r.msgAt = now;
      }
      const res = await sendPush(r.endpoint, await this.vapid()).catch(() => null);
      if (res && (res.ok || res.status === 404 || res.status === 410)) { done.set(r.id, null); continue; }
      r.tries = (r.tries || 0) + 1;
      if (r.tries >= 4) { done.set(r.id, null); continue; }
      r.next = now + 60e3;   // Push-Dienst nicht erreichbar: in einer Minute noch einmal
      done.set(r.id, r);
    }
    // Mit dem aktuellen Stand zusammenführen (während der Abfragen können neue Erinnerungen dazugekommen sein)
    const cur = (await this.storage.get('rem')) || [];
    const merged = cur.map(x => done.has(x.id) ? done.get(x.id) : x).filter(Boolean);
    await this.storage.put('rem', merged);
    await this.plan(merged);
  }
}

async function fetchTrip(tripId) {
  try {
    const r = await fetch(TRANSITOUS + '/v6/trip?tripId=' + encodeURIComponent(tripId), { headers: { 'User-Agent': UA, Accept: 'application/json' } });
    return r.ok ? await r.json() : null;
  } catch (e) { return null; }
}
function findStop(trip, r) {
  if (!trip || !Array.isArray(trip.legs)) return null;
  const ts = s => (s ? Date.parse(s) : NaN);
  let best = null;
  for (const l of trip.legs) {
    for (const p of [l.from, ...(l.intermediateStops || []), l.to]) {
      if (!p) continue;
      const ids = [p.stopId, p.parentId].filter(Boolean);
      const sarr = ts(p.scheduledArrival);
      const hit = (r.stopId && ids.includes(r.stopId)) || (p.name === r.stopName && (isNaN(sarr) || Math.abs(sarr - r.arrPlan) < 5 * 60e3));
      if (hit) {
        const arr = ts(p.arrival), sa = ts(p.scheduledArrival);
        best = { arr: !isNaN(arr) ? arr : !isNaN(sa) ? sa : null, track: p.track || p.scheduledTrack || '' };
        if (!isNaN(sarr) && Math.abs(sarr - r.arrPlan) < 60e3) return best;
      }
    }
  }
  return best;
}

async function sendPush(endpoint, vapid) {
  const aud = new URL(endpoint).origin;
  const enc8 = o => b64u(enc(JSON.stringify(o)));
  const unsigned = enc8({ typ: 'JWT', alg: 'ES256' }) + '.' + enc8({ aud, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: 'https://github.com/PixlCheesecake/Train-Radar' });
  const key = await crypto.subtle.importKey('jwk', vapid.jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, enc(unsigned)));
  return fetch(endpoint, {
    method: 'POST',
    headers: { TTL: '900', Urgency: 'high', Topic: 'wecker', Authorization: 'vapid t=' + unsigned + '.' + b64u(sig) + ', k=' + vapid.pub, 'Content-Length': '0' }
  });
}

/* ======================================================================
 * Signale und Gleise aus OpenStreetMap (für das Antippen der Gleiskarte)
 *
 * /api/osm/rail?lat=&lon=&r=   → { elements: [...], src }   (Aufbau wie bei der Overpass API)
 *
 * Der Worker fragt zuerst die Overpass API, bei Fehlern die OpenStreetMap-API (kleiner Ausschnitt).
 * Ergebnisse bleiben einen Tag im Cloudflare-Zwischenspeicher, damit die Server geschont werden.
 * ====================================================================== */
const OVERPASS_SRV = ['https://overpass-api.de/api/interpreter', 'https://overpass.private.coffee/api/interpreter'];
const OSM_API = 'https://api.openstreetmap.org/api/0.6/map.json';
const RAIL_WAY = /^(rail|light_rail|narrow_gauge|tram|subway|funicular|monorail)$/;

async function handleOsm(request, env, url, ctx) {
  const site = request.headers.get('Sec-Fetch-Site'), origin = request.headers.get('Origin');
  if ((site && site !== 'same-origin' && site !== 'none') || (origin && safeHost(origin) !== url.host)) return json({ error: 'Nicht erlaubt' }, 403);
  if (request.method !== 'GET' || url.pathname !== '/api/osm/rail') return json({ error: 'Nicht gefunden' }, 404);
  const q = url.searchParams, lat = +q.get('lat'), lon = +q.get('lon'), r = Math.round(+q.get('r'));
  if (!(lat >= 34 && lat <= 72 && lon >= -25 && lon <= 45 && r >= 10 && r <= 80)) return json({ error: 'Ungültige Position' }, 400);
  const cache = typeof caches !== 'undefined' ? caches.default : null;
  const key = new Request('https://gleisblick.cache/osm-rail/' + lat.toFixed(5) + '/' + lon.toFixed(5) + '/' + r);
  if (cache) {
    const hit = await cache.match(key);
    if (hit) return new Response(hit.body, { status: 200, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Quelle': 'cache' } });
  }
  const tried = [];
  const query = '[out:json][timeout:12];(node(around:' + r + ',' + lat.toFixed(6) + ',' + lon.toFixed(6) + ')["railway"="signal"];' +
    'way(around:' + r + ',' + lat.toFixed(6) + ',' + lon.toFixed(6) + ')["railway"~"^(rail|light_rail|narrow_gauge|tram|subway|funicular|monorail)$"];);out body geom 40;';
  const overpass = async (srv, ms) => {
    try {
      const res = await fetchT(srv, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json', 'User-Agent': UA }, body: 'data=' + encodeURIComponent(query) }, ms);
      if (!res.ok) throw new Error(String(res.status));
      const j = await res.json().catch(() => null);
      if (!j || !Array.isArray(j.elements)) throw new Error('ungültig');
      return { elements: j.elements.slice(0, 200), src: hostOf(srv) };
    } catch (e) { tried.push(hostOf(srv) + ' ' + (e && e.name === 'TimeoutError' ? 'Zeitüberschreitung' : e && /^\d+$|ungültig/.test(e.message) ? e.message : 'nicht erreichbar')); throw e; }
  };
  // Erst der Hauptserver; klappt das nicht, laufen zweiter Server und OpenStreetMap-API gleichzeitig, der schnellere gewinnt
  let out = await overpass(OVERPASS_SRV[0], 6000).catch(() => null);
  if (!out) {
    out = await Promise.any([
      overpass(OVERPASS_SRV[1], 8000),
      osmApiRail(lat, lon, r).catch(e => { tried.push('api.openstreetmap.org ' + (e && e.name === 'TimeoutError' ? 'Zeitüberschreitung' : e.message || 'Fehler')); throw e; })
    ]).catch(() => null);
  }
  if (!out) return json({ error: 'OpenStreetMap-Server nicht erreichbar', tried }, 502);
  const body = JSON.stringify(out);
  if (cache && ctx && ctx.waitUntil) ctx.waitUntil(cache.put(key, new Response(body, { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=86400' } })));
  return new Response(body, { status: 200, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Quelle': out.src } });
}

// Ersatz: kleiner Kartenausschnitt der OpenStreetMap-API, daraus Signale und Gleise wie bei Overpass zusammensetzen
async function osmApiRail(lat, lon, r) {
  const R = Math.max(r, 150), dLat = R / 110540, dLon = R / (111320 * Math.cos(lat * Math.PI / 180));
  const bbox = [lon - dLon, lat - dLat, lon + dLon, lat + dLat].map(v => v.toFixed(6)).join(',');
  const res = await fetchT(OSM_API + '?bbox=' + bbox, { headers: { Accept: 'application/json', 'User-Agent': UA } }, 9000);
  if (!res.ok) throw new Error(String(res.status));
  const j = await res.json(), nodes = new Map(), els = Array.isArray(j.elements) ? j.elements : [];
  for (const e of els) if (e.type === 'node') nodes.set(e.id, e);
  const m = (a, b) => Math.hypot((b.lon - a.lon) * 111320 * Math.cos(a.lat * Math.PI / 180), (b.lat - a.lat) * 110540);
  const P = { lat, lon }, out = [];
  for (const e of els) {
    if (e.type === 'node' && e.tags && e.tags.railway === 'signal' && m(P, e) <= r * 1.5) out.push({ type: 'node', id: e.id, lat: e.lat, lon: e.lon, tags: e.tags });
  }
  for (const e of els) {
    if (e.type !== 'way' || !e.tags || !RAIL_WAY.test(e.tags.railway || '')) continue;
    const geometry = (e.nodes || []).map(id => nodes.get(id)).filter(Boolean).map(n => ({ lat: n.lat, lon: n.lon }));
    if (geometry.length) out.push({ type: 'way', id: e.id, tags: e.tags, geometry });
  }
  return { elements: out.slice(0, 200), src: 'api.openstreetmap.org' };
}
function fetchT(u, o, ms) {
  const ac = new AbortController(), t = setTimeout(() => ac.abort(new DOMException('Zeitüberschreitung', 'TimeoutError')), ms);
  return fetch(u, Object.assign({}, o, { signal: ac.signal })).finally(() => clearTimeout(t));
}
const hostOf = u => { try { return new URL(u).hostname; } catch (e) { return u; } };
