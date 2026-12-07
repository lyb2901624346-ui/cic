# CIC — Community Intelligence Center

Open-source edge worker for community intelligence workflows on [Cloudflare Workers](https://workers.cloudflare.com/). Zero runtime npm dependencies: plain ES modules and the Workers platform APIs only, tuned for the free tier (keep CPU work minimal).

## Features

- `GET /health` — reports KV binding status and the last stored health timestamp.
- `GET /health?kv=1` — writes the current ISO time to KV (`health:last`, TTL 1h) and verifies read-back.
- Optional cron hook (`scheduled`) for future periodic jobs (disabled in the example config).

## Prerequisites

- [Node.js](https://nodejs.org/) (for `npm run check` and Wrangler).
- A Cloudflare account and a KV namespace.

## Deploy (3 steps)

1. Copy `wrangler.toml.example` to `wrangler.toml`, set `[[kv_namespaces]].id` to your KV namespace ID, and adjust `name` if needed.
2. Install dev tools: `npm install`.
3. Deploy: `npm run deploy`, then open `https://<your-worker>.workers.dev/health`.

## Local checks

```bash
npm run check
```

## License

MIT — see [LICENSE](LICENSE).

---

Built with Grok Build CLI on Android proot.