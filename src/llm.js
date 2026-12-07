const UA = { "User-Agent": "CIC-Bot/0.1" };

// 阻止抓取私网/本机地址（SSRF 防护）
function isSafePublicUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== "https:" && u.protocol !== "http:") return false;
    const h = u.hostname.toLowerCase();
    if (h === "localhost" || h.endsWith(".local")) return false;
    if (/^(127\.|10\.|192\.168\.|169\.254\.|0\.|\[::1\])/.test(h)) return false;
    if (/^172\.(1[6-9]|2\d|3[01])\./.test(h)) return false;
    return true;
  } catch {
    return false;
  }
}

// 流式读取，最多 maxBytes，防止大文件把 128MB 内存撑爆
async function readUpToBytes(res, maxBytes = 65536) {
  if (!res.body) return (await res.text()).slice(0, maxBytes);
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (total < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  const merged = new Uint8Array(Math.min(total, maxBytes));
  let offset = 0;
  for (const c of chunks) {
    const len = Math.min(c.byteLength, merged.byteLength - offset);
    if (len <= 0) break;
    merged.set(c.subarray(0, len), offset);
    offset += len;
  }
  return new TextDecoder("utf-8", { fatal: false }).decode(merged);
}

const SYSTEM_PROMPT = `你是情报摘要助手。根据用户给出的标题、来源、URL 和可选正文片段，仅输出一个合法 JSON 对象，不要 markdown 或多余文字。
格式：{"oneLine":"一句话核心结论(<=45字)","facts":["硬事实1","硬事实2"],"impact":"影响面(<=60字)","angle":"可写角度/二创切入(<=60字)"}
规则：
- 严禁编造原文未提供的数字、日期、人名细节。
- 若正文片段为空，只围绕标题和来源做保守提炼，不臆测内容。
- facts 为 2 条简短硬事实，须可从给定信息推出。
- 禁止套话：不要用「总而言之」「不可否认」「值得注意的是」等。`;

function buildUserPrompt(item, snippet) {
  const parts = [
    `标题：${item.title}`,
    `来源：${item.source}`,
    `URL：${item.url}`,
    `热度：${item.score ?? 0}`,
  ];
  if (snippet) {
    parts.push(`正文片段：\n${snippet}`);
  } else {
    parts.push("正文片段：（无，请仅依据标题与来源保守提炼）");
  }
  return parts.join("\n");
}

export async function fetchSnippet(url) {
  if (!url) return "";
  if (!isSafePublicUrl(url)) return "";
  try {
    const res = await fetch(url, {
      headers: UA,
      signal: AbortSignal.timeout(3000),
    });
    if (!res.ok) return "";
    const ct = (res.headers.get("content-type") || "").toLowerCase();
    if (!ct.includes("text/html") && !ct.includes("text/plain") && !ct.includes("text/")) {
      return "";
    }
    let raw = await readUpToBytes(res, 60000);
    const text = raw
      .replace(/<script[\s\S]*?<\/script>/gi, "")
      .replace(/<style[\s\S]*?<\/style>/gi, "")
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    if (text.length < 120) return "";
    return text.slice(0, 1800);
  } catch {
    return "";
  }
}

export function resolveProvider(env) {
  const provider = (env.LLM_PROVIDER || "deepseek").toLowerCase();
  if (provider === "grok") {
    return {
      provider: "grok",
      endpoint: env.LLM_BASE_URL || "https://api.x.ai/v1/chat/completions",
      model: env.LLM_MODEL || "grok-3-mini",
      apiKey: env.GROK_API_KEY,
    };
  }
  return {
    provider: "deepseek",
    endpoint: env.LLM_BASE_URL || "https://api.deepseek.com/chat/completions",
    model: env.LLM_MODEL || "deepseek-chat",
    apiKey: env.DS_KEY,
  };
}

function degradedCard(item) {
  return {
    oneLine: item.title,
    facts: [`来源: ${item.source}`, `热度: ${item.score || 0}`],
    impact: "LLM 暂不可用，已降级为原始情报",
    angle: `查看原文: ${item.url}`,
  };
}

function normalizeCard(parsed, item) {
  const oneLine =
    typeof parsed.oneLine === "string" && parsed.oneLine.trim()
      ? parsed.oneLine.trim()
      : item.title;
  let facts = Array.isArray(parsed.facts)
    ? parsed.facts.filter((f) => typeof f === "string" && f.trim()).slice(0, 4)
    : [];
  if (facts.length < 2) {
    facts = [`来源: ${item.source}`, `热度: ${item.score || 0}`];
  }
  const impact =
    typeof parsed.impact === "string" && parsed.impact.trim()
      ? parsed.impact.trim()
      : "待进一步核实";
  const angle =
    typeof parsed.angle === "string" && parsed.angle.trim()
      ? parsed.angle.trim()
      : `查看原文获取细节`;
  return { oneLine, facts, impact, angle };
}

export function formatCard(item, card, degraded) {
  const tag = degraded ? "【降级】" : "【情报卡】";
  const factLines = card.facts.map((f, i) => `${i + 1}. ${f}`).join("\n");
  const lines = [
    tag,
    `▎结论：${card.oneLine}`,
    `▎事实：`,
    factLines,
    `▎影响：${card.impact}`,
    `▎角度：${card.angle}`,
    `▎原文：${item.url}`,
  ];
  return lines.join("\n");
}

function finish(item, envSlice, card, degraded, reason, snippetLen, usage, start) {
  return {
    ok: true,
    degraded,
    reason: reason ?? null,
    ...envSlice,
    snippetLen,
    item,
    card,
    text: formatCard(item, card, degraded),
    usage,
    durationMs: Date.now() - start,
  };
}

export async function summarizeItem(item, env) {
  const start = Date.now();
  const { provider, endpoint, model, apiKey } = resolveProvider(env);
  const envSlice = { provider, model };

  if (!apiKey) {
    return finish(
      item,
      envSlice,
      degradedCard(item),
      true,
      "missing_key",
      0,
      null,
      start,
    );
  }

  const snippet = await fetchSnippet(item.url);
  const snippetLen = snippet.length;
  const userPrompt = buildUserPrompt(item, snippet);

  let res;
  try {
    res = await fetch(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        temperature: 0.3,
        max_tokens: 500,
        response_format: { type: "json_object" },
        messages: [
          { role: "system", content: SYSTEM_PROMPT },
          { role: "user", content: userPrompt },
        ],
      }),
      signal: AbortSignal.timeout(12000),
    });
  } catch (err) {
    const reason =
      err?.name === "TimeoutError" || err?.name === "AbortError"
        ? "timeout"
        : "fetch_error";
    return finish(
      item,
      envSlice,
      degradedCard(item),
      true,
      reason,
      snippetLen,
      null,
      start,
    );
  }

  if (!res.ok) {
    return finish(
      item,
      envSlice,
      degradedCard(item),
      true,
      `http_${res.status}`,
      snippetLen,
      null,
      start,
    );
  }

  let body;
  try {
    body = await res.json();
  } catch {
    return finish(
      item,
      envSlice,
      degradedCard(item),
      true,
      "parse_error",
      snippetLen,
      null,
      start,
    );
  }

  const content = body?.choices?.[0]?.message?.content;
  if (typeof content !== "string" || !content.trim()) {
    return finish(
      item,
      envSlice,
      degradedCard(item),
      true,
      "parse_error",
      snippetLen,
      body?.usage ?? null,
      start,
    );
  }

  let parsed;
  try {
    const cleaned = content
      .trim()
      .replace(/^```(?:json)?\s*/i, "")
      .replace(/\s*```$/i, "");
    parsed = JSON.parse(cleaned);
  } catch {
    return finish(
      item,
      envSlice,
      degradedCard(item),
      true,
      "parse_error",
      snippetLen,
      body?.usage ?? null,
      start,
    );
  }

  const card = normalizeCard(parsed, item);
  return finish(
    item,
    envSlice,
    card,
    false,
    null,
    snippetLen,
    body?.usage ?? null,
    start,
  );
}