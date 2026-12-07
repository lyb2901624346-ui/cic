import { collectAll, readQueue } from "./collector.js";

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });

function unauthorized() {
  return json({ ok: false, error: "unauthorized" }, 401);
}

function checkAdmin(request, env) {
  const token = env.ADMIN_TOKEN;
  if (!token) return true;
  return request.headers.get("x-admin-token") === token;
}

async function health(env, url) {
  const kv = env.CIC_KV;
  const kvBound = kv != null;
  let kvWriteRead = false;
  let lastTs = null;

  if (kvBound && url.searchParams.get("kv") === "1") {
    const now = new Date().toISOString();
    await kv.put("health:last", now, { expirationTtl: 3600 });
    lastTs = await kv.get("health:last");
    kvWriteRead = lastTs === now;
  } else if (kvBound) {
    lastTs = await kv.get("health:last");
  }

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
    const url = new URL(request.url);

    if (request.method === "GET" && url.pathname === "/health") {
      return health(env, url);
    }

    if (request.method === "POST" && url.pathname === "/collect") {
      if (!checkAdmin(request, env)) {
        return unauthorized();
      }
      const result = await collectAll(env);
      return json(result);
    }

    if (request.method === "GET" && url.pathname === "/queue") {
      let limit = parseInt(url.searchParams.get("limit") ?? "10", 10);
      if (Number.isNaN(limit)) limit = 10;
      limit = Math.min(Math.max(limit, 1), 50);
      const result = await readQueue(env, limit);
      return json(result);
    }

    return json({ ok: false, error: "not_found" }, 404);
  },

  scheduled(event, env, ctx) {
    ctx.waitUntil(collectAll(env));
  },
};