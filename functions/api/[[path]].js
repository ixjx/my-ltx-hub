/**
 * Jasna-LTX API — Cloudflare Pages Functions
 *
 * Wire protocol matches ltxlib.dpdns.org's modern frontend:
 *   POST /api/crypto/session                -> {v,sid,publicKey,salt,expiresAt}
 *   every other /api/* request carries X-LTX-Session / X-LTX-Request and
 *   receives an AES-GCM encrypted envelope
 *   (content-type: application/vnd.ltx.encrypted+json).
 *
 * Data comes from the static catalogue (`data/catalog.json`); comments,
 * submissions and feedback use the LTX_KV binding when available.
 */

import { loadCatalog, queryCatalog, batchItems, catalogSummary } from '../_lib/catalog.js';

const PROTOCOL = 'ltx-api-response-v1';
const SESSION_TTL_MS = 30 * 60 * 1000;
const SID_KEY = 'ltx.transport.v1:';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type,Authorization,X-LTX-Session,X-LTX-Request,X-LTX-Accept-Format',
  'Access-Control-Max-Age': '86400',
};

function json(data, status = 200, extraHeaders) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...CORS,
      ...(extraHeaders || {}),
    },
  });
}

function b64u(bytes) {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let bin = '';
  for (let i = 0; i < arr.length; i++) bin += String.fromCharCode(arr[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function ub64u(str) {
  if (typeof str !== 'string' || !/^[A-Za-z0-9_-]+$/.test(str) || str.length % 4 === 1) {
    throw new Error('invalid base64url');
  }
  const bin = atob(str.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (str.length % 4)) % 4));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function enc(str) {
  return new TextEncoder().encode(str);
}

async function readJSON(request) {
  try {
    return await request.json();
  } catch (e) {
    return {};
  }
}

function str(v, max) {
  return String(v == null ? '' : v).trim().slice(0, max || 2000);
}

function gateEnabled(env) {
  return !!(env && env.TURNSTILE_SITE_KEY && env.TURNSTILE_SECRET);
}

function isVerified(request) {
  const cookie = request.headers.get('Cookie') || '';
  return /(?:^|;\s*)ltx_verified=1(?:;|$)/.test(cookie);
}

function gateBlocked(env) {
  return json(
    { error: '请先完成人机验证', reason: 'verify', sitekey: env.TURNSTILE_SITE_KEY || '' },
    403
  );
}

// ---------------------------------------------------------------------------
// Encrypted transport
// ---------------------------------------------------------------------------

async function computeShared(serverPrivateKey, clientPubBytes) {
  const clientKey = await crypto.subtle.importKey(
    'raw',
    clientPubBytes,
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    []
  );
  return crypto.subtle.deriveBits({ name: 'ECDH', public: clientKey }, serverPrivateKey, 256);
}

async function hkdfAesKey(sharedBits, saltBytes, sid) {
  const hk = await crypto.subtle.importKey('raw', sharedBits, 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: saltBytes,
      info: enc(`${PROTOCOL}:${sid}`),
    },
    hk,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

async function readSid(sid) {
  if (!sid || typeof sid !== 'string' || sid.length > 4096) return null;
  try {
    const obj = JSON.parse(new TextDecoder().decode(ub64u(sid)));
    if (!obj || typeof obj.a !== 'string' || !obj.b || typeof obj.s !== 'string' || typeof obj.e !== 'number') {
      return null;
    }
    if (obj.e <= Date.now() + 1000) return null;
    const clientPub = ub64u(obj.a);
    const salt = ub64u(obj.s);
    if (clientPub.length !== 65 || salt.length !== 32) return null;
    const serverPrivateKey = await crypto.subtle.importKey(
      'jwk',
      obj.b,
      { name: 'ECDH', namedCurve: 'P-256' },
      false,
      ['deriveBits']
    );
    const shared = await computeShared(serverPrivateKey, clientPub);
    const key = await hkdfAesKey(shared, salt, sid);
    return { key, expiresAt: obj.e };
  } catch (_) {
    return null;
  }
}

async function handleCryptoSession(request, env) {
  if (gateEnabled(env) && !isVerified(request)) return gateBlocked(env);
  const body = await readJSON(request);
  if (!body || body.v !== 1 || typeof body.publicKey !== 'string') {
    return json({ error: 'invalid session request' }, 400);
  }
  let clientPub;
  try {
    clientPub = ub64u(body.publicKey);
  } catch (_) {
    return json({ error: 'invalid publicKey' }, 400);
  }
  if (clientPub.length !== 65) return json({ error: 'invalid publicKey' }, 400);

  try {
    const serverPair = await crypto.subtle.generateKey(
      { name: 'ECDH', namedCurve: 'P-256' },
      true,
      ['deriveBits']
    );
    const serverPub = new Uint8Array(await crypto.subtle.exportKey('raw', serverPair.publicKey));
    const serverJwk = await crypto.subtle.exportKey('jwk', serverPair.privateKey);
    const salt = crypto.getRandomValues(new Uint8Array(32));
    const expiresAt = Date.now() + SESSION_TTL_MS;

    // Self-contained session token: carries everything needed to re-derive
    // this session's AES-GCM key without server-side storage.
    const sid = b64u(
      enc(
        JSON.stringify({
          a: b64u(clientPub),
          b: serverJwk,
          s: b64u(salt),
          e: expiresAt,
        })
      )
    );

    return json({
      v: 1,
      sid,
      publicKey: b64u(serverPub),
      salt: b64u(salt),
      expiresAt,
    });
  } catch (e) {
    return json({ error: 'session failed: ' + String(e).slice(0, 80) }, 500);
  }
}

async function encryptedResponse(payload, status, ctx) {
  const { key, sid, rid, method, pathWithSearch } = ctx;
  const plain = enc(JSON.stringify(payload));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const aad = enc(JSON.stringify([PROTOCOL, sid, rid, method.toUpperCase(), pathWithSearch, status, 'identity']));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad }, key, plain);
  const envelope = {
    v: 1,
    sid,
    rid,
    encoding: 'identity',
    iv: b64u(iv),
    body: b64u(new Uint8Array(ct)),
  };
  return new Response(JSON.stringify(envelope), {
    status,
    headers: {
      'Content-Type': 'application/vnd.ltx.encrypted+json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...CORS,
    },
  });
}

// ---------------------------------------------------------------------------
// KV helpers (comments / submissions / feedback)
// ---------------------------------------------------------------------------

async function listKeys(KV, prefix) {
  const out = [];
  let cursor = null;
  for (let i = 0; i < 20; i++) {
    const page = await KV.list(cursor ? { prefix, cursor } : { prefix });
    for (const k of page.keys) out.push(k.name);
    if (page.list_complete) break;
    cursor = page.cursor;
  }
  return out;
}

async function listItems(KV, prefix) {
  const keys = await listKeys(KV, prefix);
  const items = [];
  for (const k of keys) {
    const v = await KV.get(k, 'json');
    if (v) items.push(v);
  }
  return items;
}

// ---------------------------------------------------------------------------
// API route handlers. All return { data, status } to be encrypted.
// ---------------------------------------------------------------------------

async function handleItems(method, url, request, env, body) {
  const catalog = await loadCatalog(env, request);
  if (url.pathname === '/api/items' && method === 'GET') {
    const params = Object.fromEntries(url.searchParams.entries());
    return {
      status: 200,
      data: queryCatalog(catalog, { ...params, limit: params.limit || 60 }, { metadataIncluded: true }),
    };
  }
  if (url.pathname === '/api/items/query' && method === 'POST') {
    const p = body && typeof body === 'object' ? body : {};
    const metadataIncluded = p.metadata !== false;
    const data = queryCatalog(catalog, p, { metadataIncluded });
    return { status: 200, data };
  }
  if (url.pathname === '/api/items/batch' && method === 'POST') {
    return { status: 200, data: batchItems(catalog, body) };
  }
  return null;
}

async function handleComments(method, url, request, env, body) {
  const KV = env && env.LTX_KV;
  if (url.pathname === '/api/comments' && method === 'GET') {
    const code = str(url.searchParams.get('code') || url.searchParams.get('movie') || '', 64).toUpperCase();
    const client = str(url.searchParams.get('client'), 128);
    if (!code) return { status: 400, data: { reason: 'missingCode' } };
    if (!KV) return { status: 200, data: { items: [] } };
    const items = await listItems(KV, 'comment:' + code + ':');
    items.sort((a, b) => Number(a.id) - Number(b.id));
    const out = items.map((v) => {
      const liked = Array.isArray(v.liked) ? v.liked : [];
      return {
        ...v,
        likes: liked.length,
        liked: client ? liked.indexOf(client) !== -1 : false,
        mine: client ? v.client === client : false,
      };
    });
    return { status: 200, data: { items: out } };
  }
  if (url.pathname === '/api/comments' && method === 'POST') {
    const b = body || {};
    const code = str(b.code, 64).toUpperCase();
    const text = str(b.body, 1000);
    const client = str(b.client, 128) || 'anon';
    if (!code || !text) return { status: 400, data: { reason: 'empty' } };
    if (!KV) return { status: 200, data: { id: Date.now(), code, body: text, likes: 0, liked: false, mine: true, created_at: new Date().toISOString() } };
    const last = await KV.get('cooldown:' + client);
    if (last) {
      const left = 60000 - (Date.now() - Number(last));
      if (left > 0) return { status: 429, data: { reason: 'cooldown', retryAfter: Math.ceil(left / 1000) } };
    }
    const id = Date.now();
    const item = {
      id,
      code,
      body: text,
      client,
      liked: [],
      likes: 0,
      created_at: new Date().toISOString(),
    };
    await KV.put('comment:' + code + ':' + id, JSON.stringify(item));
    await KV.put('idx:comment:' + id, 'comment:' + code + ':' + id);
    await KV.put('cooldown:' + client, String(Date.now()), { expirationTtl: 120 });
    return { status: 200, data: { ...item, liked: false, mine: true } };
  }
  if (url.pathname === '/api/comments/like' && method === 'POST') {
    const b = body || {};
    const id = str(b.id, 40);
    const client = str(b.client, 128) || 'anon';
    if (!id) return { status: 400, data: { reason: 'missingId' } };
    if (!KV) return { status: 200, data: { id, likes: 0, liked: !!b.like } };
    const fullKey = await KV.get('idx:comment:' + id);
    if (!fullKey) return { status: 404, data: { reason: 'gone' } };
    const item = await KV.get(fullKey, 'json');
    if (!item) return { status: 404, data: { reason: 'gone' } };
    const liked = Array.isArray(item.liked) ? item.liked.slice() : [];
    const i = liked.indexOf(client);
    if (b.like && i === -1) liked.push(client);
    if (!b.like && i !== -1) liked.splice(i, 1);
    item.liked = liked;
    item.likes = liked.length;
    await KV.put(fullKey, JSON.stringify(item));
    return { status: 200, data: { id: item.id, likes: item.likes, liked: liked.indexOf(client) !== -1 } };
  }
  if (url.pathname === '/api/comments/delete' && method === 'POST') {
    const b = body || {};
    const id = str(b.id, 40);
    const client = str(b.client, 128);
    if (!id || !client) return { status: 400, data: { reason: 'missingId' } };
    if (!KV) return { status: 404, data: { reason: 'gone' } };
    const idxKey = 'idx:comment:' + id;
    const fullKey = await KV.get(idxKey);
    if (!fullKey) return { status: 404, data: { reason: 'gone' } };
    const item = await KV.get(fullKey, 'json');
    if (!item) return { status: 404, data: { reason: 'gone' } };
    if (item.client !== client) return { status: 403, data: { reason: 'own' } };
    await KV.delete(fullKey);
    await KV.delete(idxKey);
    return { status: 200, data: { deleted: true, id: item.id } };
  }
  return null;
}

async function handleSubmissions(method, url, request, env, body) {
  const KV = env && env.LTX_KV;
  if (url.pathname === '/api/submissions' && method === 'POST') {
    const b = body || {};
    const links = Array.isArray(b.links) ? b.links : (Array.isArray(b) ? b : []);
    const client = str(b.client, 128) || 'anon';
    if (!links.length) return { status: 400, data: { reason: 'links' } };
    const ids = [];
    for (const raw of links.slice(0, 20)) {
      const link = str(typeof raw === 'string' ? raw : raw && raw.link, 1000);
      const code = str(typeof raw === 'object' && raw ? raw.code : '', 64).toUpperCase();
      if (!link) continue;
      const id = Date.now() + ids.length;
      const item = {
        id,
        code,
        link,
        client,
        status: 'pending',
        created_at: new Date().toISOString(),
      };
      if (KV) await KV.put('submission:' + id, JSON.stringify(item));
      ids.push(id);
    }
    if (!ids.length) return { status: 400, data: { reason: 'links' } };
    return { status: 200, data: { ok: true, ids, count: ids.length } };
  }
  return null;
}

async function handleSuggestions(method, url, request, env, body) {
  const KV = env && env.LTX_KV;
  if (url.pathname === '/api/suggestions' && method === 'POST') {
    const b = body || {};
    const text = str(b.body || b.message || b.content, 2000);
    if (!text) return { status: 400, data: { reason: 'empty' } };
    const id = Date.now();
    const item = {
      id,
      kind: str(b.kind || b.type, 40) || 'suggestion',
      body: text,
      client: str(b.client, 128) || 'anon',
      status: 'new',
      created_at: new Date().toISOString(),
    };
    if (KV) await KV.put('feedback:' + id, JSON.stringify(item));
    return { status: 200, data: { ok: true, id } };
  }
  return null;
}

async function dispatch(method, url, request, env, body) {
  const path = url.pathname;

  const items = await handleItems(method, url, request, env, body);
  if (items) return items;

  const comments = await handleComments(method, url, request, env, body);
  if (comments) return comments;

  const submissions = await handleSubmissions(method, url, request, env, body);
  if (submissions) return submissions;

  const suggestions = await handleSuggestions(method, url, request, env, body);
  if (suggestions) return suggestions;

  if (path === '/api/auth/me' && method === 'GET') {
    return {
      status: 200,
      data: {
        authenticated: false,
        turnstileSitekey: (env && env.TURNSTILE_SITE_KEY) || '',
        contribution: {
          score: 0,
          submissions: 0,
          feedback: 0,
          approvedSubmissions: 0,
          acceptedFeedback: 0,
          checkins: 0,
          checkedInToday: false,
        },
        sessions: [],
        resourceQuota: null,
      },
    };
  }

  if (path === '/api/auth/logout' && method === 'POST') {
    return {
      status: 200,
      data: { ok: true },
      headers: { 'Set-Cookie': 'ltx_u=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax' },
    };
  }

  if (path.startsWith('/api/auth/')) {
    if (method === 'GET') return { status: 200, data: { authenticated: false, turnstileSitekey: (env && env.TURNSTILE_SITE_KEY) || '' } };
    return { status: 401, data: { reason: 'auth', error: '账号系统未启用' } };
  }

  if (path.startsWith('/api/me/')) {
    return { status: 401, data: { reason: 'auth' } };
  }

  if (path === '/api/lists' && method === 'GET') {
    return { status: 200, data: { items: [], total: 0, hasMore: false } };
  }
  if (path.startsWith('/api/lists')) {
    if (method === 'GET') return { status: 404, data: { reason: 'notFound' } };
    return { status: 401, data: { reason: 'auth' } };
  }

  if (path === '/api/status' && method === 'GET') {
    let catalog = null;
    try {
      catalog = await loadCatalog(env, request);
    } catch (_) {}
    const summary = catalog ? catalogSummary(catalog) : null;
    return {
      status: 200,
      data: {
        ok: true,
        status: 'ok',
        data: {
          catalog: summary,
          updated_at: new Date().toISOString(),
          backend: 'pages-functions',
        },
      },
    };
  }

  if (path.startsWith('/api/v2/')) {
    if (path === '/api/v2/app/version') return { status: 200, data: { ok: true, version: 'v4.6.0' } };
    return { status: 200, data: { ok: true, data: {} } };
  }

  return { status: 404, data: { ok: false, reason: 'notFound' } };
}

// ---------------------------------------------------------------------------
// Entry
// ---------------------------------------------------------------------------

export async function onRequest(context) {
  const { request, env } = context;
  const url = new URL(request.url);
  let path = url.pathname;
  if (path.length > 1) path = path.replace(/\/+$/, '');
  const method = request.method;

  if (method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });

  // Plain (unencrypted) endpoints — same exceptions as the original client.
  if (path === '/api/crypto/session') {
    if (method !== 'POST') return json({ error: 'method not allowed' }, 405);
    return handleCryptoSession(request, env);
  }

  if (path === '/api/verify' && method === 'POST') {
    const b = await readJSON(request);
    if (!gateEnabled(env)) {
      return json({ ok: true }, 200, { 'Set-Cookie': 'ltx_verified=1; Path=/; Max-Age=31536000; Secure; SameSite=Lax' });
    }
    const token = str(b.token, 4096);
    if (!token) return json({ ok: false }, 400);
    try {
      const form = new URLSearchParams({ secret: env.TURNSTILE_SECRET, response: token });
      const ip = request.headers.get('CF-Connecting-IP');
      if (ip) form.set('remoteip', ip);
      const r = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
        method: 'POST',
        body: form,
      });
      const result = await r.json();
      if (!result || !result.success) return json({ ok: false }, 400);
      return json({ ok: true }, 200, { 'Set-Cookie': 'ltx_verified=1; Path=/; Max-Age=31536000; Secure; SameSite=Lax' });
    } catch (_) {
      return json({ ok: false }, 502);
    }
  }

  if (path === '/api/export' && method === 'GET') {
    return json({ ok: true, data: { hint: 'honeypot' } });
  }

  if (path === '/api/metrics/rum' && method === 'POST') {
    return new Response(null, { status: 204, headers: CORS });
  }

  if (path === '/api/evidence' && method === 'GET') {
    const b64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
    const bin = atob(b64);
    const arr = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
    return new Response(arr, {
      headers: { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=86400', ...CORS },
    });
  }

  // Gate check for everything else.
  if (gateEnabled(env) && !isVerified(request) && path.startsWith('/api/')) {
    return gateBlocked(env);
  }

  // Encrypted transport for all remaining /api/* endpoints.
  if (method === 'HEAD') return new Response(null, { status: 204, headers: CORS });

  const sid = request.headers.get('X-LTX-Session') || '';
  const rid = request.headers.get('X-LTX-Request') || '';
  const session = await readSid(sid);
  if (!session || !rid) {
    return json({ reason: 'cryptoSession' }, 428);
  }
  const key = session.key;

  const ctx = {
    key,
    sid,
    rid,
    method,
    pathWithSearch: url.pathname + url.search,
  };

  let body = undefined;
  if (method === 'POST' || method === 'PUT' || method === 'PATCH') {
    body = await readJSON(request);
  }

  try {
    const result = await dispatch(method, url, request, env, body);
    return encryptedResponse(result.data, result.status || 200, ctx);
  } catch (e) {
    return encryptedResponse({ ok: false, reason: 'serverError', error: String(e && e.message ? e.message : e).slice(0, 160) }, 500, ctx);
  }
}
