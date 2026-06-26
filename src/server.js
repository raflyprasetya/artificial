import http from "node:http";
import net from "node:net";
import { URL } from "node:url";
import { spawn } from "node:child_process";

// ─────────────────────────────────────────────────────────────────────────────
// Proxy Rotator Pool
//
// Accepts HTTP CONNECT requests from 9router automation workers.
// Each outbound connection is routed through a fresh upstream SOCKS5 proxy
// obtained from a rotating residential provider (Tor by default as a
// zero-cost fallback — swap with a real residential provider for production).
//
// Usage in 9router:
//   Proxy URL: http://<railway-domain>:<port>
//   Or:        socks5://<railway-domain>:<port>  (if SOCKS listener enabled)
// ─────────────────────────────────────────────────────────────────────────────

const PORT = Number(process.env.PORT) || 8080;
const LISTEN_HOST = "0.0.0.0";

// ── Upstream proxy source ───────────────────────────────────────────────────
// Two modes:
//   1. PROXY_SOURCE=tor          → spawn local Tor, route through it (free, datacenter IP — Google WILL flag)
//   2. PROXY_SOURCE=static       → use comma-separated list in PROXY_LIST
//   3. PROXY_SOURCE=api          → fetch rotating proxy from an API URL (PROXY_API_URL) on each connect
//
// For residential proxies (Bright Data, IPRoyal, SmartProxy, Webshare, etc.):
//   set PROXY_SOURCE=static and PROXY_LIST=host:port:user:pass,host2:port2:user2:pass2
//   OR set PROXY_SOURCE=api and PROXY_API_URL=https://provider.example.com/get?format=txt
//
const PROXY_SOURCE = (process.env.PROXY_SOURCE || "tor").toLowerCase();
const PROXY_LIST = process.env.PROXY_LIST || "";
const PROXY_API_URL = process.env.PROXY_API_URL || "";
const PROXY_API_TYPE = (process.env.PROXY_API_TYPE || "socks5").toLowerCase(); // socks5 | http

// ── Tor (default free fallback) ─────────────────────────────────────────────
const TOR_SOCKS_HOST = "127.0.0.1";
const TOR_SOCKS_PORT = 9050;
let torProcess = null;

async function ensureTor() {
  if (PROXY_SOURCE !== "tor") return;
  if (torProcess) return;

  console.log("[proxy-ai] Starting Tor daemon (zero-cost fallback proxy)...");
  try {
    torProcess = spawn("tor", [
      "--SocksPort", String(TOR_SOCKS_PORT),
      "--DataDirectory", "/tmp/tor-data",
      "--ControlPort", "auto",
      "--CookieAuthentication", "1",
    ], { stdio: ["ignore", "pipe", "pipe"] });

    torProcess.stdout?.on("data", (d) => {
      const msg = d.toString().trim();
      if (msg) console.log(`[tor] ${msg}`);
    });
    torProcess.stderr?.on("data", (d) => {
      const msg = d.toString().trim();
      if (msg) console.error(`[tor] ${msg}`);
    });
    torProcess.on("exit", (code) => {
      console.log(`[tor] exited with code ${code}`);
      torProcess = null;
    });

    // Wait for Tor to be ready (poll SOCKS port)
    await new Promise((resolve, reject) => {
      let attempts = 0;
      const timer = setInterval(() => {
        const sock = net.connect({ host: TOR_SOCKS_HOST, port: TOR_SOCKS_PORT }, () => {
          sock.end();
          clearInterval(timer);
          console.log("[tor] SOCKS listener ready");
          resolve();
        });
        sock.on("error", () => {
          attempts++;
          if (attempts > 60) {
            clearInterval(timer);
            reject(new Error("Tor failed to start within 60s"));
          }
        });
      }, 1000);
    });
  } catch (err) {
    console.error("[tor] Failed to start:", err.message);
    console.error("[tor] Install tor: apt-get install tor (Linux) or brew install tor (macOS)");
  }
}

// ── Upstream proxy resolver ─────────────────────────────────────────────────
let staticProxyList = [];

function parseProxyList(raw) {
  return raw
    .split(/[\s,;]+/)
    .filter(Boolean)
    .map((entry) => {
      // Formats: host:port, host:port:user:pass, or full URL socks5://user:pass@host:port
      if (entry.includes("://")) {
        const u = new URL(entry);
        return {
          host: u.hostname,
          port: Number(u.port),
          username: decodeURIComponent(u.username || ""),
          password: decodeURIComponent(u.password || ""),
          type: u.protocol.replace(":", ""),
        };
      }
      const parts = entry.split(":");
      if (parts.length >= 2) {
        return {
          host: parts[0],
          port: Number(parts[1]),
          username: parts[2] || "",
          password: parts[3] || "",
          type: PROXY_API_TYPE,
        };
      }
      return null;
    })
    .filter(Boolean);
}

