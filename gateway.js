#!/usr/bin/env node
/**
 * OpenCode API Gateway
 * --------------------
 * Runs the OpenCode CLI as a headless server (`opencode serve`) in the
 * background and exposes a simple, OpenAI-compatible HTTP API in front of it.
 *
 *   Any IDE / tool  --(OpenAI-compatible API)-->  this gateway  -->  opencode serve  -->  any model
 *
 * The gateway is dependency-free: it only uses Node.js built-ins.
 */
'use strict';

const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

// Simple CLI flags:
//   node gateway.js --open     open the WebUI in a browser
//   node gateway.js --server   listen on all interfaces (for a server / LAN)
const ARGS = new Set(process.argv.slice(2));
const SERVER_MODE = ARGS.has('--server') || process.env.GATEWAY_MODE === 'server';
const OPEN_BROWSER = ARGS.has('--open') || process.env.OPEN_BROWSER === '1';

const PUBLIC_DIR = path.join(__dirname, 'public');
const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

// ---------------------------------------------------------------------------
// Configuration (environment variables, all optional)
// ---------------------------------------------------------------------------
const CONFIG = {
  gatewayHost: process.env.GATEWAY_HOST || (SERVER_MODE ? '0.0.0.0' : '127.0.0.1'),
  gatewayPort: Number(process.env.GATEWAY_PORT || 3210),
  // Optional bearer key clients must send. Empty = no auth on the gateway.
  apiKey: process.env.GATEWAY_API_KEY || '',
  // Point at an already running `opencode serve` instead of spawning one.
  opencodeUrl: (process.env.OPENCODE_URL || '').replace(/\/+$/, ''),
  opencodePassword: process.env.OPENCODE_PASSWORD || '',
  // Used only when the gateway spawns its own `opencode serve`.
  opencodeHostname: process.env.OPENCODE_HOSTNAME || '127.0.0.1',
  opencodePort: Number(process.env.OPENCODE_PORT || 4096),
  opencodeBin: process.env.OPENCODE_BIN || 'opencode',
};

// Server mode: make sure there is an API key, so the gateway is never wide open.
// The key is generated once and kept in .gateway-key for the next runs.
if (SERVER_MODE && !CONFIG.apiKey) {
  const keyFile = path.join(__dirname, '.gateway-key');
  let key = '';
  try {
    if (fs.existsSync(keyFile)) key = fs.readFileSync(keyFile, 'utf8').trim();
  } catch {
    /* ignore */
  }
  if (!key) {
    key = crypto.randomBytes(24).toString('base64url');
    try {
      fs.writeFileSync(keyFile, key + '\n');
    } catch {
      /* ignore */
    }
  }
  CONFIG.apiKey = key;
}

/** Open a URL in the user's browser (or $BROWSER if set). */
function openBrowser(url) {
  try {
    if (process.env.BROWSER) {
      spawn(`${process.env.BROWSER} "${url}"`, { shell: true, detached: true, stdio: 'ignore', windowsHide: true }).unref();
    } else if (process.platform === 'win32') {
      spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
    } else {
      spawn(process.platform === 'darwin' ? 'open' : 'xdg-open', [url], { detached: true, stdio: 'ignore' }).unref();
    }
  } catch {
    /* the URL is printed anyway */
  }
}

/** Non-internal IPv4 addresses, so a server can print shareable URLs. */
function lanUrls(port) {
  const urls = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const ni of list || []) {
      if (ni.family === 'IPv4' && !ni.internal) urls.push(`http://${ni.address}:${port}`);
    }
  }
  return urls;
}

let opencodeUrl = CONFIG.opencodeUrl || '';
let opencodePassword = CONFIG.opencodePassword || '';
let opencodeChild = null;

// ---------------------------------------------------------------------------
// OpenCode server management
// ---------------------------------------------------------------------------

