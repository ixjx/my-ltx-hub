/**
 * Runtime catalogue for Jasna-LTX (1:1 access parity with ltxlib.dpdns.org).
 *
 * The slim catalogue (`data/catalog.json`, built by scripts/build_catalog.py)
 * is loaded once per isolate from the Pages static assets binding, indexed in
 * memory, and served through the same query semantics the original frontend
 * expects from `/api/items` and `/api/items/query`.
 */

const CATALOG_PATH = '/data/catalog.json';
const PAGE_SIZE = 60;
const TOP_ACTORS = 48;
const TOP_LIMIT = 2000;

let cachePromise = null;

export function loadCatalog(env, request) {
  if (!cachePromise) {
    cachePromise = (async () => {
      const origin = new URL(request.url).origin;
      let res;
      if (env && env.ASSETS && typeof env.ASSETS.fetch === 'function') {
        res = await env.ASSETS.fetch(new Request(origin + CATALOG_PATH));
      } else {
        res = await fetch(origin + CATALOG_PATH, { cf: { cacheTtl: 300 } });
      }
      if (!res || !res.ok) throw new Error('catalog asset unavailable');
      const raw = await res.json();
      return buildCatalog(raw);
    })().catch((err) => {
      cachePromise = null;
      throw err;
    });
  }
  return cachePromise;
}

function hash64(str) {
  // Cheap deterministic 64-hex identifier (four FNV-1a lanes).
  let out = '';
  for (let lane = 0; lane < 4; lane++) {
    let h = (0x811c9dc5 ^ (lane * 0x9e3779b1)) >>> 0;
    for (let i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i) + lane;
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    out += h.toString(16).padStart(8, '0');
  }
  return out;
}

function buildCatalog(raw) {
  const items = Array.isArray(raw.items) ? raw.items : [];
  const now = Number(raw.updated_at) || Date.now();

  // Bayesian + recency rank similar to the original "综合评分" ordering.
  const scored = items.filter((it) => typeof it.score === 'number' && !Number.isNaN(it.score));
  const mean = scored.length ? scored.reduce((s, it) => s + it.score, 0) / scored.length : 3;
  const votes = scored.map((it) => Number(it.votes) || 0).sort((a, b) => a - b);
  const prior = Math.max(1, votes[Math.floor(votes.length / 4)] || 1);

  const prepared = items.map((item, index) => {
    const actors = Array.isArray(item.actors) ? item.actors : [];
    const genres = Array.isArray(item.genres) ? item.genres : [];
    const votesN = Number(item.votes) || 0;
    const scoreN = typeof item.score === 'number' ? item.score : 0;
    const bayes = (votesN * scoreN + prior * mean) / (votesN + prior);
    const added = Number(item.added_at) || 0;
    const days = added > 0 ? Math.max(0, (now - added) / 86400000) : 3650;
    const recency = 0.8 * Math.pow(2, -days / 30);
    const buzz = Math.min(0.2, ((Number(item.people) || 0) + (Number(item.likers) || 0)) * 0.02);
    const rank = Math.min(5, bayes + recency + buzz);
    const searchText = [
      item.code || '',
      item.title || '',
      item.title_zh || '',
      actors.join(' '),
      item.maker || '',
      item.director || '',
      item.series || '',
    ]
      .join(' ')
      .toLowerCase();

    return {
      item,
      index,
      actors,
      genres,
      code: item.code || '',
      codeLower: (item.code || '').toLowerCase(),
      title: item.title || '',
      titleZh: item.title_zh || '',
      maker: item.maker || '',
      date: item.date || '',
      type: item.linkType || '',
      size: Number(item.size) || 0,
      added,
      comments: Number(item.comments) || 0,
      pending: !!item.pending,
      hasSub: !!item.subtitle,
      solo: actors.length === 1,
      score: scoreN,
      rank,
      searchText,
    };
  });

  const byCode = new Map();
  for (const p of prepared) {
    if (p.code) byCode.set(p.code.toUpperCase(), p);
  }

  const globalCounts = {
    statusCounts: { all: items.length, ok: 0, pending: 0 },
    typeCounts: new Map(),
    subCount: 0,
    soloCount: 0,
    detailsPending: 0,
  };
  for (const p of prepared) {
    if (p.pending) {
      globalCounts.statusCounts.pending++;
      globalCounts.detailsPending++;
    } else {
      globalCounts.statusCounts.ok++;
    }
    if (p.type) globalCounts.typeCounts.set(p.type, (globalCounts.typeCounts.get(p.type) || 0) + 1);
    if (p.hasSub) globalCounts.subCount++;
    if (p.solo) globalCounts.soloCount++;
  }

  const { actorTotals, avatars } = buildActorMeta(raw, prepared);
  const genreTotals = Array.isArray(raw.genreTotals) ? raw.genreTotals : [];
  const genres = raw.genres && typeof raw.genres === 'object' ? raw.genres : {};
  const nyaa = raw.nyaa ?? null;
  const updatedAt = raw.updated_at ?? null;
  const snapshot = hash64(`${items.length}:${updatedAt}:${now}`);

  return {
    raw,
    prepared,
    byCode,
    count: items.length,
    catalogTotal: items.length,
    globalCounts,
    actorTotals,
    avatars,
    genreTotals,
    genres,
    nyaa,
    updatedAt,
    snapshot,
    hasPending: globalCounts.statusCounts.pending > 0,
  };
}

