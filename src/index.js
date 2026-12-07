const json = (body, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });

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
    return json({ ok: false, error: "not_found" }, 404);
  },

  scheduled() {
    console.log("[CIC] cron tick");
  },
};