/** Spawn `opencode serve` and wait until it prints its URL and password. */
function startOpencodeServer() {
  return new Promise((resolve, reject) => {
    const args = ['serve', '--hostname', CONFIG.opencodeHostname, '--port', String(CONFIG.opencodePort)];
    const isWin = process.platform === 'win32';
    // On Windows `opencode` is a .cmd shim, so it needs a shell. Pass the whole
    // command as one string to avoid Node's shell+args deprecation warning.
    const child = isWin
      ? spawn(
          [CONFIG.opencodeBin, ...args].map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(' '),
          { shell: true, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
        )
      : spawn(CONFIG.opencodeBin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    opencodeChild = child;

    const timer = setTimeout(() => {
      reject(new Error('Timed out waiting for `opencode serve` to start.'));
    }, 60_000);

    let buffer = '';
    let stderr = '';

    const onLine = (line) => {
      const listen = line.match(/server listening on (http\S+)/i);
      const pass = line.match(/server password (\S+)/i);
      if (listen) opencodeUrl = listen[1].replace(/\/+$/, '');
      if (pass) opencodePassword = pass[1];
      if (opencodeUrl && opencodePassword) {
        clearTimeout(timer);
        resolve();
      }
    };

    child.stdout.on('data', (chunk) => {
      buffer += chunk.toString();
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop();
      lines.forEach(onLine);
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('exit', (code) => {
      if (opencodeUrl && opencodePassword) return; // normal shutdown later
      clearTimeout(timer);
      reject(new Error(`\`opencode serve\` exited with code ${code}. ${stderr.trim()}`));
    });
  });
}

function stopOpencodeServer() {
  if (!opencodeChild || opencodeChild.killed) return;
  if (process.platform === 'win32' && opencodeChild.pid) {
    // `child.kill()` does not kill the process tree on Windows.
    try {
      spawn('taskkill', ['/pid', String(opencodeChild.pid), '/T', '/F'], { windowsHide: true });
    } catch {
      /* ignore */
    }
  } else {
    try {
      opencodeChild.kill();
    } catch {
      /* ignore */
    }
  }
}

// ---------------------------------------------------------------------------
// Helpers for talking to the OpenCode server
// ---------------------------------------------------------------------------
function opencodeAuthHeader() {
  const token = Buffer.from(`opencode:${opencodePassword}`).toString('base64');
  return `Basic ${token}`;
}

async function opencodeFetch(path, options = {}) {
  const res = await fetch(`${opencodeUrl}${path}`, {
    ...options,
    headers: {
      Authorization: opencodeAuthHeader(),
      ...(options.body ? { 'Content-Type': 'application/json' } : {}),
      ...(options.headers || {}),
    },
  });
  return res;
}

// Model list cache
let modelCache = { at: 0, models: [] };
async function listModels() {
  if (Date.now() - modelCache.at < 30_000 && modelCache.models.length) return modelCache.models;
  const res = await opencodeFetch('/api/model');
  if (!res.ok) throw new Error(`Failed to list models: ${res.status}`);
  const json = await res.json();
  modelCache = { at: Date.now(), models: json.data || [] };
  return modelCache.models;
}

/** The model registry loads asynchronously after the server starts; wait for it. */
async function primeModels(timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const models = await listModels();
      if (models.length) {
        // Resolving the default model once also warms the generate path.
        await opencodeFetch('/api/model/default').catch(() => {});
        return models;
      }
    } catch {
      /* server may still be warming up */
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  return [];
}

/**
 * Accepts model strings like:
 *   "opencode/deepseek-v4.1-flash-free"   (provider/model)
 *   "deepseek-v4.1-flash-free"            (searched in the model list)
 *   "opencode/subq-savant-1.4-free#high"  (optional variant)
 * Returns { providerID, id, variant? } or undefined (server default model).
 */
async function resolveModel(ref) {
  if (!ref || typeof ref !== 'string') return undefined;
  let variant;
  let name = ref;
  if (name.includes('#')) [name, variant] = name.split('#', 2);

  const models = await listModels();
  let found;
  const exact = models.find((m) => m.modelID === name);
  if (exact) {
    found = exact;
  } else {
    const slash = name.indexOf('/');
    if (slash > 0) {
      const providerID = name.slice(0, slash);
      const id = name.slice(slash + 1);
      found = models.find((m) => m.providerID === providerID && m.modelID === id);
    }
    if (!found) found = models.find((m) => m.modelID === name || `${m.providerID}/${m.modelID}` === name);
  }
  if (!found) {
    throw new Error(`Unknown model "${ref}". Call GET /v1/models to see available models.`);
  }
  const model = { providerID: found.providerID, id: found.modelID };
  if (variant) model.variant = variant;
  return model;
}

/**
 * One-shot text generation through a short-lived session.
 *
 * This uses `POST /api/session/{id}/generate` instead of the direct
 * `/api/experimental/generate/text` endpoint because the direct endpoint draws
 * from a separate free-usage quota (HTTP 429 for free models), while the
 * session path uses the same route as the OpenCode CLI itself.
 */
async function generateText(prompt, model) {
  const createRes = await opencodeFetch('/api/session', { method: 'POST', body: '{}' });
  const created = await createRes.json().catch(() => ({}));
  const sessionID = created?.data?.id;
  if (!sessionID) {
    throw Object.assign(new Error(created?.message || 'Could not create an OpenCode session.'), {
      status: createRes.status,
      data: created,
    });
  }
  try {
    if (model) {
      const sw = await opencodeFetch(`/api/session/${sessionID}/model`, {
        method: 'POST',
        body: JSON.stringify({ model }),
      });
      if (!sw.ok) {
        const j = await sw.json().catch(() => ({}));
        throw Object.assign(new Error(j.message || `Could not switch model (HTTP ${sw.status}).`), {
          status: sw.status,
          data: j,
        });
      }
    }
    const gen = await opencodeFetch(`/api/session/${sessionID}/generate`, {
      method: 'POST',
      body: JSON.stringify({ prompt }),
    });
    const data = await gen.json().catch(() => ({}));
    if (!gen.ok || !data.data) {
      throw Object.assign(new Error(data?.message || `OpenCode server returned ${gen.status}.`), {
        status: gen.status,
        data,
      });
    }
    return data.data; // { text, tokens, cost }
  } finally {
    opencodeFetch(`/api/session/${sessionID}`, { method: 'DELETE' }).catch(() => {});
  }
}

/** Flatten an OpenAI message content value into plain text. */
function contentToText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (part && typeof part.text === 'string') return part.text;
        return '';
      })
      .filter(Boolean)
      .join('\n');
  }
  return '';
}

