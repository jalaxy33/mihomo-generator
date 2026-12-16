import http from "node:http";
import https from "node:https";
import { performance } from "node:perf_hooks";
import tls from "node:tls";
import { URL } from "node:url";

const MAX_BODY_BYTES = 64 * 1024;
const DEFAULT_HEADERS = {
  "User-Agent": "mihomo-generator-verify/1",
  Accept: "*/*",
  "Accept-Encoding": "identity",
};

function proxyAuthHeader(proxy) {
  if (!proxy.username && !proxy.password) return "";
  const credentials = `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`;
  return `Basic ${Buffer.from(credentials).toString("base64")}`;
}

function connectTunnel(proxyUrl, host, port, timeoutMs) {
  const proxy = new URL(proxyUrl);
  return new Promise((resolve, reject) => {
    const headers = { Host: `${host}:${port}` };
    const auth = proxyAuthHeader(proxy);
    if (auth) headers["Proxy-Authorization"] = auth;
    const req = http.request({
      host: proxy.hostname,
      port: Number(proxy.port) || 80,
      method: "CONNECT",
      path: `${host}:${port}`,
      headers,
    });
    const timer = setTimeout(() => {
      req.destroy(new Error("proxy CONNECT timeout"));
    }, timeoutMs);
    const finish = (fn, value) => {
      clearTimeout(timer);
      fn(value);
    };
    req.once("connect", (res, socket, head) => {
      if (res.statusCode !== 200) {
        socket.destroy();
        finish(
          reject,
          new Error(`proxy CONNECT failed: HTTP ${res.statusCode}`),
        );
        return;
      }
      if (head && head.length > 0) socket.unshift(head);
      finish(resolve, socket);
    });
    req.once("error", (error) => finish(reject, error));
    req.end();
  });
}

function upgradeTls(rawSocket, host, timeoutMs) {
  return new Promise((resolve, reject) => {
    const socket = tls.connect({
      socket: rawSocket,
      servername: host,
      ALPNProtocols: ["http/1.1"],
    });
    const timer = setTimeout(() => {
      socket.destroy(new Error("TLS handshake timeout"));
    }, timeoutMs);
    socket.once("secureConnect", () => {
      clearTimeout(timer);
      resolve(socket);
    });
    socket.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

function collectResponse(res, timeoutMs) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    let truncated = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(value);
    };
    const timer = setTimeout(() => {
      res.destroy(new Error("response timeout"));
    }, timeoutMs);
    res.on("data", (chunk) => {
      if (settled) return;
      const remaining = MAX_BODY_BYTES - size;
      if (remaining > 0) {
        chunks.push(
          chunk.length > remaining ? chunk.subarray(0, remaining) : chunk,
        );
        size += Math.min(chunk.length, remaining);
      }
      // Stop draining large probe responses once MAX_BODY_BYTES is captured.
      if (size >= MAX_BODY_BYTES) {
        truncated = true;
        res.destroy();
        finish(resolve, {
          status: res.statusCode,
          headers: res.headers,
          body: Buffer.concat(chunks).toString("utf8"),
        });
      }
    });
    res.on("end", () => {
      finish(resolve, {
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks).toString("utf8"),
      });
    });
    res.on("error", (error) => {
      if (truncated) return;
      finish(reject, error);
    });
  });
}

async function requestHttpsViaProxy(proxyUrl, target, method, timeoutMs) {
  const host = target.hostname;
  const port = Number(target.port) || 443;
  const startedAt = performance.now();
  const raw = await connectTunnel(proxyUrl, host, port, timeoutMs);
  const connectedAt = performance.now();
  let socket;
  try {
    socket = await upgradeTls(raw, host, timeoutMs);
  } catch (error) {
    raw.destroy();
    throw error;
  }
  const tlsAt = performance.now();

  return new Promise((resolve, reject) => {
    let responseStarted = false;
    const req = https.request(
      {
        host,
        port,
        path: target.pathname + target.search,
        method,
        headers: { Host: target.host, ...DEFAULT_HEADERS },
        agent: false,
        createConnection: () => socket,
        maxHeaderSize: 128 * 1024,
      },
      (res) => {
        responseStarted = true;
        clearTimeout(timer);
        const responseAt = performance.now();
        collectResponse(res, timeoutMs).then(
          (result) => {
            const endedAt = performance.now();
            socket.destroy();
            resolve({
              ...result,
              timing: {
                connectMs: Math.round(connectedAt - startedAt),
                tlsMs: Math.round(tlsAt - connectedAt),
                ttfbMs: Math.round(responseAt - startedAt),
                totalMs: Math.round(endedAt - startedAt),
              },
            });
          },
          (error) => {
            socket.destroy();
            reject(error);
          },
        );
      },
    );
    const timer = setTimeout(() => {
      req.destroy(new Error("request timeout"));
      socket.destroy();
    }, timeoutMs);
    req.once("error", (error) => {
      if (responseStarted) return;
      clearTimeout(timer);
      socket.destroy();
      reject(error);
    });
    req.once("close", () => clearTimeout(timer));
    req.end();
  });
}

