# CIC — Community Intelligence Center

**A zero-dependency serverless intelligence engine that fits an entire collection → dedup → LLM summary → scheduled Telegram delivery pipeline into the Cloudflare Workers Free Tier.**

> **Self-hosted / BYOK.** CIC is a self-hosted, bring-your-own-key project. Each operator deploys CIC with their own Cloudflare account, KV namespace, LLM API credentials and Telegram bot. The maintainers do not provide shared API credits, a public hosted backend, or subsidized usage. Third-party costs and quotas are the responsibility of the respective account holder. Cost figures in this document are estimates or observations under specific configurations, not guaranteed prices or spending caps. Please set your own budget and usage limits in each provider console.

> **自托管 / BYOK（自带密钥）。** CIC 是自托管、使用自有 API 密钥的开源项目。每个部署者须使用自己的 Cloudflare 账户、KV 命名空间、模型 API 密钥及 Telegram 机器人。项目维护者不提供共享 API 额度、免费公共后端或代付服务。运行费用和第三方服务额度由相应账户持有人承担。文档中的费用为特定配置下的估算或实测，不是固定价格或费用上限。请在自己的账户中设置预算和使用限制。

[English](#english) · [中文](#中文)

---

## English

### Why CIC?

Most self-hosted AI news digests require a VPS, Docker, a database, and $20+/month to keep running.

**CIC** fits an entire multi-source collection, deduplication, LLM summarization, and scheduled Telegram delivery pipeline into **Cloudflare Workers Free Tier** — with **zero runtime dependencies**, **<50 KV writes/day**, and **~$0.02/month** in LLM costs.

Built and shipped end-to-end on an Android phone (Ubuntu proot, no laptop) using **Grok Build CLI** (`grok` 2.0), with pluggable support for both **xAI Grok API** and **DeepSeek**.

### Architecture

```
                    ┌──────────────────────────────────────────┐
                    │        Cloudflare Workers (Free)         │
                    │                                          │
  HN Algolia  ──┐   │  ┌───────────┐   ┌──────────────────┐    │
  RSS 2.0     ──┼──▶│  │ collector │──▶│ filter pipeline  │    │
  Atom        ──┘   │  │ (120KB cap│   │ (pluggable,      │    │
                    │  │  FNV-1a)  │   │  transparent)    │    │
                    │  └───────────┘   └────────┬─────────┘    │
                    │                           ▼              │
                    │                  ┌─────────────────┐     │
                    │                  │  cic:state      │     │
                    │                  │  (single KV key)│     │
                    │                  │  seen / queue   │     │
                    │                  └────────┬────────┘     │
                    │                           ▼              │
                    │                  ┌─────────────────┐     │
                    │                  │   llm adapter   │     │
                    │                  │ Grok │ DeepSeek │     │
                    │                  │ + fallback      │     │
                    │                  └────────┬────────┘     │
                    │                           ▼              │
                    │                  ┌─────────────────┐     │
                    │                  │    telegram     │     │
                    │                  │ send-before-    │     │
                    │                  │ commit (atomic) │     │
                    │                  └────────┬────────┘     │
                    └───────────────────────────┼──────────────┘
                                                ▼
                                          Your Telegram
```

### Design decisions worth reading

These are the interesting parts — every one of them exists because the free tier is genuinely tight.

**10ms CPU, 50 subrequests, 1,000 KV writes/day.** That is not much. Here is how CIC stays inside it.

| Constraint | What CIC does |
| :--- | :--- |
| **KV writes** | A single key `cic:state` holds `{ seen, queue, lastRun, pushedSlots }`. If a collection run finds nothing new, it **never calls `put`** — zero-write short-circuit. Measured: 15–40 writes/day for collection + 3 for delivery, out of 1,000. |
| **CPU** | RSS/Atom bodies are truncated to 120 KB *before* parsing. No XML library — block-split on `<item>` / `<entry>`, then regex out the fields. ~1–2 ms per run. |
| **Subrequests** | 3 sources → 3 fetches. A delivery tick adds: 1 article fetch + 1 LLM call + 1 Telegram call = 6 total, out of 50. |
| **Losing data on delivery failure** | `pushNext` sends to Telegram **first**. Only if Telegram returns `ok: true` does it remove the item from the queue, record the slot, and write KV **once**. A failed send changes nothing. |
| **Double-posting** | Each slot is keyed `${date}#${HH:MM}` in `pushedSlots`, so a cron that fires twice inside the window is idempotent. |
| **LLM provider outage** | If the API key is missing, the HTTP call fails, it times out, or the JSON is unparseable, `summarizeItem` returns `degraded: true` and delivers a compact `【速览】` card (title, source, link) instead of throwing. The API response still carries `degraded` and `reason` for debugging; the delivered message carries no internal state words. |
| **Scheduling cost** | The cron runs every 15 minutes, but the LLM is only called when the current Beijing-time minute falls inside one of three slots (07:45 / 12:30 / 19:30). 96 wakeups/day → 3 LLM calls/day. |

### Quick start (3 steps)

```bash
# 1. Install and log in
npm install
npx wrangler login

# 2. Create your KV namespace and config
npx wrangler kv namespace create CIC_KV
cp wrangler.toml.example wrangler.toml
# paste the returned id into wrangler.toml

# 3. Set secrets and deploy
npx wrangler secret put DS_KEY        # or GROK_API_KEY
npx wrangler secret put TG_BOT_TOKEN
npx wrangler secret put TG_CHAT_ID
npx wrangler secret put ADMIN_TOKEN   # REQUIRED for the HTTP admin endpoints
npx wrangler deploy
```

Then trigger a collection and see what's queued:

```bash
curl -X POST -H "x-admin-token: $ADMIN_TOKEN" https://cic-worker.<you>.workers.dev/collect
curl https://cic-worker.<you>.workers.dev/queue?limit=5
```

### Endpoints

| Method | Path | Purpose |
| :--- | :--- | :--- |
| `GET` | `/health` | KV binding check. `?kv=1` writes and reads back. |
| `POST` | `/collect` | Fetch all sources, dedup, enqueue. |
| `GET` | `/queue?limit=N` | Peek at the queue (read-only, 0 KV writes). |
| `POST` | `/summarize?index=N` | Summarize one queued item into a card. |
| `POST` | `/push` | Summarize + deliver the next item to Telegram. Supports `?id=<itemId>` to push a specific queued item. |

All POST endpoints check `x-admin-token` when `ADMIN_TOKEN` is set.

### Configuration

| Variable | Kind | Default | Notes |
| :--- | :--- | :--- | :--- |
| `LLM_PROVIDER` | var | `deepseek` | or `grok` |
| `LLM_MODEL` | var | `deepseek-chat` | |
| `LLM_BASE_URL` | var | provider default | override the endpoint |
| `PUSH_SLOTS` | var | `07:45,12:30,19:30` | Beijing time, comma-separated |
| `DS_KEY` | secret | — | DeepSeek API key |
| `GROK_API_KEY` | secret | — | xAI API key |
| `TG_BOT_TOKEN` | secret | — | from @BotFather |
| `TG_CHAT_ID` | secret | — | send your bot a `/start` first |
| `ADMIN_TOKEN` | secret | — | Required for /collect, /queue, /summarize, /push and /health?kv=1. Without it these endpoints return 401. Use a 32-byte random string. |

### Adding your own sources

Edit `src/sources.js`. Two types are supported:

```js
{ id: "myfeed", type: "rss", name: "My Feed", url: "https://example.com/feed.xml", limit: 10 }
{ id: "hn-custom", type: "hn", name: "HN", url: "https://hn.algolia.com/api/v1/search?...", limit: 15 }
```

### Filtering

`src/filter.js` is a pluggable pipeline that runs before enqueueing. **The defaults are transparent — every item passes.** Bring your own domain rules:

```js
export const DEFAULT_FILTER = {
  minTitleLength: 10,
  minScore: 0,           // e.g. 100 to keep only HN stories with 100+ points
  includeKeywords: [],   // empty = accept all
  excludeKeywords: [],   // drop anything containing these
};
```

### Cost

Measured on a live deployment:

| Item | Per run | Per month |
| :--- | :--- | :--- |
| LLM (DeepSeek, off-peak) | ~380 tokens, ¥0.0013 | **¥0.12** |
| KV writes | 0–1 | < 50/day |
| Subrequests | 3–6 | well under 50 |
| Cloudflare Workers | free tier | **$0** |


### Known limitations

Being explicit about what this does *not* guarantee:

**At-least-once delivery, not exactly-once.** Cloudflare KV is eventually consistent and has no compare-and-swap. Delivery is send-before-commit: an item is removed from the queue only after Telegram confirms success. But if Telegram accepts the message and the subsequent KV write fails, or if a manual `/push` overlaps a scheduled slot, a single duplicate can occur. There is no distributed lock; adding Durable Objects for a 3-pushes-per-day personal tool would cost more than the bug.

**URL checks are defense-in-depth, not a hard boundary.** `src/http.js` validates protocol, blocks IP literals in private/reserved ranges, and re-checks every redirect hop (max 2). It cannot defend against DNS rebinding; that relies on the Cloudflare Workers sandbox, which already blocks egress to private networks and cloud metadata endpoints.

**The feed parser is a lightweight regex splitter.** RSS/Atom bodies are capped at 128 KiB and parsed by block-splitting on `<item>`/`<entry>`. It does not implement XML namespaces, entity expansion limits beyond the byte cap, or malformed-markup recovery. That is a deliberate trade for zero dependencies and low CPU.

**Cost and quota figures are measurements, not bounds.** See the table above for what was actually observed.

**Soft LLM budget cap, not a hard limit.** `DAILY_LLM_CALL_LIMIT` (default 10) and `MONTHLY_LLM_CALL_LIMIT` (default 310) reserve a count in KV *before* each model call, in UTC buckets, and are not refunded on timeout or error. Because Workers KV is eventually consistent without compare-and-swap, concurrent requests can slightly exceed the cap. Always configure a hard spend limit in your LLM provider dashboard as well.

**Public endpoint exposure.** If you deploy Cron-only, set `workers_dev = false` and `preview_urls = false` in your `wrangler.toml` so no public URL is created. Note that app-level 401 does not prevent Cloudflare from counting Worker invocations, and is not a DDoS defence.

### License

MIT — see [LICENSE](LICENSE).

---

## 中文

### CIC 是什么

大多数自建的 AI 资讯摘要服务需要一台 VPS、Docker、一个数据库，每月还得花 20 美元以上。

**CIC** 把「多源采集 → 去重 → 大模型摘要 → 定时推送 Telegram」整条流水线，塞进了 **Cloudflare Workers 免费版** —— **零运行时依赖**、**每天不到 50 次 KV 写入**、**大模型成本约 ¥0.12/月**。

整个项目在一部 Android 手机上完成开发、测试和部署（Ubuntu proot，全程没有电脑），用的是 **Grok Build CLI**（`grok` 2.0），同时支持 **xAI Grok API** 和 **DeepSeek** 切换。

### 架构

见上方英文部分的架构图。

### 几个值得看的设计决策

免费版的额度是真的紧：**10ms CPU、50 次子请求、每天 1000 次 KV 写入。**

| 约束 | CIC 怎么做 |
| :--- | :--- |
| **KV 写入** | 只用一个 key `cic:state` 存 `{ seen, queue, lastRun, pushedSlots }`。这一轮没抓到新条目就**绝不调用 `put`** —— 零写入短路。实测采集 15~40 次/天 + 推送 3 次/天，上限是 1000。 |
| **CPU** | RSS/Atom 正文在解析**之前**就截断到 120KB。不引入 XML 库 —— 按 `<item>` / `<entry>` 切块，再用正则抠字段。每次约 1~2ms。 |
| **子请求** | 3 个信源 = 3 次 fetch。推送那一次再加：1 次正文抓取 + 1 次大模型 + 1 次 Telegram = 共 6 次，上限 50。 |
| **推送失败不能丢数据** | `pushNext` **先发** Telegram。只有 Telegram 返回 `ok: true` 之后，才把条目移出队列、记录档位、**写一次** KV。发送失败则什么都不改。 |
| **重复推送** | 每个档位用 `${日期}#${HH:MM}` 做 key 存进 `pushedSlots`，cron 在窗口内多触发一次也是幂等的。 |
| **大模型挂了** | 缺 key、HTTP 失败、超时、JSON 解析不了 —— 一律返回 `degraded: true`，推送一张紧凑的 `【速览】` 卡片（标题、来源、链接），不抛异常。接口里仍保留 `degraded` 和 `reason` 供排查，但发到 Telegram 的消息不含任何内部状态字眼。 |
| **调度成本** | cron 每 15 分钟唤醒一次，但**只有北京时间落在 07:45 / 12:30 / 19:30 三个档位窗口内**才调大模型。一天 96 次唤醒 → 3 次大模型调用。 |

### 三步部署

见上方英文部分。

### 接口

| 方法 | 路径 | 用途 |
| :--- | :--- | :--- |
| `GET` | `/health` | 检查 KV 绑定。带 `?kv=1` 会写入再读回。 |
| `POST` | `/collect` | 抓所有信源、去重、入队。 |
| `GET` | `/queue?limit=N` | 查看队列（只读，0 次 KV 写入）。 |
| `POST` | `/summarize?index=N` | 把队列里某一条摘要成卡片。 |
| `POST` | `/push` | 摘要 + 推送下一条到 Telegram。 |

配置了 `ADMIN_TOKEN` 之后，所有 POST 接口都会校验 `x-admin-token`。

### 加自己的信源

改 `src/sources.js`，支持两种类型（`rss` 和 `hn`）。

### 过滤

`src/filter.js` 是一个可插拔管道，在入队前执行。**默认是透明的 —— 所有条目都通过。** 自己的领域规则自己加。

### 成本

| 项目 | 每次 | 每月 |
| :--- | :--- | :--- |
| 大模型（DeepSeek 谷时） | 约 380 tokens，¥0.0013 | **¥0.12** |
| KV 写入 | 0~1 次 | 每天 < 50 |
| 子请求 | 3~6 次 | 远低于 50 |
| Cloudflare Workers | 免费版 | **$0** |

### 已知限制

明确说明这个项目**不**保证什么：

**至少一次投递，不是恰好一次。** Cloudflare KV 是最终一致的，没有 CAS。投递采用「先发后写」：只有 Telegram 确认成功后才把条目移出队列。但如果 Telegram 已接收而随后的 KV 写入失败，或者手动 `/push` 与定时档位重叠，可能出现单条重复。没有分布式锁——为每天 3 次的个人工具引入 Durable Objects，成本高于这个 bug 本身。

**URL 检查是纵深防御，不是硬边界。** `src/http.js` 校验协议、拦截私有/保留网段的 IP 字面量、每一跳重定向都重新校验（最多 2 跳）。它防不住 DNS Rebinding——那依赖 Cloudflare Workers 沙箱，本身已禁止出站访问私有网络和云元数据端点。

**feed 解析器是轻量正则切分。** RSS/Atom 正文上限 128 KiB，按 `<item>`/`<entry>` 切块解析。不实现 XML 命名空间、不做超出字节上限的实体扩展限制、不尝试修复畸形标记。这是为「零依赖 + 低 CPU」做的刻意取舍。

**成本与配额数字是实测值，不是理论上限。** 见上方表格。

**大模型预算是软上限，不是硬上限。** `DAILY_LLM_CALL_LIMIT`（默认 10）和 `MONTHLY_LLM_CALL_LIMIT`（默认 310）会在每次调用模型**之前**按 UTC 时间桶预占一次计数，超时或报错不退还。由于 Cloudflare Workers KV 是最终一致的、没有 CAS，并发请求可能略微超出上限。请务必同时在 DeepSeek / xAI 控制台设置消费硬上限。

**公网入口。** 如果只想跑纯定时模式，在 `wrangler.toml` 里设 `workers_dev = false` 和 `preview_urls = false`，就不会生成公开 URL。注意应用层返回 401 并不能阻止 Cloudflare 计入 Worker 调用次数，也不构成 DDoS 防护。

### 许可证

MIT。

---

## Status

Working and deployed. 5 commits, ~880 lines, zero dependencies.

```
src/sources.js     22 lines   3 default sources
src/filter.js      25 lines   pluggable rule pipeline
src/collector.js  244 lines   fetch + FNV-1a dedup + single-key state
src/llm.js        260 lines   DeepSeek / Grok adapter + graceful fallback
src/telegram.js   198 lines   delivery + 3-slot scheduler + atomic commit
src/index.js      139 lines   5 endpoints + scheduled handler
```

Built with [Grok Build CLI](https://docs.grok.com/build) on an Android phone.

---

MIT License © 2026 [lyb2901624346-ui](https://github.com/lyb2901624346-ui)