/** Convert OpenAI-style messages into a single OpenCode prompt. */
function messagesToPrompt(messages) {
  const parts = [];
  for (const m of messages) {
    const text = contentToText(m.content).trim();
    if (!text) continue;
    if (m.role === 'system' || m.role === 'developer') parts.push(`System:\n${text}`);
    else if (m.role === 'assistant') parts.push(`Assistant:\n${text}`);
    else if (m.role === 'tool') parts.push(`Tool result:\n${text}`);
    else parts.push(`User:\n${text}`);
  }
  parts.push('Assistant:');
  return parts.join('\n\n');
}

function readBody(req, limit = 20 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function readJson(req) {
  const raw = await readBody(req);
  if (!raw.length) return {};
  // Strip a UTF-8 BOM: PowerShell's `Set-Content -Encoding utf8` adds one.
  const text = raw.toString('utf8').replace(/^\uFEFF/, '');
  return JSON.parse(text);
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

function sendError(res, status, message, type = 'invalid_request_error') {
  sendJson(res, status, { error: { message, type, param: null, code: null } });
}

function cors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Api-Key, Anthropic-Version, X-Stainless-*');
}

/** Serve a file from the public directory. Returns true when handled. */
function serveStatic(res, urlPath) {
  const rel = urlPath === '/' || urlPath === '/ui' ? 'index.html' : urlPath.replace(/^\/+/, '');
  const file = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!file.startsWith(PUBLIC_DIR + path.sep)) {
    sendError(res, 403, 'Forbidden.');
    return true;
  }
  if (!fs.existsSync(file) || !fs.statSync(file).isFile()) return false;
  res.writeHead(200, {
    'Content-Type': MIME_TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream',
  });
  fs.createReadStream(file).pipe(res);
  return true;
}

function checkAuth(req, res) {
  if (!CONFIG.apiKey) return true;
  const header = req.headers.authorization || '';
  const bearer = header.startsWith('Bearer ') ? header.slice(7) : '';
  const key = bearer || req.headers['x-api-key'] || '';
  if (key === CONFIG.apiKey) return true;
  sendError(res, 401, 'Invalid API key.', 'authentication_error');
  return false;
}

