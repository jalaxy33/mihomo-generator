import http from "node:http";
import https from "node:https";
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
    const timer = setTimeout(() => {
      res.destroy(new Error("response timeout"));
    }, timeoutMs);
    res.on("data", (chunk) => {
      if (size >= MAX_BODY_BYTES) return;
      const remaining = MAX_BODY_BYTES - size;
      chunks.push(
        chunk.length > remaining ? chunk.subarray(0, remaining) : chunk,
      );
      size += Math.min(chunk.length, remaining);
    });
    res.on("end", () => {
      clearTimeout(timer);
      resolve({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks).toString("utf8"),
      });
    });
    res.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

async function requestHttpsViaProxy(proxyUrl, target, method, timeoutMs) {
  const host = target.hostname;
  const port = Number(target.port) || 443;
  const raw = await connectTunnel(proxyUrl, host, port, timeoutMs);
  let socket;
  try {
    socket = await upgradeTls(raw, host, timeoutMs);
  } catch (error) {
    raw.destroy();
    throw error;
  }

  return new Promise((resolve, reject) => {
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
        collectResponse(res, timeoutMs).then(
          (result) => {
            socket.destroy();
            resolve(result);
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

  return new Promise((resolve, reject) => {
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
        collectResponse(res, timeoutMs).then(resolve, reject);
      },
    );
    const timer = setTimeout(() => {
      req.destroy(new Error("request timeout"));
    }, timeoutMs);
    req.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    req.once("close", () => clearTimeout(timer));
    req.end();
  });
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
