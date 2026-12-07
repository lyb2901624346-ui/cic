import { DEFAULT_SOURCES } from "./sources.js";
import { filterItems, DEFAULT_FILTER } from "./filter.js";
import { readUpToBytes } from "./http.js";

const STATE_KEY = "cic:state";
const SEEN_MAX = 500;
const QUEUE_MAX = 80;
const FETCH_HEADERS = { "User-Agent": "CIC-Bot/0.1" };

/** FNV-1a 32-bit, returns 8-char hex */
function fnv1aHex(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}

function decodeEntities(text) {
  return text
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(parseInt(d, 10)))
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&apos;/g, "'");
}

function cleanText(raw) {
  if (!raw) return "";
  let t = raw.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1");
  t = t.replace(/<[^>]+>/g, "");
  return decodeEntities(t).trim();
}

function tagContent(block, tagName) {
  const re = new RegExp(`<${tagName}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tagName}>`, "i");
  const m = block.match(re);
  if (m) return cleanText(m[1]);
  return "";
}

function linkFromBlock(block) {
  const alt =
    block.match(/<link\b[^>]*rel=["']alternate["'][^>]*href=["']([^"']+)["'][^>]*\/?>/i) ||
    block.match(/<link\b[^>]*href=["']([^"']+)["'][^>]*rel=["']alternate["'][^>]*\/?>/i);
  if (alt) return alt[1].trim();
  const hrefMatch = block.match(/<link\b[^>]*\bhref=["']([^"']+)["'][^>]*\/?>/i);
  if (hrefMatch) return hrefMatch[1].trim();
  return tagContent(block, "link") || "";
}

function normalizeDate(raw) {
  if (!raw) return "";
  const ms = Date.parse(raw);
  return Number.isNaN(ms) ? "" : new Date(ms).toISOString();
}

function dateFromBlock(block) {
  for (const tag of ["pubDate", "published", "updated"]) {
    const v = tagContent(block, tag);
    if (v) return normalizeDate(v);
  }
  return "";
}

function parseFeedItems(xml, source, fetchedAt) {
  const text = xml.slice(0, 120000);
  const isAtom = /<entry\b/i.test(text);
  const tag = isAtom ? "entry" : "item";
  const splitRe = new RegExp(`<${tag}(?=[\\s>])`, "gi");
  const parts = text.split(splitRe);
  const items = [];
  const limit = source.limit;

  for (let i = 1; i < parts.length && items.length < limit; i++) {
    const block = `<${tag}${parts[i]}`;
    const title = tagContent(block, "title");
    const url = linkFromBlock(block);
    const publishedAt = dateFromBlock(block);
    const key = url || title;
    if (!key) continue;
    const hash = fnv1aHex(key);
    items.push({
      id: `rss:${source.id}:${hash}`,
      source: source.id,
      title: title || url,
      url: url || "",
      score: 0,
      publishedAt,
      fetchedAt,
    });
  }
  return items;
}

function parseHnHits(data, fetchedAt) {
  const hits = data?.hits ?? [];
  return hits.map((hit) => {
    const objectID = hit.objectID;
    const url =
      hit.url && String(hit.url).trim()
        ? hit.url
        : `https://news.ycombinator.com/item?id=${objectID}`;
    return {
      id: `hn:${objectID}`,
      source: "hn",
      title: hit.title || url,
      url,
      score: hit.points || 0,
      publishedAt: normalizeDate(hit.created_at || ""),
      fetchedAt,
    };
  });
}

async function fetchSource(source) {
  const fetchedAt = new Date().toISOString();
  const res = await fetch(source.url, {
    headers: FETCH_HEADERS,
    signal: AbortSignal.timeout(5000),
  });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}`);
  }
  if (source.type === "hn") {
    const data = JSON.parse(await readUpToBytes(res, 262144));
    const items = parseHnHits(data, fetchedAt);
    return items.slice(0, source.limit);
  }
  const xml = await readUpToBytes(res, 131072);
  return parseFeedItems(xml, source, fetchedAt);
}

async function loadState(kv) {
  const raw = await kv.get(STATE_KEY);
  if (!raw) {
    return { seen: [], queue: [], lastRun: null };
  }
  try {
    const parsed = JSON.parse(raw);
    // 必须保留 telegram.js 写入的全部字段（pushedSlots / lastPushedSource / lastPush）
    return {
      ...parsed,
      seen: Array.isArray(parsed.seen) ? parsed.seen : [],
      queue: Array.isArray(parsed.queue) ? parsed.queue : [],
      lastRun: parsed.lastRun ?? null,
    };
  } catch {
    return { seen: [], queue: [], lastRun: null };
  }
}

export async function collectAll(env) {
  const start = Date.now();
  const errors = [];
  const sourceResults = [];
  let allItems = [];

  // 每个信源自己捕获异常并返回结构，绝不 throw —— 单源失败不影响其他源入队
  const results = await Promise.all(
    DEFAULT_SOURCES.map(async (source) => {
      try {
        const items = await fetchSource(source);
        return { source, items, ok: true, error: null };
      } catch (err) {
        return { source, items: [], ok: false, error: err?.message || String(err) };
      }
    }),
  );

  for (const r of results) {
    if (r.ok) {
      allItems = allItems.concat(r.items);
      sourceResults.push({ id: r.source.id, count: r.items.length, ok: true });
    } else {
      errors.push({ id: r.source.id, error: r.error });
      sourceResults.push({ id: r.source.id, count: 0, ok: false });
    }
  }

  const fetched = allItems.length;
  // Pluggable domain filter — defaults pass everything through.
  allItems = filterItems(allItems, DEFAULT_FILTER);
  const kv = env.CIC_KV;
  if (!kv) {
    return {
      ok: true,
      fetched,
      added: 0,
      queueSize: 0,
      kvWritten: false,
      sources: sourceResults,
      errors,
      durationMs: Date.now() - start,
    };
  }

  const state = await loadState(kv);
  const seenSet = new Set(state.seen);
  const newItems = [];
  for (const item of allItems) {
    if (!seenSet.has(item.id)) {
      seenSet.add(item.id);
      newItems.push(item);
    }
  }

  const added = newItems.length;
  const lastRun = new Date().toISOString();

  if (added === 0) {
    return {
      ok: true,
      fetched,
      added: 0,
      queueSize: state.queue.length,
      kvWritten: false,
      sources: sourceResults,
      errors,
      durationMs: Date.now() - start,
    };
  }

  const seenArr = [...seenSet];
  if (seenArr.length > SEEN_MAX) {
    console.warn(`[CIC] seen truncated ${seenArr.length} -> ${SEEN_MAX}`);
  }
  const seen = seenArr.slice(-SEEN_MAX);
  const mergedQueue = [...newItems, ...state.queue];
  if (mergedQueue.length > QUEUE_MAX) {
    console.warn(`[CIC] queue truncated ${mergedQueue.length} -> ${QUEUE_MAX}`);
  }
  const queue = mergedQueue.slice(0, QUEUE_MAX);
  // 展开 state，绝不能丢掉 pushedSlots / lastPushedSource / lastPush
  const nextState = { ...state, seen, queue, lastRun };

  await kv.put(STATE_KEY, JSON.stringify(nextState));

  return {
    ok: true,
    fetched,
    added,
    queueSize: queue.length,
    kvWritten: true,
    sources: sourceResults,
    errors,
    durationMs: Date.now() - start,
  };
}

export async function readQueue(env, limit = 10) {
  const kv = env.CIC_KV;
  if (!kv) {
    return { ok: true, total: 0, lastRun: null, items: [] };
  }
  const state = await loadState(kv);
  const cap = Math.min(Math.max(1, limit), 50);
  return {
    ok: true,
    total: state.queue.length,
    lastRun: state.lastRun,
    items: state.queue.slice(0, cap),
  };
}