function buildActorMeta(raw, prepared) {
  let totals = Array.isArray(raw.actorTotals) && raw.actorTotals.length
    ? raw.actorTotals
    : Array.isArray(raw.actors)
      ? raw.actors
      : null;
  if (!totals) {
    const map = new Map();
    for (const p of prepared) {
      for (const a of p.actors) map.set(a, (map.get(a) || 0) + 1);
    }
    totals = [...map.entries()].sort((a, b) => b[1] - a[1]);
  }
  totals = totals.slice(0, TOP_ACTORS);
  const avatarsRaw = raw.avatars && typeof raw.avatars === 'object' ? raw.avatars : {};
  const avatars = {};
  for (const [name] of totals) {
    if (avatarsRaw[name]) avatars[name] = avatarsRaw[name];
  }
  return { actorTotals: totals, avatars };
}

function topCounts(map, limit) {
  return [...map.entries()]
    .sort((a, b) => b[1] - a[1] || String(a[0]).localeCompare(String(b[0])))
    .slice(0, limit || 48);
}

function parseIntSafe(v, dflt) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.trunc(n) : dflt;
}

function normalizeParams(input, defaults) {
  const p = input && typeof input === 'object' ? input : {};
  const genres = Array.isArray(p.genres) ? p.genres.filter((x) => typeof x === 'string' && x) : [];
  const actors = Array.isArray(p.actors) ? p.actors.filter((x) => typeof x === 'string' && x) : undefined;
  const type = p.type === 'ed2k' || p.type === 'magnet' ? p.type : null;
  const status = p.status === 'ok' || p.status === 'pending' ? p.status : 'all';
  const limit = Math.min(Math.max(1, parseIntSafe(p.limit, defaults.limit || PAGE_SIZE)), TOP_LIMIT);
  const offset = Math.max(0, parseIntSafe(p.offset, 0));
  const sortRaw = p.sort && typeof p.sort === 'object' ? p.sort : null;
  return {
    q: typeof p.q === 'string' ? p.q.trim() : '',
    actor: typeof p.actor === 'string' && p.actor ? p.actor : null,
    actors,
    status,
    genres,
    maker: typeof p.maker === 'string' && p.maker ? p.maker : null,
    type,
    sub: p.sub === true || p.sub === 1 || p.sub === '1',
    solo: p.solo === true || p.solo === 1 || p.solo === '1',
    downloaded: p.downloaded === true || p.downloaded === 1 || p.downloaded === '1',
    dateFrom: typeof p.dateFrom === 'string' ? p.dateFrom : null,
    dateTo: typeof p.dateTo === 'string' ? p.dateTo : null,
    downloadedCodes: Array.isArray(p.downloadedCodes) ? p.downloadedCodes : undefined,
    wantCodes: Array.isArray(p.wantCodes) ? p.wantCodes : undefined,
    hideCodes: Array.isArray(p.hideCodes) ? p.hideCodes : [],
    hideActors: Array.isArray(p.hideActors) ? p.hideActors : [],
    sort: {
      field: sortRaw && typeof sortRaw.field === 'string' ? sortRaw.field : (defaults.sortField || 'score'),
      dir: sortRaw && sortRaw.dir === 'asc' ? 'asc' : (sortRaw && sortRaw.dir === 'desc' ? 'desc' : (defaults.sortDir || 'desc')),
    },
    recommend: p.recommend && typeof p.recommend === 'object' ? p.recommend : null,
    limit,
    offset,
  };
}

