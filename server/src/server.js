import http from 'node:http';
import { createHash, timingSafeEqual } from 'node:crypto';
import { LinkLibrary, LibraryError } from './library.js';
import { ReleaseUpdates, UpdateError } from './updates.js';

export function httpsURL(value, name = 'URL') {
  if (typeof value !== 'string' || value.length > 4096 || /[\r\n]/.test(value)) throw new Error(`Invalid ${name}`);
  let url;
  try { url = new URL(value); } catch { throw new Error(`Invalid ${name}`); }
  if (url.protocol !== 'https:' || !url.hostname || url.username || url.password) throw new Error(`${name} must be an HTTPS URL without credentials`);
  return url.href;
}

export function configuration(env = process.env) {
  const publicURL = httpsURL(env.PUBLIC_URL, 'PUBLIC_URL');
  const fallbackURL = httpsURL(env.CHURCH_CENTER_URL, 'CHURCH_CENTER_URL');
  if (new URL(publicURL).origin === new URL(fallbackURL).origin) throw new Error('Fallback must not point back to the redirect server');
  const token = env.PUBLISH_TOKEN ?? '';
  if (!/^[A-Za-z0-9_-]{32,256}$/.test(token) || token.startsWith('replace')) throw new Error('PUBLISH_TOKEN must be a random token of at least 32 characters');
  const editorToken = env.EDITOR_TOKEN || '';
  if (editorToken && (!/^[A-Za-z0-9_-]{32,256}$/.test(editorToken) || editorToken === token)) throw new Error('EDITOR_TOKEN must be a different random token of at least 32 characters');
  const ttlSeconds = Number(env.HEARTBEAT_TTL_SECONDS ?? 20);
  const port = Number(env.PORT ?? 3000);
  if (!Number.isInteger(ttlSeconds) || ttlSeconds < 10 || ttlSeconds > 120) throw new Error('HEARTBEAT_TTL_SECONDS must be 10–120');
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid PORT');
  return { publicURL, fallbackURL, token, editorToken, ttlSeconds, port, host: env.HOST ?? '127.0.0.1', updateToken: env.UPDATE_GITHUB_TOKEN || '' };
}

const digest = value => createHash('sha256').update(value).digest();
class HTTPError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

async function jsonBody(req, limit = 16384) {
  if (req.headers['content-type']?.split(';')[0].trim() !== 'application/json') throw new HTTPError(415, 'Use application/json');
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new HTTPError(413, 'Request too large');
    chunks.push(chunk);
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
    return value;
  } catch { throw new HTTPError(400, 'Invalid JSON object'); }
}

const escapeHTML = value => String(value).replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
const ago = ms => { const s = Math.max(0, Math.round(ms / 1000)); return s < 90 ? `${s}s` : s < 5400 ? `${Math.round(s / 60)}m` : s < 129600 ? `${Math.round(s / 3600)}h` : `${Math.round(s / 86400)}d`; };

