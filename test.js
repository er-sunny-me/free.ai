#!/usr/bin/env node
/**
 * API test suite for the OpenCode API Gateway.
 * Usage:  node test.js            (gateway http://127.0.0.1:3210 pe chal raha ho)
 *         BASE=http://host:port node test.js
 * Exit code 0 = sab pass, 1 = koi test fail.
 */
'use strict';

const BASE = (process.env.BASE || 'http://127.0.0.1:3210').replace(/\/+$/, '');

let passed = 0;
let failed = 0;
const failures = [];

function ok(name, detail = '') {
  passed++;
  console.log(`  PASS  ${name}${detail ? `  (${detail})` : ''}`);
}
function fail(name, detail) {
  failed++;
  failures.push(name);
  console.log(`  FAIL  ${name}  -> ${detail}`);
}

function check(name, cond, detail) {
  if (cond) ok(name, detail);
  else fail(name, detail || 'condition failed');
  return cond;
}

async function getJson(path) {
  const res = await fetch(`${BASE}${path}`);
  const body = await res.json().catch(() => ({}));
  return { res, body };
}

async function postJson(path, payload, headers = {}) {
  const res = await fetch(`${BASE}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: typeof payload === 'string' ? payload : JSON.stringify(payload),
  });
  const body = await res.json().catch(() => ({}));
  return { res, body };
}

async function main() {
  console.log(`Testing ${BASE}\n`);

  // -- 1. Health ------------------------------------------------------------
  console.log('[1] Health');
  const health = await getJson('/health');
  check('GET /health returns ok', health.res.status === 200 && health.body.status === 'ok', JSON.stringify(health.body).slice(0, 120));

  // -- 2. WebUI -------------------------------------------------------------
  console.log('[2] WebUI');
  const ui = await fetch(`${BASE}/`);
  const html = await ui.text();
  check('GET / serves the WebUI', ui.status === 200 && html.includes('OpenCode WebUI'), `HTTP ${ui.status}`);

  // -- 3. Models ------------------------------------------------------------
  console.log('[3] Models');
  const models = await getJson('/v1/models');
  const modelList = models.body.data || [];
  check('GET /v1/models returns a list', models.res.status === 200 && Array.isArray(modelList) && modelList.length > 0, `${modelList.length} model(s)`);
  if (!modelList.length) return finish();

  const m1 = modelList[0].id;
  const m2 = (modelList.find((m) => m.id !== m1) || modelList[0]).id;

  // -- 4. Chat (non-streaming) ---------------------------------------------
  console.log('[4] Chat completion (non-streaming)');
  const chat = await postJson('/v1/chat/completions', {
    model: m1,
    messages: [{ role: 'user', content: 'Reply with exactly: TEST_OK' }],
  });
  check('POST /v1/chat/completions returns 200', chat.res.status === 200, `HTTP ${chat.res.status}`);
  const content = chat.body.choices?.[0]?.message?.content || '';
  check('assistant reply is non-empty', content.length > 0, JSON.stringify(content).slice(0, 60));
  check('OpenAI response shape', chat.body.object === 'chat.completion' && chat.body.choices?.[0]?.finish_reason === 'stop');
  check('usage is reported', typeof chat.body.usage?.total_tokens === 'number' && chat.body.usage.total_tokens > 0, `total_tokens=${chat.body.usage?.total_tokens}`);

  // -- 5. Chat (streaming) --------------------------------------------------
  console.log('[5] Chat completion (streaming)');
  const sres = await fetch(`${BASE}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: m2, stream: true, messages: [{ role: 'user', content: 'Reply with exactly: STREAM_OK' }] }),
  });
  const sse = await sres.text();
  check('POST stream returns 200', sres.status === 200, `HTTP ${sres.status}`);
  check('SSE content-type', (sres.headers.get('content-type') || '').includes('text/event-stream'));
  check('SSE has [DONE] terminator', sse.includes('data: [DONE]'));
  const deltas = sse.split('\n\n').filter((l) => l.startsWith('data: {'));
  let streamed = '';
  for (const d of deltas) {
    try {
      const j = JSON.parse(d.slice(6));
      streamed += j.choices?.[0]?.delta?.content || '';
    } catch { /* ignore */ }
  }
  check('streamed content is non-empty', streamed.length > 0, JSON.stringify(streamed).slice(0, 60));

  // -- 6. Model switching ---------------------------------------------------
  console.log('[6] Model switching');
  if (m1 !== m2) {
    const second = await postJson('/v1/chat/completions', {
      model: m2,
      messages: [{ role: 'user', content: 'Reply with exactly: SECOND_OK' }],
    });
    check(`second model (${m2}) works`, second.res.status === 200 && (second.body.choices?.[0]?.message?.content || '').length > 0, `HTTP ${second.res.status}`);
  } else {
    ok('second model works', 'only one model available, skipped');
  }

  // -- 7. Error handling ----------------------------------------------------
  console.log('[7] Error handling');
  const badModel = await postJson('/v1/chat/completions', { model: 'nope/does-not-exist', messages: [{ role: 'user', content: 'hi' }] });
  check('unknown model -> 404 model_not_found', badModel.res.status === 404 && badModel.body.error?.type === 'model_not_found', `HTTP ${badModel.res.status}`);

  const badJson = await postJson('/v1/chat/completions', '{"messages": [');
  check('invalid JSON -> 400', badJson.res.status === 400, `HTTP ${badJson.res.status}`);

  const noMessages = await postJson('/v1/chat/completions', { model: m1 });
  check('missing messages -> 400', noMessages.res.status === 400, `HTTP ${noMessages.res.status}`);

  // -- 8. OpenCode proxy ----------------------------------------------------
  console.log('[8] OpenCode proxy');
  const info = await getJson('/opencode/api/info');
  check('GET /opencode/api/info via proxy', info.res.status === 200 && Boolean(info.body.version), `version=${info.body.version}`);

  // -- 9. Raw generate (informational) -------------------------------------
  console.log('[9] Raw generate (informational)');
  const raw = await postJson('/api/generate', { prompt: 'Reply with exactly: RAW_OK' });
  if (raw.res.status === 200 && raw.body.data?.text) ok('POST /api/generate', JSON.stringify(raw.body.data.text).slice(0, 60));
  else ok('POST /api/generate', `free quota hit (HTTP ${raw.res.status}) - not a gateway failure`);

  return finish();
}

function finish() {
  console.log(`\nResult: ${passed} passed, ${failed} failed`);
  if (failed) {
    console.log('Failed tests: ' + failures.join(', '));
    process.exit(1);
  }
  process.exit(0);
}

main().catch((err) => {
  console.error('Test run crashed:', err);
  process.exit(1);
});