function requestHttpViaProxy(proxyUrl, target, method, timeoutMs) {
  const proxy = new URL(proxyUrl);
  const headers = { Host: target.host, ...DEFAULT_HEADERS };
  const auth = proxyAuthHeader(proxy);
  if (auth) headers["Proxy-Authorization"] = auth;
  const startedAt = performance.now();

  return new Promise((resolve, reject) => {
    let responseStarted = false;
    const req = http.request(
      {
        host: proxy.hostname,
        port: Number(proxy.port) || 80,
        method,
        path: target.toString(),
        headers,
        maxHeaderSize: 128 * 1024,
      },
      (res) => {
        responseStarted = true;
        clearTimeout(timer);
        const responseAt = performance.now();
        collectResponse(res, timeoutMs).then((result) => {
          const endedAt = performance.now();
          resolve({
            ...result,
            timing: {
              connectMs: null,
              tlsMs: null,
              ttfbMs: Math.round(responseAt - startedAt),
              totalMs: Math.round(endedAt - startedAt),
            },
          });
        }, reject);
      },
    );
    const timer = setTimeout(() => {
      req.destroy(new Error("request timeout"));
    }, timeoutMs);
    req.once("error", (error) => {
      if (responseStarted) return;
      clearTimeout(timer);
      reject(error);
    });
    req.once("close", () => clearTimeout(timer));
    req.end();
  });
}

function streamDownloadResponse(res, maxBytes, timeoutMs, onCleanup) {
  return new Promise((resolve, reject) => {
    let bytes = 0;
    let settled = false;
    let stoppedEarly = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (onCleanup) onCleanup();
      fn(value);
    };
    const timer = setTimeout(() => {
      res.destroy(new Error(`download timeout after ${timeoutMs}ms (${bytes} bytes)`));
    }, timeoutMs);
    res.on("data", (chunk) => {
      bytes += chunk.length;
      if (maxBytes > 0 && bytes >= maxBytes) {
        bytes = maxBytes;
        stoppedEarly = true;
        res.destroy();
        finish(resolve, {
          status: res.statusCode,
          headers: res.headers,
          bytes,
        });
      }
    });
    res.on("end", () => {
      finish(resolve, {
        status: res.statusCode,
        headers: res.headers,
        bytes,
      });
    });
    res.on("error", (error) => {
      if (stoppedEarly) return;
      finish(reject, error);
    });
  });
}

async function downloadHttpsViaProxy(proxyUrl, target, options) {
  const { maxBytes, timeoutMs, headers: extraHeaders } = options;
  const host = target.hostname;
  const port = Number(target.port) || 443;
  const startedAt = performance.now();
  const raw = await connectTunnel(proxyUrl, host, port, timeoutMs);
  const connectedAt = performance.now();
  let socket;
  try {
    socket = await upgradeTls(raw, host, timeoutMs);
  } catch (error) {
    raw.destroy();
    throw error;
  }
  const tlsAt = performance.now();

  return new Promise((resolve, reject) => {
    let responseStarted = false;
    const req = https.request(
      {
        host,
        port,
        path: target.pathname + target.search,
        method: "GET",
        headers: { Host: target.host, ...DEFAULT_HEADERS, ...extraHeaders },
        agent: false,
        createConnection: () => socket,
        maxHeaderSize: 128 * 1024,
      },
      (res) => {
        responseStarted = true;
        clearTimeout(timer);
        const responseAt = performance.now();
        const remainingMs = Math.max(
          1000,
          Math.round(timeoutMs - (responseAt - startedAt)),
        );
        streamDownloadResponse(res, maxBytes, remainingMs, () =>
          socket.destroy(),
        ).then((result) => {
          const endedAt = performance.now();
          const downloadMs = Math.max(1, Math.round(endedAt - responseAt));
          const totalMs = Math.max(1, Math.round(endedAt - startedAt));
          const mbPerSec = result.bytes / (1024 * 1024) / (downloadMs / 1000);
          const mbps = (result.bytes * 8) / (downloadMs / 1000) / 1e6;
          resolve({
            ...result,
            mbPerSec,
            mbps,
            timing: {
              connectMs: Math.round(connectedAt - startedAt),
              tlsMs: Math.round(tlsAt - connectedAt),
              ttfbMs: Math.round(responseAt - startedAt),
              downloadMs,
              totalMs,
            },
          });
        }, reject);
      },
    );
    const timer = setTimeout(() => {
      req.destroy(new Error("request timeout"));
      socket.destroy();
    }, timeoutMs);
    req.once("error", (error) => {
      if (responseStarted) return;
      clearTimeout(timer);
      socket.destroy();
      reject(error);
    });
    req.end();
  });
}

