// Zero-dependency Node --import preload that routes globalThis.fetch through
// HTTPS_PROXY / HTTP_PROXY (set by OhMyGame's Settings > Network > Proxy or the shell),
// with macOS system-proxy fallback (`scutil --proxy`) when no env proxy is set.
// Needed because Node 22.x's built-in undici fetch ignores HTTPS_PROXY and OS proxies.
import { execFileSync } from "node:child_process";
import http from "node:http";
import https from "node:https";
import tls from "node:tls";

const nativeFetch = globalThis.fetch;

function detectMacSystemProxy() {
  if (process.platform !== "darwin") return undefined;
  try {
    const out = execFileSync("/usr/sbin/scutil", ["--proxy"], { encoding: "utf8", timeout: 1000 });
    const get = (key) => {
      const m = out.match(new RegExp(`^\\s*${key}\\s*:\\s*(.+)$`, "m"));
      return m ? m[1].trim() : "";
    };
    if (get("HTTPSEnable") === "1" && get("HTTPSProxy") && get("HTTPSPort")) {
      return `http://${get("HTTPSProxy")}:${get("HTTPSPort")}`;
    }
    if (get("HTTPEnable") === "1" && get("HTTPProxy") && get("HTTPPort")) {
      return `http://${get("HTTPProxy")}:${get("HTTPPort")}`;
    }
  } catch {}
  return undefined;
}

function resolveProxyUrl(protocol) {
  const envProxy = protocol === "https:"
    ? (process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy)
    : (process.env.HTTP_PROXY || process.env.http_proxy || process.env.HTTPS_PROXY || process.env.https_proxy);
  const raw = (envProxy || "").trim() || detectMacSystemProxy();
  if (!raw) return undefined;
  try {
    const u = new URL(/^https?:\/\//i.test(raw) ? raw : `http://${raw}`);
    return u.protocol === "http:" || u.protocol === "https:" ? u : undefined;
  } catch {
    return undefined;
  }
}

function shouldBypass(hostname) {
  const host = hostname.toLowerCase();
  if (host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]") return true;
  const raw = process.env.NO_PROXY || process.env.no_proxy || "";
  if (!raw) return false;
  for (const part of raw.split(",")) {
    const entry = part.trim().toLowerCase();
    if (!entry) continue;
    if (entry === "*") return true;
    const bare = entry.replace(/^\*?\./, "");
    if (host === bare || host.endsWith(`.${bare}`)) return true;
  }
  return false;
}

function proxyAuthHeader(proxyUrl) {
  if (!proxyUrl.username && !proxyUrl.password) return undefined;
  const cred = `${decodeURIComponent(proxyUrl.username)}:${decodeURIComponent(proxyUrl.password)}`;
  return `Basic ${Buffer.from(cred).toString("base64")}`;
}

async function normalizeBody(body) {
  if (body == null) return undefined;
  if (typeof body === "string") return Buffer.from(body, "utf8");
  if (Buffer.isBuffer(body)) return body;
  if (body instanceof ArrayBuffer) return Buffer.from(body);
  if (ArrayBuffer.isView(body)) return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  if (typeof body.arrayBuffer === "function") return Buffer.from(await body.arrayBuffer());
  if (typeof body[Symbol.asyncIterator] === "function") {
    const chunks = [];
    for await (const chunk of body) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    return Buffer.concat(chunks);
  }
  return Buffer.from(String(body), "utf8");
}

function openConnectTunnel(proxyUrl, targetHost, targetPort, signal) {
  return new Promise((resolve, reject) => {
    const headers = { Host: `${targetHost}:${targetPort}` };
    const auth = proxyAuthHeader(proxyUrl);
    if (auth) headers["Proxy-Authorization"] = auth;
    const mod = proxyUrl.protocol === "https:" ? https : http;
    const req = mod.request({
      host: proxyUrl.hostname,
      port: Number(proxyUrl.port) || (proxyUrl.protocol === "https:" ? 443 : 80),
      method: "CONNECT",
      path: `${targetHost}:${targetPort}`,
      headers,
    });
    const onAbort = () => {
      req.destroy(signal.reason || new Error("Aborted"));
    };
    if (signal) {
      if (signal.aborted) return onAbort();
      signal.addEventListener("abort", onAbort, { once: true });
    }
    req.once("connect", (res, socket) => {
      signal?.removeEventListener("abort", onAbort);
      if (res.statusCode !== 200) {
        socket.destroy();
        reject(new Error(`Proxy CONNECT ${targetHost}:${targetPort} failed with HTTP ${res.statusCode}`));
        return;
      }
      resolve(socket);
    });
    req.once("error", (err) => {
      signal?.removeEventListener("abort", onAbort);
      reject(err);
    });
    req.end();
  });
}

async function sendViaProxy(targetUrl, method, headersObj, bodyBuf, proxyUrl, signal) {
  const isHttps = targetUrl.protocol === "https:";
  const targetPort = Number(targetUrl.port) || (isHttps ? 443 : 80);
  const reqHeaders = { ...headersObj };
  if (!Object.keys(reqHeaders).some((k) => k.toLowerCase() === "connection")) {
    reqHeaders.connection = "close";
  }
  if (bodyBuf !== undefined && !Object.keys(reqHeaders).some((k) => k.toLowerCase() === "content-length")) {
    reqHeaders["content-length"] = String(bodyBuf.length);
  }

  let tunnelSocket;
  if (isHttps) {
    tunnelSocket = await openConnectTunnel(proxyUrl, targetUrl.hostname, targetPort, signal);
  } else {
    const auth = proxyAuthHeader(proxyUrl);
    if (auth) reqHeaders["proxy-authorization"] = auth;
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      tunnelSocket?.destroy();
      reject(err);
    };

    const req = isHttps
      ? https.request({
          hostname: targetUrl.hostname,
          port: targetPort,
          path: `${targetUrl.pathname}${targetUrl.search}`,
          method,
          headers: reqHeaders,
          agent: false,
          createConnection: () => tls.connect({ socket: tunnelSocket, servername: targetUrl.hostname }),
        })
      : http.request({
          hostname: proxyUrl.hostname,
          port: Number(proxyUrl.port) || 80,
          path: targetUrl.href,
          method,
          headers: reqHeaders,
          agent: false,
        });

    const onAbort = () => {
      const err = signal.reason instanceof Error ? signal.reason : new Error("The operation was aborted");
      err.name = "AbortError";
      req.destroy(err);
      fail(err);
    };
    if (signal) {
      if (signal.aborted) return onAbort();
      signal.addEventListener("abort", onAbort, { once: true });
    }

    req.once("response", (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.once("end", () => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener("abort", onAbort);
        tunnelSocket?.end();
        const outHeaders = new Headers();
        for (const [key, val] of Object.entries(res.headers)) {
          if (val === undefined) continue;
          if (Array.isArray(val)) for (const item of val) outHeaders.append(key, item);
          else outHeaders.set(key, String(val));
        }
        const status = res.statusCode ?? 500;
        const body = status === 204 || status === 205 || status === 304 ? null : Buffer.concat(chunks);
        resolve(new Response(body, { status, statusText: res.statusMessage || "", headers: outHeaders }));
      });
      res.once("error", fail);
    });
    req.once("error", fail);
    if (bodyBuf !== undefined && bodyBuf.length > 0) req.write(bodyBuf);
    req.end();
  });
}