let rrIndex = 0;
function getNextStaticProxy() {
  if (staticProxyList.length === 0) return null;
  const proxy = staticProxyList[rrIndex % staticProxyList.length];
  rrIndex++;
  return proxy;
}

let cachedApiProxy = null;
let cachedApiProxyAt = 0;
const API_CACHE_MS = 5000;

async function getApiProxy() {
  const now = Date.now();
  if (cachedApiProxy && now - cachedApiProxyAt < API_CACHE_MS) {
    return cachedApiProxy;
  }
  try {
    const res = await fetch(PROXY_API_URL, { signal: AbortSignal.timeout(5000) });
    const text = (await res.text()).trim();
    // Expect: host:port or host:port:user:pass or json
    let proxy;
    if (text.startsWith("{")) {
      const data = JSON.parse(text);
      proxy = {
        host: data.host || data.ip,
        port: Number(data.port),
        username: data.username || data.user || "",
        password: data.password || data.pass || "",
        type: data.type || PROXY_API_TYPE,
      };
    } else {
      const parts = text.split(/[:|]/);
      proxy = {
        host: parts[0],
        port: Number(parts[1]),
        username: parts[2] || "",
        password: parts[3] || "",
        type: PROXY_API_TYPE,
      };
    }
    if (proxy.host && proxy.port) {
      cachedApiProxy = proxy;
      cachedApiProxyAt = now;
      return proxy;
    }
  } catch (err) {
    console.error("[proxy-ai] API fetch failed:", err.message);
  }
  return cachedApiProxy; // fallback to last known
}

async function getUpstreamProxy() {
  switch (PROXY_SOURCE) {
    case "tor":
      return { host: TOR_SOCKS_HOST, port: TOR_SOCKS_PORT, type: "socks5", username: "", password: "" };
    case "static":
      return getNextStaticProxy();
    case "api":
      return await getApiProxy();
    default:
      return null;
  }
}

// ── SOCKS5 client (connect through upstream SOCKS5 to target) ───────────────
function connectViaSocks5(proxy, targetHost, targetPort) {
  return new Promise((resolve, reject) => {
    const sock = net.connect({ host: proxy.host, port: proxy.port }, () => {
      // SOCKS5 greeting: version 5, 1 auth method (0x00 = no auth, or 0x02 = user/pass)
      const hasAuth = proxy.username && proxy.password;
      const greeting = hasAuth
        ? Buffer.from([0x05, 0x02, 0x00, 0x02]) // offer: no-auth + user/pass
        : Buffer.from([0x05, 0x01, 0x00]);      // offer: no-auth only
      sock.write(greeting);
    });

    let phase = "greeting";

    const onData = (data) => {
      if (phase === "greeting") {
        const method = data[1];
        if (method === 0x02 && proxy.username) {
          // Send user/pass auth
          const user = Buffer.from(proxy.username);
          const pass = Buffer.from(proxy.password);
          const auth = Buffer.alloc(3 + user.length + pass.length);
          auth[0] = 0x01; // sub-negotiation version
          auth.writeUInt8(user.length, 1);
          user.copy(auth, 2);
          auth.writeUInt8(pass.length, 2 + user.length);
          pass.copy(auth, 3 + user.length);
          sock.write(auth);
          phase = "auth";
          return;
        }
        if (method !== 0x00) {
          sock.destroy();
          reject(new Error(`SOCKS5 auth method ${method} not supported`));
          return;
        }
        // No auth — send connect request
        sendConnect();
        return;
      }

      if (phase === "auth") {
        if (data[1] !== 0x00) {
          sock.destroy();
          reject(new Error("SOCKS5 auth failed"));
          return;
        }
        sendConnect();
        return;
      }

      if (phase === "connect") {
        if (data[1] !== 0x00) {
          sock.destroy();
          reject(new Error(`SOCKS5 connect failed: status ${data[1]}`));
          return;
        }
        // Connected! Remove data listener, hand off socket
        sock.removeListener("data", onData);
        resolve(sock);
        return;
      }

      function sendConnect() {
        phase = "connect";
        const hostBuf = Buffer.from(targetHost);
        const req = Buffer.alloc(7 + hostBuf.length);
        req[0] = 0x05; // version
        req[1] = 0x01; // CONNECT
        req[2] = 0x00; // reserved
        req[3] = 0x03; // domain
        req.writeUInt8(hostBuf.length, 4);
        hostBuf.copy(req, 5);
        req.writeUInt16BE(targetPort, 5 + hostBuf.length);
        sock.write(req);
      }
    };

    sock.on("data", onData);
    sock.on("error", (err) => {
      reject(new Error(`SOCKS5 socket error: ${err.message}`));
    });
    sock.on("close", () => {
      if (phase !== "connected") reject(new Error("SOCKS5 connection closed prematurely"));
    });
    setTimeout(() => {
      sock.destroy();
      reject(new Error("SOCKS5 connect timeout"));
    }, 15000);
  });
}