// ---------------------------------------------------------------------------
// Request handlers
// ---------------------------------------------------------------------------

async function handleChatCompletions(req, res) {
  let body;
  try {
    body = await readJson(req);
  } catch (err) {
    return sendError(res, 400, `Invalid JSON body: ${err.message}`);
  }

  const messages = Array.isArray(body.messages)
    ? body.messages
    : body.prompt
      ? [{ role: 'user', content: body.prompt }]
      : [];
  if (!messages.length) return sendError(res, 400, '`messages` is required.');

  let model;
  try {
    model = await resolveModel(body.model);
  } catch (err) {
    return sendError(res, 404, err.message, 'model_not_found');
  }

  const prompt = messagesToPrompt(messages);

  let result;
  try {
    result = await generateText(prompt, model);
  } catch (err) {
    if (err.status) {
      // The OpenCode server reports provider failures with the real status
      // inside the body (e.g. 429 for rate limits); surface the real one.
      const status = Number.isInteger(err.data?.status) && err.data.status >= 400 ? err.data.status : err.status;
      if (err.data?.retryAfterMs) res.setHeader('Retry-After', String(Math.ceil(err.data.retryAfterMs / 1000)));
      return sendError(res, err.status === 401 ? 502 : status, err.message, 'api_error');
    }
    return sendError(res, 502, `Could not reach the OpenCode server: ${err.message}`, 'api_error');
  }

  const text = result.text || '';
  const usage = {
    prompt_tokens: result.tokens?.input ?? 0,
    completion_tokens: result.tokens?.output ?? 0,
    total_tokens: (result.tokens?.input ?? 0) + (result.tokens?.output ?? 0),
  };
  const id = `chatcmpl-${Date.now().toString(36)}`;
  const created = Math.floor(Date.now() / 1000);
  const modelName = body.model || 'default';

  if (body.stream) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });
    const chunk = (delta, finishReason = null) =>
      `data: ${JSON.stringify({
        id,
        object: 'chat.completion.chunk',
        created,
        model: modelName,
        choices: [{ index: 0, delta, finish_reason: finishReason }],
      })}\n\n`;
    res.write(chunk({ role: 'assistant' }));
    res.write(chunk({ content: text }));
    res.write(chunk({}, 'stop'));
    res.write('data: [DONE]\n\n');
    return res.end();
  }

  sendJson(res, 200, {
    id,
    object: 'chat.completion',
    created,
    model: modelName,
    choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
    usage,
  });
}

async function handleModels(req, res) {
  try {
    const models = await listModels();
    sendJson(res, 200, {
      object: 'list',
      data: models.map((m) => ({
        id: `${m.providerID}/${m.modelID}`,
        object: 'model',
        created: 0,
        owned_by: m.providerID,
        name: m.name,
      })),
    });
  } catch (err) {
    sendError(res, 502, err.message, 'api_error');
  }
}

/** Raw one-shot generation, mirroring OpenCode's generate/text endpoint. */
async function handleRawGenerate(req, res) {
  let body;
  try {
    body = await readJson(req);
  } catch (err) {
    return sendError(res, 400, `Invalid JSON body: ${err.message}`);
  }
  if (!body.prompt) return sendError(res, 400, '`prompt` is required.');
  try {
    const upstream = await opencodeFetch('/api/experimental/generate/text', {
      method: 'POST',
      body: JSON.stringify(body),
    });
    const data = await upstream.json().catch(() => ({}));
    const status = Number.isInteger(data?.status) && data.status >= 400 ? data.status : upstream.status;
    if (data?.retryAfterMs) res.setHeader('Retry-After', String(Math.ceil(data.retryAfterMs / 1000)));
    sendJson(res, status, data);
  } catch (err) {
    sendError(res, 502, `Could not reach the OpenCode server: ${err.message}`, 'api_error');
  }
}

/** Transparent proxy to the whole OpenCode HTTP API, with auth handled. */
async function handleOpencodeProxy(req, res, url) {
  const targetPath = url.pathname.replace(/^\/opencode/, '') + url.search;
  try {
    const raw = await readBody(req);
    const upstream = await opencodeFetch(targetPath, {
      method: req.method,
      body: raw.length ? raw : undefined,
      headers: { 'Content-Type': req.headers['content-type'] || 'application/json' },
    });
    res.writeHead(upstream.status, {
      'Content-Type': upstream.headers.get('content-type') || 'application/json',
    });
    const buf = Buffer.from(await upstream.arrayBuffer());
    res.end(buf);
  } catch (err) {
    sendError(res, 502, `Could not reach the OpenCode server: ${err.message}`, 'api_error');
  }
}