// Public, read-only status page. It shows only what a tap or the sanctuary screen already reveals: never tokens or the link catalog.
function statusPage({ live, catalog, startedAt, taps, lastTap, now }) {
  const current = live.presentationStatus;
  const item = current && catalog.presentations.find(p => p.id === current.presentationId)?.serviceItems.find(i => i.id === current.status.itemId);
  const quick = current && current.status.quickScreenKind !== 'None' ? `Quick screen: ${current.status.quickScreenKind}` : null;
  const rows = [
    ['Server', '<b class="ok">Up</b>', `running for ${ago(now - startedAt)}`],
    ['Presentation Mac', live.connected ? '<b class="ok">Connected</b>' : '<b class="off">Not connected</b>',
      live.connected ? `heartbeat expires in ${ago(Date.parse(live.expiresAt) - now)}` : `no heartbeat in the last ${live.ttlSeconds}s`],
    ['On screen', escapeHTML(quick ?? item?.title ?? (current ? 'Unknown item' : '—')), current ? `slide ${current.status.slideIndex + 1}` : ''],
    ['A tap opens', live.mode === 'announcement' ? '<b class="ok">Announcement link</b>' : '<b>Church Center</b>', escapeHTML(live.destination)],
    ['Taps since restart', String(taps), lastTap ? `last one ${ago(now - lastTap)} ago` : 'none yet'],
    ['Library', `${catalog.rules.length} link${catalog.rules.length === 1 ? '' : 's'}`, `${catalog.presentations.length} presentations · revision ${catalog.revision}`],
  ];
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="refresh" content="5"><meta name="robots" content="noindex"><title>Proclaim Tap status</title>
<style>body{margin:0;background:#111215;color:#eceef2;font:15px/1.45 -apple-system,system-ui,sans-serif}
main{max-width:640px;margin:0 auto;padding:32px 16px}h1{font-size:18px;margin:0 0 4px}p{margin:0;color:#a7acb7;font-size:13px}
dl{margin:24px 0 0;background:#18191d;border:1px solid #ffffff12;border-radius:12px}
div{padding:14px 18px;border-top:1px solid #ffffff12}div:first-child{border:0}
dt{font-size:11px;font-weight:600;letter-spacing:.07em;text-transform:uppercase;color:#7e8491}
dd{margin:2px 0 0;font-weight:600}dd span{display:block;font-weight:400;font-size:13px;color:#a7acb7;overflow-wrap:anywhere}
b.ok{color:#6fe3a5}b.off{color:#f2b84b}</style>
<main><h1>Proclaim Tap</h1><p>Updated ${escapeHTML(new Date(now).toISOString().replace('T', ' ').slice(0, 19))} UTC · refreshes every 5 seconds</p>
<dl>${rows.map(([name, value, note]) => `<div><dt>${name}</dt><dd>${value}<span>${note}</span></dd></div>`).join('')}</dl></main></html>`;
}

// One process owns the short-lived live state. A restart intentionally restores fallback.
export function createTapServer(config, { now = Date.now, library = new LinkLibrary(), updates = new ReleaseUpdates({ token: config.updateToken }) } = {}) {
  const expectedAuth = digest(`Bearer ${config.token}`);
  const editorAuth = config.editorToken ? digest(`Bearer ${config.editorToken}`) : null;
  let state = null;
  const startedAt = now();
  let taps = 0, lastTap = null;
  const fresh = () => state !== null && state.expiresAt > now();
  function snapshot() {
    const isFresh = fresh();
    const current = isFresh ? state.presentationStatus : null;
    const resolved = isFresh && state.protocolVersion === 2
      ? (state.onAir && !state.forceFallback && current?.status.quickScreenKind === 'None' ? library.resolve(current) : null)
      : (isFresh ? state.activeURL : null);
    return {
      destination: resolved || config.fallbackURL,
      fallbackURL: config.fallbackURL,
      mode: resolved ? 'announcement' : 'fallback',
      presentationStatus: current || null,
      connected: isFresh,
      expiresAt: isFresh ? new Date(state.expiresAt).toISOString() : null,
      ttlSeconds: config.ttlSeconds,
    };
  }
  const server = http.createServer({ maxHeaderSize: 8192 }, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
    res.setHeader('CDN-Cache-Control', 'no-store');
    res.setHeader('Surrogate-Control', 'no-store');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    const send = (code, value) => {
      res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(value));
    };
    try {
      const path = new URL(req.url, 'http://local.invalid').pathname;
      if (path === '/' && ['GET', 'HEAD'].includes(req.method)) {
        if (req.method === 'GET') { taps += 1; lastTap = now(); }
        res.writeHead(302, { Location: snapshot().destination });
        res.end();
        return;
      }
      if (path === '/healthz' && ['GET', 'HEAD'].includes(req.method)) {
        send(200, { ok: true });
        return;
      }
      if (path === '/status' && ['GET', 'HEAD'].includes(req.method)) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'" });
        res.end(statusPage({ live: snapshot(), catalog: library.snapshot(), startedAt, taps, lastTap, now: now() }));
        return;
      }
      if (!['/api/state', '/api/library', '/api/updates', '/api/updates/download'].includes(path)) { send(404, { error: 'Not found' }); return; }
      const suppliedAuth = digest(req.headers.authorization ?? '');
      const isPublisher = timingSafeEqual(suppliedAuth, expectedAuth);
      const isEditor = editorAuth && timingSafeEqual(suppliedAuth, editorAuth);
      if (!isPublisher && !isEditor) {
        send(401, { error: 'Unauthorized' }); return;
      }
      if (path.startsWith('/api/updates')) {
        if (req.method !== 'GET') { res.setHeader('Allow', 'GET'); send(405, { error: 'Method not allowed' }); return; }
        res.setTimeout(25000);
        const params = new URL(req.url, 'http://local.invalid').searchParams;
        send(200, path === '/api/updates' ? await updates.check(params.get('current')) : await updates.download(params.get('version')));
        return;
      }
      if (path === '/api/library') {
        if (req.method === 'GET') { send(200, { ...library.snapshot(), live: snapshot() }); return; }
        if (req.method !== 'POST') { res.setHeader('Allow', 'GET, POST'); send(405, { error: 'Method not allowed' }); return; }
        const body = await jsonBody(req, 256 * 1024);
        if (body.operation === 'savePresentation' && !isPublisher) throw new HTTPError(403, 'Only the presentation Mac can upload presentations');
        const updated = library.update(body, value => {
          const url = httpsURL(value);
          if (new URL(url).origin === new URL(config.publicURL).origin) throw new Error('Redirect loop');
          return url;
        });
        send(200, { ...updated, live: snapshot() }); return;
      }
      if (req.method === 'GET') { send(200, snapshot()); return; }
      if (!isPublisher) throw new HTTPError(403, 'This device can edit links but cannot publish live slides');
      if (req.method !== 'PUT') {
        res.setHeader('Allow', 'GET, PUT');
        send(405, { error: 'Method not allowed' }); return;
      }
      const body = await jsonBody(req);
      if (typeof body.publisherId !== 'string' || !/^[a-zA-Z0-9-]{16,64}$/.test(body.publisherId)) throw new HTTPError(400, 'Invalid publisherId');
      if (!Number.isSafeInteger(body.sequence) || body.sequence < 1) throw new HTTPError(400, 'Invalid sequence');
      const sentAt = typeof body.sentAt === 'string' ? Date.parse(body.sentAt) : NaN;
      if (!Number.isFinite(sentAt) || sentAt < now() - 10000 || sentAt > now() + 5000) throw new HTTPError(400, 'Update timestamp expired; check the booth clock');
      let presentationStatus = null;
      if (body.protocolVersion === 2) {
        if (typeof body.onAir !== 'boolean' || typeof body.forceFallback !== 'boolean') throw new HTTPError(400, 'Invalid live state');
        if (body.onAir) {
          const p = body.presentationStatus;
          if (!p || typeof p.presentationId !== 'string' || p.presentationId.length > 200
            || !Number.isSafeInteger(p.presentationLocalRevision) || !p.status
            || typeof p.status.itemId !== 'string' || p.status.itemId.length > 200
            || !Number.isSafeInteger(p.status.slideIndex) || p.status.slideIndex < 0
            || !Number.isSafeInteger(p.status.revision) || typeof p.status.quickScreenKind !== 'string'
            || p.status.quickScreenKind.length > 100) throw new HTTPError(400, 'Invalid slide status');
          presentationStatus = { presentationId: p.presentationId, presentationLocalRevision: p.presentationLocalRevision,
            status: { revision: p.status.revision, itemId: p.status.itemId, slideIndex: p.status.slideIndex, quickScreenKind: p.status.quickScreenKind } };
        }
      } else if (body.protocolVersion !== undefined) throw new HTTPError(400, 'Unsupported protocol version');
      let activeURL = null;
      if (body.protocolVersion !== 2 && body.activeURL !== null) {
        try { activeURL = httpsURL(body.activeURL, 'activeURL'); } catch (e) { throw new HTTPError(400, e.message); }
        if (new URL(activeURL).origin === new URL(config.publicURL).origin) throw new HTTPError(400, 'Destination must not point back to this server');
      }
      if (fresh() && state.publisherId !== body.publisherId) throw new HTTPError(409, 'Another companion is publishing; stop it and wait for the heartbeat timeout');
      if (state?.publisherId === body.publisherId && body.sequence <= state.sequence) throw new HTTPError(409, 'Out-of-order update rejected');
      state = { publisherId: body.publisherId, sequence: body.sequence, activeURL, presentationStatus,
        protocolVersion: body.protocolVersion, onAir: body.onAir, forceFallback: body.forceFallback, expiresAt: now() + config.ttlSeconds * 1000 };
      send(200, snapshot());
    } catch (error) {
      if (!res.headersSent && !res.destroyed) send(error instanceof HTTPError || error instanceof LibraryError || error instanceof UpdateError ? error.code : 500,
        { error: error instanceof HTTPError || error instanceof LibraryError || error instanceof UpdateError ? error.message : 'Internal server error' });
    }
  });
  server.once('close', () => library.close());
  server.requestTimeout = 5000;
  server.headersTimeout = 5000;
  server.timeout = 5000;
  server.keepAliveTimeout = 5000;
  return server;
}