// ── HTTP CONNECT proxy (for 9router Playwright) ─────────────────────────────
// Playwright/9router sends: CONNECT www.google.com:443 HTTP/1.1
// We tunnel through the upstream SOCKS5 proxy.
const server = http.createServer((req, res) => {
  // Health check + dashboard
  if (req.url === "/" || req.url === "/health") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({
      status: "ok",
      proxy_source: PROXY_SOURCE,
      upstream_proxies: PROXY_SOURCE === "static" ? staticProxyList.length : (PROXY_SOURCE === "tor" ? 1 : "api"),
      requests_served: stats.served,
      requests_failed: stats.failed,
      uptime_s: Math.floor(process.uptime()),
    }, null, 2));
    return;
  }
  res.writeHead(404);
  res.end("Not found. Use as HTTP CONNECT proxy.");
});

server.on("connect", (req, clientSocket, head) => {
  const [targetHost, targetPortStr] = req.url.split(":");
  const targetPort = Number(targetPortStr) || 443;

  stats.served++;

  getUpstreamProxy().then(async (upstream) => {
    if (!upstream) {
      clientSocket.write("HTTP/1.1 502 No Upstream Proxy\r\n\r\n");
      clientSocket.end();
      stats.failed++;
      return;
    }

    try {
      const upstreamSocket = await connectViaSocks5(upstream, targetHost, targetPort);
      clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");

      if (head && head.length) upstreamSocket.write(head);
      upstreamSocket.pipe(clientSocket);
      clientSocket.pipe(upstreamSocket);

      upstreamSocket.on("error", () => { clientSocket.destroy(); });
      clientSocket.on("error", () => { upstreamSocket.destroy(); });
      upstreamSocket.on("close", () => clientSocket.destroy());
      clientSocket.on("close", () => upstreamSocket.destroy());
    } catch (err) {
      console.error(`[proxy-ai] CONNECT ${req.url} via ${upstream.host}:${upstream.port} failed: ${err.message}`);
      clientSocket.write("HTTP/1.1 502 Bad Gateway\r\n\r\n");
      clientSocket.end();
      stats.failed++;
    }
  });
});

// ── Stats ───────────────────────────────────────────────────────────────────
const stats = { served: 0, failed: 0, startedAt: Date.now() };

// ── Start ───────────────────────────────────────────────────────────────────
async function main() {
  // Initialize upstream proxy source
  staticProxyList = parseProxyList(PROXY_LIST);

  if (PROXY_SOURCE === "tor") {
    await ensureTor();
  }

  server.listen(PORT, LISTEN_HOST, () => {
    console.log(`[proxy-ai] CONNECT proxy listening on ${LISTEN_HOST}:${PORT}`);
    console.log(`[proxy-ai] Upstream source: ${PROXY_SOURCE}`);
    if (PROXY_SOURCE === "static") {
      console.log(`[proxy-ai] Static proxy pool: ${staticProxyList.length} upstream(s)`);
      staticProxyList.forEach((p, i) => console.log(`  [${i}] ${p.type}://${p.host}:${p.port}`));
    }
    if (PROXY_SOURCE === "api") {
      console.log(`[proxy-ai] API proxy URL: ${PROXY_API_URL}`);
    }
    console.log(`[proxy-ai] Dashboard: http://localhost:${PORT}/health`);
  });
}

process.on("SIGTERM", () => {
  console.log("[proxy-ai] SIGTERM received, shutting down...");
  if (torProcess) torProcess.kill();
  server.close(() => process.exit(0));
});

process.on("SIGINT", () => {
  if (torProcess) torProcess.kill();
  process.exit(0);
});

main().catch((err) => {
  console.error("[proxy-ai] Fatal:", err);
  process.exit(1);
});