async function proxiedFetch(input, init = {}) {
  const req = input instanceof Request ? input : new Request(input, init);
  const url = new URL(req.url);
  if ((url.protocol !== "http:" && url.protocol !== "https:") || shouldBypass(url.hostname)) {
    return nativeFetch(input, init);
  }
  const proxyUrl = resolveProxyUrl(url.protocol);
  if (!proxyUrl) return nativeFetch(input, init);

  const redirectMode = init.redirect ?? req.redirect ?? "follow";
  const signal = init.signal ?? req.signal;
  let currentUrl = url;
  let method = (init.method ?? req.method ?? "GET").toUpperCase();
  let bodyBuf = method === "GET" || method === "HEAD"
    ? undefined
    : await normalizeBody(init.body !== undefined ? init.body : req.body);

  const headersObj = {};
  req.headers.forEach((value, key) => { headersObj[key] = value; });
  if (init.headers) {
    new Headers(init.headers).forEach((value, key) => { headersObj[key] = value; });
  }

  for (let hop = 0; hop < 10; hop++) {
    const hopProxy = shouldBypass(currentUrl.hostname) ? undefined : resolveProxyUrl(currentUrl.protocol);
    const res = hopProxy
      ? await sendViaProxy(currentUrl, method, headersObj, bodyBuf, hopProxy, signal)
      : await nativeFetch(currentUrl.href, { method, headers: headersObj, body: bodyBuf, redirect: "manual", signal });

    if (![301, 302, 303, 307, 308].includes(res.status)) return res;
    if (redirectMode === "error") throw new TypeError("Unexpected redirect");
    if (redirectMode !== "follow") return res;
    const loc = res.headers.get("location");
    if (!loc) return res;
    const nextUrl = new URL(loc, currentUrl);
    if (nextUrl.origin !== currentUrl.origin) {
      for (const k of Object.keys(headersObj)) {
        if (k.toLowerCase() === "authorization") delete headersObj[k];
      }
    }
    if (res.status === 303 || ((res.status === 301 || res.status === 302) && method === "POST")) {
      method = "GET";
      bodyBuf = undefined;
    }
    currentUrl = nextUrl;
  }
  throw new Error("Too many redirects");
}

if (typeof nativeFetch === "function") {
  globalThis.fetch = proxiedFetch;
}