// ---------------------------------------------------------------------------
// HTTP server
// ---------------------------------------------------------------------------
const server = http.createServer(async (req, res) => {
  cors(res);
  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    return res.end();
  }

  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const path = url.pathname;

  try {
    if (path === '/health' && req.method === 'GET') {
      return sendJson(res, 200, {
        status: 'ok',
        opencode: { url: opencodeUrl, managed: Boolean(opencodeChild) },
      });
    }

    // Static WebUI. The page itself needs no auth; its API calls carry the key.
    const isApiPath =
      path.startsWith('/v1/') || path.startsWith('/api/') || path.startsWith('/opencode/') || path === '/health';
    if (!isApiPath && (req.method === 'GET' || req.method === 'HEAD')) {
      if (serveStatic(res, path)) return;
    }

    if (!checkAuth(req, res)) return;

    if (path === '/v1/models' && req.method === 'GET') return await handleModels(req, res);
    if (path === '/v1/chat/completions' && req.method === 'POST') return await handleChatCompletions(req, res);
    if (path === '/api/generate' && req.method === 'POST') return await handleRawGenerate(req, res);
    if (path.startsWith('/opencode/')) return await handleOpencodeProxy(req, res, url);

    sendError(res, 404, `No route for ${req.method} ${path}.`);
  } catch (err) {
    sendError(res, 500, err.message || 'Internal error', 'api_error');
  }
});

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------
(async () => {
  try {
    if (!opencodeUrl) {
      console.log(`Starting \`opencode serve\` on ${CONFIG.opencodeHostname}:${CONFIG.opencodePort} ...`);
      await startOpencodeServer();
    }
    if (!opencodePassword) {
      console.warn('Warning: no OPENCODE_PASSWORD set; requests to the OpenCode server may fail with 401.');
    }
    const models = await primeModels();
    console.log(
      models.length
        ? `Model registry ready: ${models.length} model(s) available.`
        : 'Warning: no models available yet; the registry may still be loading.',
    );

    server.listen(CONFIG.gatewayPort, CONFIG.gatewayHost, () => {
      const base = `http://127.0.0.1:${CONFIG.gatewayPort}`;
      console.log('');
      console.log('  OpenCode API Gateway is running');
      console.log(`  Mode         : ${SERVER_MODE ? `server (listening on ${CONFIG.gatewayHost})` : 'local'}`);
      console.log(`  Gateway      : ${base}`);
      if (SERVER_MODE) {
        for (const url of lanUrls(CONFIG.gatewayPort)) console.log(`  On network   : ${url}`);
      }
      console.log(`  OpenCode     : ${opencodeUrl} (${opencodeChild ? 'managed by gateway' : 'external'})`);
      console.log(`  Auth         : ${CONFIG.apiKey ? 'API key required (Authorization: Bearer ...)' : 'none'}`);
      console.log(`  API key      : ${CONFIG.apiKey || '(anything, none required)'}`);
      console.log('');
      console.log('  Endpoints:');
      console.log(`    GET  ${base}/                    (WebUI - testing ke liye)`);
      console.log(`    GET  ${base}/health`);
      console.log(`    GET  ${base}/v1/models`);
      console.log(`    POST ${base}/v1/chat/completions   (OpenAI-compatible)`);
      console.log(`    POST ${base}/api/generate          (raw: {prompt, model})`);
      console.log(`    ANY  ${base}/opencode/*            (full OpenCode API proxy)`);
      console.log('');
      console.log('  Point any IDE / tool at the gateway:');
      console.log(`    Base URL: ${base}/v1`);
      console.log('');
      if (OPEN_BROWSER) openBrowser(base);
    });
  } catch (err) {
    console.error(`Failed to start: ${err.message}`);
    stopOpencodeServer();
    process.exit(1);
  }
})();

function shutdown() {
  console.log('\nShutting down ...');
  server.close();
  stopOpencodeServer();
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
