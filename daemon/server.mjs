#!/usr/bin/env node
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  atomicWriteJson,
  defaultIsPidAlive,
  ensureStateDir,
  getStateDir,
} from "./protocol.mjs";
import { Store } from "./store.mjs";
import { TranscriptTailer } from "./transcripts.mjs";

const MAX_BODY_BYTES = 2 * 1024 * 1024;
const THIS_FILE = fileURLToPath(import.meta.url);
const FOCUS_FALLBACK_PATH = path.resolve(
  path.dirname(THIS_FILE),
  "../linux-wm/focus-window.mjs"
);

function constantTimeTokenEquals(actual, expected) {
  if (typeof actual !== "string" || typeof expected !== "string") return false;
  const a = Buffer.from(actual, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function isAuthorized(req, expectedToken) {
  const header = req.headers.authorization;
  if (typeof header !== "string") return false;
  const match = header.match(/^Bearer\s+(.+)$/i);
  if (!match) return false;
  return constantTimeTokenEquals(match[1].trim(), expectedToken);
}

function sendJson(res, statusCode, obj) {
  const body = Buffer.from(JSON.stringify(obj), "utf8");
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": body.length,
    "Cache-Control": "no-store",
  });
  res.end(body);
}

function readJsonBody(req, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;

    req.on("data", (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        settled = true;
        const err = new Error("Payload too large");
        err.statusCode = 413;
        reject(err);
        req.resume();
        return;
      }
      chunks.push(chunk);
    });

    req.on("end", () => {
      if (settled) return;
      settled = true;
      if (chunks.length === 0) {
        resolve({});
        return;
      }
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        const err = new Error("Invalid JSON");
        err.statusCode = 400;
        reject(err);
      }
    });

    req.on("error", (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

async function defaultFocusFallback(wmCommand, agent) {
  if (!fs.existsSync(FOCUS_FALLBACK_PATH)) return;
  try {
    const mod = await import(pathToFileURL(FOCUS_FALLBACK_PATH).href);
    const fn =
      typeof mod.focusWindow === "function"
        ? mod.focusWindow
        : typeof mod.default === "function"
          ? mod.default
          : null;
    if (fn) {
      await fn(wmCommand, agent);
    }
  } catch {
    // Best-effort WM fallback; never fail /focus
  }
}

/**
 * Check whether another daemon instance is already alive for the given stateDir.
 */
export function checkExistingInstance(stateDir, isPidAlive = defaultIsPidAlive) {
  const serverFile = path.join(stateDir, "server.json");
  let raw;
  try {
    raw = fs.readFileSync(serverFile, "utf8");
  } catch {
    return { running: false, info: null };
  }
  try {
    const info = JSON.parse(raw);
    const pid = Number(info?.pid);
    if (Number.isInteger(pid) && pid > 0 && pid !== process.pid && isPidAlive(pid)) {
      return { running: true, info };
    }
  } catch {
    // Corrupt server.json -> treat as stale
  }
  return { running: false, info: null };
}

/**
 * Create an isolated Agent Huddle daemon server instance.
 */
export function createDaemonServer({
  stateDir = getStateDir(),
  host = "127.0.0.1",
  port = 0,
  tidyIntervalMs = 5000,
  pollIntervalMs = 1500,
  heartbeatIntervalMs = 25000,
  focusFallbackFn = null,
  isPidAlive = defaultIsPidAlive,
  token = crypto.randomUUID(),
} = {}) {
  const store = new Store({ stateDir, isPidAlive });
  const tailer = new TranscriptTailer();
  const sseClients = new Set();

  let httpServer = null;
  let actualPort = 0;
  let tidyTimer = null;
  let pollTimer = null;
  let heartbeatTimer = null;
  let started = false;
  let stopped = false;

  const serverJsonPath = path.join(stateDir, "server.json");
  const stateJsonPath = path.join(stateDir, "state.json");

  function currentSnapshot() {
    return store.snapshot({ daemon_pid: process.pid, port: actualPort });
  }

  function publishState() {
    const snap = currentSnapshot();
    try {
      atomicWriteJson(stateJsonPath, snap, 0o600);
    } catch {
      // ignore write race during shutdown
    }
    if (sseClients.size > 0) {
      const frame = `event: state\ndata: ${JSON.stringify(snap)}\n\n`;
      for (const client of sseClients) {
        try {
          client.write(frame);
        } catch {
          sseClients.delete(client);
        }
      }
    }
    return snap;
  }

  function runTidy() {
    if (store.tidy()) {
      publishState();
    }
  }

  function runPoll() {
    if (tailer.poll(store)) {
      publishState();
    }
  }

  function sendHeartbeats() {
    for (const client of sseClients) {
      try {
        client.write(": keepalive\n\n");
      } catch {
        sseClients.delete(client);
      }
    }
  }

  async function handleRequest(req, res) {
    const url = new URL(req.url || "/", `http://${req.headers.host || "127.0.0.1"}`);
    const pathname = url.pathname;
    const method = (req.method || "GET").toUpperCase();

    if (method === "GET" && pathname === "/health") {
      sendJson(res, 200, {
        ok: true,
        pid: process.pid,
        sessions: store.shownAgents().length,
      });
      return;
    }

    if (!isAuthorized(req, token)) {
      sendJson(res, 403, { ok: false, error: "forbidden" });
      return;
    }

    if (method === "GET" && pathname === "/state") {
      sendJson(res, 200, currentSnapshot());
      return;
    }

    if (method === "GET" && pathname === "/events") {
      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
      });
      res.flushHeaders?.();
      sseClients.add(res);

      const cleanup = () => {
        sseClients.delete(res);
      };
      req.on("close", cleanup);
      res.on("close", cleanup);
      res.on("error", cleanup);

      const snap = currentSnapshot();
      res.write(`event: state\ndata: ${JSON.stringify(snap)}\n\n`);
      return;
    }

    if (method === "POST" && pathname === "/event") {
      let body;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        sendJson(res, err.statusCode || 400, { ok: false, error: err.message });
        return;
      }
      const result = store.handleEvent(body);
      if (!result.ok) {
        sendJson(res, 400, result);
        return;
      }
      publishState();
      sendJson(res, 200, { ok: true });
      return;
    }

    if (method === "POST" && pathname === "/focus") {
      let body;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        sendJson(res, err.statusCode || 400, { ok: false, error: err.message });
        return;
      }
      const id = body?.id || body?.session_id;
      const result = store.focus(id);
      if (!result.ok) {
        sendJson(res, 404, result);
        return;
      }

      const fallback = focusFallbackFn || defaultFocusFallback;
      Promise.resolve()
        .then(() => fallback(result.wmCommand, result.agent))
        .catch(() => {});

      sendJson(res, 200, { ok: true });
      return;
    }

    if (method === "POST" && pathname === "/close") {
      let body;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        sendJson(res, err.statusCode || 400, { ok: false, error: err.message });
        return;
      }
      const id = body?.id || body?.session_id;
      const result = store.close(id);
      if (!result.ok) {
        sendJson(res, 404, result);
        return;
      }
      publishState();
      sendJson(res, 200, { ok: true, removed: result.removed });
      return;
    }

    sendJson(res, 404, { ok: false, error: "not_found" });
  }

  async function start() {
    if (started) {
      return { port: actualPort, token, stateDir, store, tailer };
    }
    ensureStateDir(stateDir);
    httpServer = http.createServer((req, res) => {
      handleRequest(req, res).catch(() => {
        if (!res.headersSent) {
          sendJson(res, 500, { ok: false, error: "internal_error" });
        } else {
          res.end();
        }
      });
    });

    await new Promise((resolve, reject) => {
      httpServer.once("error", reject);
      httpServer.listen({ host, port }, () => {
        httpServer.off("error", reject);
        resolve();
      });
    });

    const addr = httpServer.address();
    actualPort = typeof addr === "object" && addr ? addr.port : port;
    started = true;
    stopped = false;

    atomicWriteJson(
      serverJsonPath,
      {
        port: actualPort,
        token,
        pid: process.pid,
        started_at: new Date().toISOString(),
      },
      0o600
    );
    publishState();

    if (tidyIntervalMs > 0) {
      tidyTimer = setInterval(runTidy, tidyIntervalMs);
    }
    if (pollIntervalMs > 0) {
      pollTimer = setInterval(runPoll, pollIntervalMs);
    }
    if (heartbeatIntervalMs > 0) {
      heartbeatTimer = setInterval(sendHeartbeats, heartbeatIntervalMs);
    }

    return { port: actualPort, token, stateDir, store, tailer };
  }

  async function stop() {
    if (stopped) return;
    stopped = true;

    if (tidyTimer) {
      clearInterval(tidyTimer);
      tidyTimer = null;
    }
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }

    for (const client of sseClients) {
      try {
        client.end();
      } catch {
        // ignore
      }
    }
    sseClients.clear();

    if (httpServer) {
      const srv = httpServer;
      httpServer = null;
      await new Promise((resolve) => {
        srv.close(() => resolve());
        srv.closeAllConnections?.();
      });
    }

    try {
      const raw = fs.readFileSync(serverJsonPath, "utf8");
      const info = JSON.parse(raw);
      if (info?.pid === process.pid && info?.token === token) {
        fs.unlinkSync(serverJsonPath);
      }
    } catch {
      // already removed or owned by another instance
    }
  }

  return {
    store,
    tailer,
    token,
    stateDir,
    get port() {
      return actualPort;
    },
    start,
    stop,
    runTidy,
    runPoll,
    publishState,
  };
}

async function runCli() {
  const stateDir = getStateDir(process.env);
  ensureStateDir(stateDir);

  const existing = checkExistingInstance(stateDir);
  if (existing.running) {
    process.exit(0);
  }

  const envPort = Number(process.env.AGENT_HUDDLE_PORT || 0);
  const port = Number.isInteger(envPort) && envPort >= 0 ? envPort : 0;

  const daemon = createDaemonServer({ stateDir, port });
  await daemon.start();

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    try {
      await daemon.stop();
    } finally {
      process.exit(0);
    }
  };

  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

function isDirectEntry() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(THIS_FILE);
  } catch {
    return path.resolve(process.argv[1]) === path.resolve(THIS_FILE);
  }
}

if (isDirectEntry()) {
  runCli().catch((err) => {
    console.error("agent-huddle daemon error:", err);
    process.exit(1);
  });
}