function downloadHttpViaProxy(proxyUrl, target, options) {
  const { maxBytes, timeoutMs, headers: extraHeaders } = options;
  const proxy = new URL(proxyUrl);
  const headers = { Host: target.host, ...DEFAULT_HEADERS, ...extraHeaders };
  const auth = proxyAuthHeader(proxy);
  if (auth) headers["Proxy-Authorization"] = auth;
  const startedAt = performance.now();

  return new Promise((resolve, reject) => {
    let responseStarted = false;
    const req = http.request(
      {
        host: proxy.hostname,
        port: Number(proxy.port) || 80,
        method: "GET",
        path: target.toString(),
        headers,
        maxHeaderSize: 128 * 1024,
      },
      (res) => {
        responseStarted = true;
        clearTimeout(timer);
        const responseAt = performance.now();
        const remainingMs = Math.max(
          1000,
          Math.round(timeoutMs - (responseAt - startedAt)),
        );
        streamDownloadResponse(res, maxBytes, remainingMs).then((result) => {
          const endedAt = performance.now();
          const downloadMs = Math.max(1, Math.round(endedAt - responseAt));
          const totalMs = Math.max(1, Math.round(endedAt - startedAt));
          const mbPerSec = result.bytes / (1024 * 1024) / (downloadMs / 1000);
          const mbps = (result.bytes * 8) / (downloadMs / 1000) / 1e6;
          resolve({
            ...result,
            mbPerSec,
            mbps,
            timing: {
              connectMs: null,
              tlsMs: null,
              ttfbMs: Math.round(responseAt - startedAt),
              downloadMs,
              totalMs,
            },
          });
        }, reject);
      },
    );
    const timer = setTimeout(() => {
      req.destroy(new Error("request timeout"));
    }, timeoutMs);
    req.once("error", (error) => {
      if (responseStarted) return;
      clearTimeout(timer);
      reject(error);
    });
    req.end();
  });
}

export async function measureDownloadViaProxy(
  proxyUrl,
  targetUrl,
  options = {},
) {
  const maxBytes = options.maxBytes ?? 5 * 1024 * 1024;
  const timeoutMs = options.timeoutMs || 15000;
  const useRange = options.useRange ?? true;
  const headers = { ...(options.headers || {}) };
  if (useRange && maxBytes > 0 && !headers.Range) {
    headers.Range = `bytes=0-${maxBytes - 1}`;
  }
  const target = new URL(targetUrl);
  if (target.protocol === "https:") {
    return downloadHttpsViaProxy(proxyUrl, target, {
      maxBytes,
      timeoutMs,
      headers,
    });
  }
  if (target.protocol === "http:") {
    return downloadHttpViaProxy(proxyUrl, target, {
      maxBytes,
      timeoutMs,
      headers,
    });
  }
  throw new Error(`unsupported URL protocol: ${target.protocol}`);
}

export async function requestViaProxy(proxyUrl, targetUrl, options = {}) {
  const method = options.method || "GET";
  const timeoutMs = options.timeoutMs || 8000;
  const target = new URL(targetUrl);
  if (target.protocol === "https:") {
    return requestHttpsViaProxy(proxyUrl, target, method, timeoutMs);
  }
  if (target.protocol === "http:") {
    return requestHttpViaProxy(proxyUrl, target, method, timeoutMs);
  }
  throw new Error(`unsupported URL protocol: ${target.protocol}`);
}
