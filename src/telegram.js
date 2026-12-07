import { summarizeItem } from "./llm.js";

const STATE_KEY = "cic:state";

function parseState(raw) {
  if (!raw) {
    return {
      seen: [],
      queue: [],
      lastRun: null,
      pushedSlots: [],
      lastPushedSource: "",
    };
  }
  try {
    const parsed = JSON.parse(raw);
    return {
      ...parsed,
      seen: Array.isArray(parsed.seen) ? parsed.seen : [],
      queue: Array.isArray(parsed.queue) ? parsed.queue : [],
      pushedSlots: Array.isArray(parsed.pushedSlots) ? parsed.pushedSlots : [],
      lastPushedSource:
        typeof parsed.lastPushedSource === "string" ? parsed.lastPushedSource : "",
    };
  } catch {
    return {
      seen: [],
      queue: [],
      lastRun: null,
      pushedSlots: [],
      lastPushedSource: "",
    };
  }
}

function compareItems(a, b) {
  const scoreDiff = (b.score || 0) - (a.score || 0);
  if (scoreDiff !== 0) return scoreDiff;
  // RFC 2822 与 ISO 8601 混排时字符串比较会错乱，必须解析成时间戳
  const ta = Date.parse(a.publishedAt || "") || 0;
  const tb = Date.parse(b.publishedAt || "") || 0;
  return tb - ta;
}

function pickQueueItem(queue, lastPushedSource) {
  if (!queue.length) return null;
  const rotated = queue.filter((item) => item.source !== lastPushedSource);
  const pool = rotated.length > 0 ? rotated : queue;
  return [...pool].sort(compareItems)[0];
}

export async function sendTelegram(text, env) {
  if (!env.TG_BOT_TOKEN || !env.TG_CHAT_ID) {
    return { ok: false, reason: "missing_tg_config" };
  }
  try {
    const res = await fetch(
      `https://api.telegram.org/bot${env.TG_BOT_TOKEN}/sendMessage`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chat_id: env.TG_CHAT_ID,
          text: text.slice(0, 4000),
          disable_web_page_preview: true,
        }),
        signal: AbortSignal.timeout(6000),
      },
    );
    let data;
    try {
      data = await res.json();
    } catch {
      return { ok: false, reason: `http_${res.status}` };
    }
    if (!res.ok || data?.ok !== true) {
      const reason =
        typeof data?.description === "string"
          ? data.description
          : `http_${res.status}`;
      return { ok: false, reason };
    }
    return { ok: true, messageId: data.result?.message_id };
  } catch (err) {
    const reason =
      err?.name === "TimeoutError" || err?.name === "AbortError"
        ? "timeout"
        : err?.message || String(err);
    return { ok: false, reason };
  }
}

export function matchPushSlot(nowMs = Date.now(), slotsStr = "07:45,12:30,19:30") {
  const bjMs = nowMs + 8 * 3600 * 1000;
  const bj = new Date(bjMs);
  const y = bj.getUTCFullYear();
  const m = String(bj.getUTCMonth() + 1).padStart(2, "0");
  const d = String(bj.getUTCDate()).padStart(2, "0");
  const bjDate = `${y}-${m}-${d}`;
  const mins = bj.getUTCHours() * 60 + bj.getUTCMinutes();

  const slots = slotsStr
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  for (const slot of slots) {
    const parts = slot.split(":");
    if (parts.length !== 2) continue;
    const hh = Number(parts[0]);
    const mm = Number(parts[1]);
    if (Number.isNaN(hh) || Number.isNaN(mm)) continue;
    const slotMins = hh * 60 + mm;
    if (mins >= slotMins && mins < slotMins + 15) {
      return { slot, slotKey: `${bjDate}#${slot}`, bjDate };
    }
  }
  return null;
}

export async function pushNext(env, { slotKey = null, itemId = null } = {}) {
  const kv = env.CIC_KV;
  if (!kv) {
    return {
      ok: true,
      pushed: false,
      reason: "queue_empty",
      kvWritten: false,
    };
  }

  const state = parseState(await kv.get(STATE_KEY));

  if (slotKey && state.pushedSlots.includes(slotKey)) {
    return {
      ok: true,
      pushed: false,
      reason: "slot_already_pushed",
      kvWritten: false,
    };
  }

  if (!state.queue.length) {
    return {
      ok: true,
      pushed: false,
      reason: "queue_empty",
      kvWritten: false,
    };
  }

  let item;
  if (itemId) {
    item = state.queue.find((q) => q.id === itemId);
    if (!item) {
      return { ok: false, pushed: false, reason: "item_not_found", kvWritten: false };
    }
  } else {
    item = pickQueueItem(state.queue, state.lastPushedSource);
  }
  if (!item) {
    return {
      ok: true,
      pushed: false,
      reason: "queue_empty",
      kvWritten: false,
    };
  }

  const sum = await summarizeItem(item, env);
  const header = slotKey ? `[CIC 情报] ${slotKey}` : "[CIC 情报]";
  const fullText = `${header}\n${sum.text}`;
  const tgRes = await sendTelegram(fullText, env);

  if (!tgRes.ok) {
    return {
      ok: false,
      pushed: false,
      reason: tgRes.reason,
      itemId: item.id,
      kvWritten: false,
    };
  }

  const queue = state.queue.filter((q) => q.id !== item.id);
  const pushedSlots = slotKey
    ? [...state.pushedSlots, slotKey].slice(-14)
    : state.pushedSlots;

  const nextState = {
    ...state,
    queue,
    lastPushedSource: item.source,
    lastPush: new Date().toISOString(),
    pushedSlots,
  };

  await kv.put(STATE_KEY, JSON.stringify(nextState));

  return {
    ok: true,
    pushed: true,
    kvWritten: true,
    itemId: item.id,
    source: item.source,
    degraded: sum.degraded,
    messageId: tgRes.messageId,
    remainingQueue: nextState.queue.length,
  };
}