function matches(p, q, sets) {
  if (sets.want) {
    if (!sets.want.has(p.code.toUpperCase())) return false;
  }
  if (q.actor && !p.actors.includes(q.actor)) return false;
  if (sets.actors && !p.actors.some((a) => sets.actors.has(a))) return false;
  if (q.status === 'ok' && p.pending) return false;
  if (q.status === 'pending' && !p.pending) return false;
  if (q.genres.length && !q.genres.every((g) => p.genres.includes(g))) return false;
  if (q.maker && p.maker !== q.maker) return false;
  if (q.type && p.type !== q.type) return false;
  if (q.sub && !p.hasSub) return false;
  if (q.solo && !p.solo) return false;
  if (q.dateFrom && (!p.date || p.date < q.dateFrom)) return false;
  if (q.dateTo && (!p.date || p.date > q.dateTo)) return false;
  if (q.downloaded) {
    if (sets.downloaded) {
      if (!sets.downloaded.has(p.code.toUpperCase())) return false;
    } else {
      return false;
    }
  }
  if (sets.hideCodes && sets.hideCodes.has(p.code.toUpperCase())) return false;
  if (sets.hideActors && p.actors.some((a) => sets.hideActors.has(a))) return false;
  if (q.q) {
    for (const token of q.q.toLowerCase().split(/\s+/).filter(Boolean)) {
      if (!p.searchText.includes(token)) return false;
    }
  }
  return true;
}

function sortMatched(list, q) {
  const { field, dir } = q.sort;
  const sign = dir === 'asc' ? 1 : -1;
  const wantIndex = new Map();
  if (field === 'list' && q.wantCodes) {
    q.wantCodes.forEach((c, i) => wantIndex.set(String(c).toUpperCase(), i));
    list.sort((a, b) => sign * ((wantIndex.get(a.code.toUpperCase()) ?? 0) - (wantIndex.get(b.code.toUpperCase()) ?? 0)));
    return;
  }
  let cmp;
  switch (field) {
    case 'date':
      cmp = (a, b) => sign * (a.date < b.date ? -1 : a.date > b.date ? 1 : a.rank - b.rank);
      break;
    case 'added':
      cmp = (a, b) => sign * (a.added - b.added) || a.index - b.index;
      break;
    case 'size':
      cmp = (a, b) => sign * (a.size - b.size);
      break;
    case 'code':
      cmp = (a, b) => sign * a.code.localeCompare(b.code);
      break;
    case 'comments':
      cmp = (a, b) => sign * (a.comments - b.comments);
      break;
    case 'list':
      cmp = (a, b) => sign * (a.added - b.added);
      break;
    case 'trending':
    case 'recommend':
    case 'score':
    default:
      cmp = (a, b) => sign * (a.rank - b.rank) || sign * (a.score - b.score) || a.index - b.index;
      break;
  }
  list.sort(cmp);
}

