import { collectAll, readQueue } from "./collector.js";
import { summarizeItem } from "./llm.js";
import { matchPushSlot, pushNext } from "./telegram.js";

const STATE_KEY = "cic:state";

async function loadQueueState(kv) {
  const raw = await kv.get(STATE_KEY);
  if (!raw) return { queue: [] };
  try {
    const parsed = JSON.parse(raw);
    return { queue: Array.isArray(parsed.queue) ? parsed.queue : [] };
  } catch {
    return { queue: [] };
  }
}

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });

function unauthorized() {
  return json({ ok: false, error: "unauthorized" }, 401);
}

function timingSafeEqualStr(a, b) {
  const enc = new TextEncoder();
  const ba = enc.encode(String(a));
  const bb = enc.encode(String(b));
  if (ba.byteLength !== bb.byteLength) return false;
  // crypto.subtle.timingSafeEqual 是 Workers 原生扩展；本地 Node 没有，降级为常量时间 XOR
  if (typeof crypto?.subtle?.timingSafeEqual === "function") {
    return crypto.subtle.timingSafeEqual(ba, bb);
  }
  let diff = 0;
  for (let i = 0; i < ba.byteLength; i++) diff |= ba[i] ^ bb[i];
  return diff === 0;
}

function checkAdmin(request, env) {
  const token = env.ADMIN_TOKEN;
  // Fail-closed：未配置 ADMIN_TOKEN 时拒绝所有管理接口，防止公网被盗刷
  if (!token) return false;
  const provided = request.headers.get("x-admin-token") || "";
  return timingSafeEqualStr(provided, token);
}

async function health(request, env, url) {
  const kv = env.CIC_KV;
  const kvBound = kv != null;
  let kvWriteRead = false;
  let lastTs = null;

  if (url.searchParams.get("kv") === "1") {
    // KV 写入会消耗免费额度，必须鉴权，否则可被刷爆
    if (!checkAdmin(request, env)) return unauthorized();
    if (kvBound) {
      const now = new Date().toISOString();
      await kv.put("health:last", now, { expirationTtl: 3600 });
      lastTs = await kv.get("health:last");
      kvWriteRead = lastTs === now;
    }
  }
  // 公开端点不读 KV：保持 0 读写，避免任何人白刷读额度

  return json({
    ok: true,
    project: "CIC",
    kvBound,
    kvWriteRead,
    lastTs,
  });
}

export default {
  async fetch(request, env) {
    try {
    const url = new URL(request.url);

    if (request.method === "GET" && url.pathname === "/health") {
      return health(request, env, url);
    }

    if (request.method === "POST" && url.pathname === "/collect") {
      if (!checkAdmin(request, env)) {
        return unauthorized();
      }
      const result = await collectAll(env);
      return json(result);
    }

    if (request.method === "GET" && url.pathname === "/queue") {
      if (!checkAdmin(request, env)) return unauthorized();
      let limit = parseInt(url.searchParams.get("limit") ?? "10", 10);
      if (Number.isNaN(limit)) limit = 10;
      limit = Math.min(Math.max(limit, 1), 50);
      const result = await readQueue(env, limit);
      return json(result);
    }

    if (request.method === "POST" && url.pathname === "/summarize") {
      if (!checkAdmin(request, env)) {
        return unauthorized();
      }
      const kv = env.CIC_KV;
      if (!kv) {
        return json({ ok: false, error: "queue_empty" }, 404);
      }
      const { queue } = await loadQueueState(kv);
      if (queue.length === 0) {
        return json({ ok: false, error: "queue_empty" }, 404);
      }

      const idParam = url.searchParams.get("id");
      let item;
      if (idParam) {
        item = queue.find((q) => q.id === idParam);
        if (!item) {
          return json({ ok: false, error: "not_found" }, 404);
        }
      } else {
        let index = parseInt(url.searchParams.get("index") ?? "0", 10);
        if (Number.isNaN(index)) index = 0;
        if (index < 0 || index >= queue.length) {
          return json({ ok: false, error: "not_found" }, 404);
        }
        item = queue[index];
      }

      const result = await summarizeItem(item, env);
      return json(result);
    }

    if (request.method === "POST" && url.pathname === "/push") {
      if (!checkAdmin(request, env)) {
        return unauthorized();
      }
      const idParam = url.searchParams.get("id");
      const result = await pushNext(env, idParam ? { itemId: idParam } : {});
      return json(result);
    }

    return json({ ok: false, error: "not_found" }, 404);
    } catch (err) {
      console.error("[CIC] fetch error:", err?.message || String(err));
      return json({ ok: false, error: "internal_error" }, 500);
    }
  },

  scheduled(event, env, ctx) {
    ctx.waitUntil(
      (async () => {
        try {
          await collectAll(env);
        } catch (err) {
          console.error("[CIC] collectAll failed:", err?.message || String(err));
        }
        const hit = matchPushSlot(
          Date.now(),
          env.PUSH_SLOTS || "07:45,12:30,19:30",
        );
        if (hit) {
          try {
            await pushNext(env, { slotKey: hit.slotKey });
          } catch (err) {
            console.error("[CIC] pushNext failed:", err?.message || String(err));
          }
        }
      })(),
    );
  },
};