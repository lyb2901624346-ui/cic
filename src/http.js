// Shared HTTP helpers: URL safety, byte-capped reading, redirect-aware fetching.

export function isSafePublicUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== "https:" && u.protocol !== "http:") return false;
    const h = u.hostname.toLowerCase();
    if (h === "localhost" || h.endsWith(".local")) return false;
    // IPv4 private / reserved ranges (anchored so 10.ai is not blocked)
    if (/^(127|10|0)\.\d+\.\d+\.\d+$/.test(h)) return false;
    if (/^(192\.168|169\.254)\.\d+\.\d+$/.test(h)) return false;
    if (/^172\.(1[6-9]|2\d|3[01])\.\d+\.\d+$/.test(h)) return false;
    // IPv6 loopback / private / link-local / IPv4-mapped
    if (/^\[(::1|::ffff:|fc|fd|fe80)/i.test(h)) return false;
    return true;
  } catch {
    return false;
  }
}

// Read at most maxBytes from a response body, then cancel the stream.
export async function readUpToBytes(res, maxBytes) {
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

// Follow redirects manually so every hop is re-validated against isSafePublicUrl.
export async function safeFetch(url, options = {}, maxRedirects = 2) {
  let current = url;
  for (let i = 0; i <= maxRedirects; i++) {
    if (!isSafePublicUrl(current)) throw new Error("blocked_url");
    const res = await fetch(current, { ...options, redirect: "manual" });
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get("location");
      if (!loc) return res;
      current = new URL(loc, current).toString();
      continue;
    }
    return res;
  }
  throw new Error("too_many_redirects");
}