export function queryCatalog(catalog, rawParams, opts = {}) {
  const q = normalizeParams(rawParams, opts);
  const sets = {
    want: q.wantCodes ? new Set(q.wantCodes.map((c) => String(c).toUpperCase())) : null,
    actors: q.actors && q.actors.length ? new Set(q.actors) : null,
    downloaded: q.downloaded && q.downloadedCodes ? new Set(q.downloadedCodes.map((c) => String(c).toUpperCase())) : null,
    hideCodes: q.hideCodes.length ? new Set(q.hideCodes.map((c) => String(c).toUpperCase())) : null,
    hideActors: q.hideActors.length ? new Set(q.hideActors) : null,
  };

  let matched = catalog.prepared.filter((p) => matches(p, q, sets));

  // `recommend.similarTo` — basic related works fallback.
  if (q.recommend && q.recommend.similarTo) {
    const target = catalog.byCode.get(String(q.recommend.similarTo).toUpperCase());
    if (target) {
      const actorSet = new Set(target.actors);
      const genreSet = new Set(target.genres);
      matched = matched
        .filter((p) => p.code !== target.code)
        .map((p) => {
          let overlap = 0;
          for (const a of p.actors) if (actorSet.has(a)) overlap += 3;
          for (const g of p.genres) if (genreSet.has(g)) overlap += 1;
          return { p, overlap };
        })
        .filter((x) => x.overlap > 0)
        .sort((a, b) => b.overlap - a.overlap || b.p.rank - a.p.rank)
        .map((x) => x.p);
    } else {
      matched = [];
    }
  } else {
    sortMatched(matched, q);
  }

  const total = matched.length;
  const page = matched.slice(q.offset, q.offset + q.limit);

  // Personalised filters: counts reflect matched set.
  const statusCounts = { all: total, ok: 0, pending: 0 };
  const typeCountsMap = new Map();
  let subCount = 0;
  let soloCount = 0;
  let detailsPending = 0;
  for (const p of matched) {
    if (p.pending) {
      statusCounts.pending++;
      detailsPending++;
    } else {
      statusCounts.ok++;
    }
    if (p.type) typeCountsMap.set(p.type, (typeCountsMap.get(p.type) || 0) + 1);
    if (p.hasSub) subCount++;
    if (p.solo) soloCount++;
  }

  const metadataIncluded = opts.metadataIncluded ?? (rawParams && rawParams.metadata !== false);
  const ssrMeta = !!opts.ssrMeta;
  const includeMeta = metadataIncluded || ssrMeta;

  const base = {
    items: page.map((p) => p.item),
    total,
    offset: q.offset,
    limit: q.limit,
    snapshot: catalog.snapshot,
    metadataIncluded,
    catalogTotal: catalog.catalogTotal,
    baseTotal: total,
    hasPending: catalog.hasPending,
    detailsPending,
    statusCounts,
    actorCounts: includeMeta ? catalog.actorTotals : [],
    genreCounts: [],
    makerCounts: [],
    typeCounts: includeMeta || ssrMeta ? topCounts(typeCountsMap, 10) : [],
    subCount,
    soloCount,
    actors: metadataIncluded || ssrMeta ? catalog.actorTotals : [],
    actorTotals: metadataIncluded || ssrMeta ? catalog.actorTotals : [],
    genreTotals: metadataIncluded && !opts.ssrMeta ? catalog.genreTotals : [],
    updated_at: catalog.updatedAt,
    nyaa: catalog.nyaa,
    avatars: metadataIncluded || ssrMeta ? catalog.avatars : {},
    genres: metadataIncluded || ssrMeta ? catalog.genres : {},
  };
  if (opts.extraMeta && typeof opts.extraMeta === 'object') Object.assign(base, opts.extraMeta);
  return base;
}

/** Page data embedded in SSR HTML (matches original `__LTX_INIT__`). */
export function homeFirstPage(catalog) {
  return queryCatalog(
    catalog,
    { sort: { field: 'score', dir: 'desc' }, limit: PAGE_SIZE, offset: 0 },
    { metadataIncluded: false, ssrMeta: true }
  );
}

export function actorFirstPage(catalog, actor) {
  return queryCatalog(
    catalog,
    { actor, sort: { field: 'score', dir: 'desc' }, limit: PAGE_SIZE, offset: 0 },
    { metadataIncluded: false, ssrMeta: true }
  );
}

export function movieFirstPage(catalog, code) {
  const p = catalog.byCode.get(String(code || '').toUpperCase());
  if (!p) {
    return {
      items: [],
      total: 0,
      offset: 0,
      limit: 1,
      snapshot: catalog.snapshot,
      metadataIncluded: false,
      catalogTotal: catalog.catalogTotal,
      baseTotal: 0,
      hasPending: catalog.hasPending,
      detailsPending: catalog.globalCounts.detailsPending,
      statusCounts: { all: 0, ok: 0, pending: 0 },
      actorCounts: [],
      genreCounts: [],
      makerCounts: [],
      typeCounts: [],
      subCount: 0,
      soloCount: 0,
      actors: [],
      actorTotals: [],
      genreTotals: [],
      updated_at: catalog.updatedAt,
      nyaa: catalog.nyaa,
      avatars: {},
      genres: {},
    };
  }
  const item = p.item;
  const genres = {};
  for (const g of p.genres) if (catalog.genres[g]) genres[g] = catalog.genres[g];
  const pending = p.pending ? 1 : 0;
  return {
    items: [item],
    total: 1,
    offset: 0,
    limit: 1,
    snapshot: catalog.snapshot,
    metadataIncluded: false,
    catalogTotal: catalog.catalogTotal,
    baseTotal: 1,
    hasPending: catalog.hasPending,
    detailsPending: catalog.globalCounts.detailsPending,
    statusCounts: { all: 1, ok: 1 - pending, pending },
    actorCounts: [],
    genreCounts: [],
    makerCounts: [],
    typeCounts: [],
    subCount: p.hasSub ? 1 : 0,
    soloCount: p.solo ? 1 : 0,
    actors: [],
    actorTotals: [],
    genreTotals: [],
    updated_at: catalog.updatedAt,
    nyaa: catalog.nyaa,
    avatars: {},
    genres,
  };
}

export function findItem(catalog, code) {
  return catalog.byCode.get(String(code || '').toUpperCase()) || null;
}

export function relatedItems(catalog, code, limit = 12) {
  const target = catalog.byCode.get(String(code || '').toUpperCase());
  if (!target) return [];
  const actorSet = new Set(target.actors);
  const genreSet = new Set(target.genres);
  return catalog.prepared
    .filter((p) => p.code !== target.code)
    .map((p) => {
      let overlap = 0;
      for (const a of p.actors) if (actorSet.has(a)) overlap += 3;
      for (const g of p.genres) if (genreSet.has(g)) overlap += 1;
      return { p, overlap };
    })
    .filter((x) => x.overlap > 0)
    .sort((a, b) => b.overlap - a.overlap || b.p.rank - a.p.rank)
    .slice(0, limit)
    .map((x) => x.p.item);
}

export function batchItems(catalog, body) {
  let codes = [];
  if (Array.isArray(body)) codes = body;
  else if (body && typeof body === 'object') {
    if (Array.isArray(body.codes)) codes = body.codes;
    else if (Array.isArray(body.items)) {
      for (const x of body.items) {
        if (typeof x === 'string') codes.push(x);
        else if (x && typeof x === 'object') {
          const c = x.code || x;
          if (x.resourceId !== undefined || x.linkId !== undefined) {
            // lookup asks for a specific resource; item is still keyed by code
            codes.push(typeof c === 'string' ? c : '');
          } else if (typeof c === 'string') codes.push(c);
        }
      }
    }
  }
  const seen = new Set();
  const items = [];
  for (const raw of codes) {
    const code = String(raw || '').trim().toUpperCase();
    if (!code || seen.has(code)) continue;
    seen.add(code);
    const p = catalog.byCode.get(code);
    if (p) items.push(p.item);
  }
  return {
    items,
    total: items.length,
    offset: 0,
    limit: items.length,
    snapshot: catalog.snapshot,
    metadataIncluded: false,
    catalogTotal: catalog.catalogTotal,
    baseTotal: items.length,
    hasPending: catalog.hasPending,
    detailsPending: catalog.globalCounts.detailsPending,
    statusCounts: { all: items.length, ok: items.length, pending: 0 },
    actorCounts: [],
    genreCounts: [],
    makerCounts: [],
    typeCounts: [],
    subCount: 0,
    soloCount: 0,
    actors: [],
    actorTotals: [],
    genreTotals: [],
    updated_at: catalog.updatedAt,
    nyaa: catalog.nyaa,
    avatars: {},
    genres: {},
  };
}

export function catalogSummary(catalog) {
  return {
    total: catalog.catalogTotal,
    snapshot: catalog.snapshot,
    updated_at: catalog.updatedAt,
    nyaa: catalog.nyaa,
    statusCounts: catalog.globalCounts.statusCounts,
  };
}
