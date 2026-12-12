import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { WebSocket } from 'ws';
import { createApp } from '../src/app.ts';
import { WireTapStore } from '../src/db.ts';
import { signStripeStyleHmac, signWebhookHmac } from '../src/hmac.ts';
import { analyzeSchemaDiff } from '../src/schemaDiff.ts';
import type {
  CapturedRequest,
  RequestReplay,
  RequestSnippets,
  SchemaDiffResult,
  WsEvent,
} from '../src/types.ts';
import { WireTapWsHub } from '../src/wsHub.ts';

async function startTestServer() {
  const store = new WireTapStore(':memory:');
  store.seedIfEmpty();

  let wsHub: WireTapWsHub | null = null;
  const app = createApp({
    store,
    getWsHub: () => wsHub,
  });

  const server = http.createServer(app);
  wsHub = new WireTapWsHub(server);

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });

  const addr = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const wsBaseUrl = `ws://127.0.0.1:${addr.port}`;

  return {
    store,
    wsHub,
    server,
    baseUrl,
    wsBaseUrl,
    async close() {
      await wsHub?.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      store.close();
    },
  };
}

test('Seeded data initializes realistic buckets, requests, rules, and schema presets', async () => {
  const env = await startTestServer();
  try {
    const bucketsRes = await fetch(`${env.baseUrl}/api/v1/buckets`);
    assert.equal(bucketsRes.status, 200);
    const { buckets } = (await bucketsRes.json()) as { buckets: Array<{ slug: string }> };
    assert.equal(buckets.length, 2);
    assert.deepEqual(
      buckets.map((b) => b.slug).sort(),
      ['orders-v2-migration', 'stripe-webhooks']
    );

    const stripeReqsRes = await fetch(
      `${env.baseUrl}/api/v1/buckets/stripe-webhooks/requests`
    );
    const ordersReqsRes = await fetch(
      `${env.baseUrl}/api/v1/buckets/orders-v2-migration/requests`
    );
    const stripeData = (await stripeReqsRes.json()) as { total: number };
    const ordersData = (await ordersReqsRes.json()) as { total: number };
    assert.equal(stripeData.total + ordersData.total, 6);

    const presetsRes = await fetch(`${env.baseUrl}/api/v1/schemas/presets`);
    const { presets } = (await presetsRes.json()) as { presets: Array<{ id: string }> };
    assert.ok(presets.length >= 3);
  } finally {
    await env.close();
  }
});

test('Sink capture, mock rule matching, latency measurement, HMAC verification, and WebSocket broadcast', async () => {
  const env = await startTestServer();
  const ws = new WebSocket(`${env.wsBaseUrl}/ws/buckets/stripe-webhooks`);
  const receivedEvents: WsEvent[] = [];

  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('WS connection timeout')), 4000);
      ws.on('message', (data) => {
        const parsed = JSON.parse(data.toString('utf8')) as WsEvent;
        receivedEvents.push(parsed);
        if (parsed.type === 'bucket.connected') {
          clearTimeout(timer);
          resolve();
        }
      });
      ws.on('error', reject);
    });

    // 1. Valid x-wiretap-signature hitting priority #1 checkout rule (201 + 18ms delay)
    const secret = 'whsec_wiretap_stripe_live_9f4a2c';
    const payloadObj = {
      id: 'evt_test_checkout_99',
      type: 'checkout.session.completed',
      amount: 12500,
    };
    const rawBody = JSON.stringify(payloadObj);
    const validSig = signWebhookHmac(rawBody, secret);

    const captureEventPromise = new Promise<CapturedRequest>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Missing WS request.captured event')), 4000);
      const handler = (data: WebSocket.RawData) => {
        const parsed = JSON.parse(data.toString('utf8')) as WsEvent;
        if (parsed.type === 'request.captured' && parsed.data.path === '/v1/checkout/test') {
          clearTimeout(timer);
          ws.off('message', handler);
          resolve(parsed.data);
        }
      };
      ws.on('message', handler);
    });

    const res1 = await fetch(
      `${env.baseUrl}/sink/stripe-webhooks/v1/checkout/test?source=ci`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-wiretap-signature': validSig,
        },
        body: rawBody,
      }
    );

    assert.equal(res1.status, 201);
    assert.equal(res1.headers.get('x-stripe-ack'), 'processed');
    const mockJson = (await res1.json()) as {
      received: boolean;
      eventId: string;
      eventType: string;
      requestId: string;
    };
    assert.equal(mockJson.received, true);
    assert.equal(mockJson.eventId, 'evt_test_checkout_99');
    assert.equal(mockJson.eventType, 'checkout.session.completed');

    const capturedWs = await captureEventPromise;
    assert.equal(capturedWs.hmacStatus, 'VERIFIED');
    assert.equal(capturedWs.hmacHeaderUsed, 'x-wiretap-signature');
    assert.equal(capturedWs.isValidJson, true);
    assert.equal(capturedWs.byteSize, Buffer.byteLength(rawBody));
    assert.ok(
      capturedWs.processingLatencyMs >= 12,
      `Expected latency >= 12ms due to 18ms mock rule delay, got ${capturedWs.processingLatencyMs}`
    );
    assert.deepEqual(capturedWs.query, { source: 'ci' });

    // 2. Stripe-style signature verification + 429 rate-limit rule (115ms delay)
    const stripeBody = JSON.stringify({ id: 'evt_pi_fail', type: 'payment_intent.payment_failed' });
    const stripeSig = signStripeStyleHmac(stripeBody, secret, 1765549000);
    const res2 = await fetch(
      `${env.baseUrl}/sink/stripe-webhooks/v1/payment_intents/fail`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'stripe-signature': stripeSig,
        },
        body: stripeBody,
      }
    );
    assert.equal(res2.status, 429);
    assert.equal(res2.headers.get('retry-after'), '30');

    // 3. Invalid signature on /v1/payment_intents/fail -> INVALID HMAC status persisted
    const res3 = await fetch(
      `${env.baseUrl}/sink/stripe-webhooks/v1/payment_intents/fail`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-wiretap-signature': 'sha256=deadbeefdeadbeefdeadbeefdeadbeef',
        },
        body: stripeBody,
      }
    );
    assert.equal(res3.status, 429);

    // 4. Non-JSON raw payload & missing HMAC
    const res4 = await fetch(`${env.baseUrl}/sink/stripe-webhooks/plain-probe`, {
      method: 'PUT',
      headers: { 'content-type': 'text/plain' },
      body: 'not-json-plain-text',
    });
    assert.equal(res4.status, 200);

    const listRes = await fetch(
      `${env.baseUrl}/api/v1/buckets/stripe-webhooks/requests?limit=20`
    );
    const { items } = (await listRes.json()) as { items: CapturedRequest[] };

    const invalidReq = items.find(
      (i) =>
        i.path === '/v1/payment_intents/fail' && i.hmacStatus === 'INVALID'
    );
    assert.ok(invalidReq, 'Expected tampered request with INVALID hmacStatus');
    assert.ok(invalidReq.processingLatencyMs >= 95);

    const plainReq = items.find((i) => i.path === '/plain-probe');
    assert.ok(plainReq);
    assert.equal(plainReq.isValidJson, false);
    assert.equal(plainReq.rawBody, 'not-json-plain-text');
    assert.equal(plainReq.hmacStatus, 'MISSING');

    // 5. Verify snippet generation for captured request
    const detailRes = await fetch(`${env.baseUrl}/api/v1/requests/${capturedWs.id}`);
    assert.equal(detailRes.status, 200);
    const detailData = (await detailRes.json()) as { snippets: RequestSnippets };
    assert.ok(detailData.snippets.curl.includes('curl -X POST'));
    assert.ok(detailData.snippets.curl.includes('/sink/stripe-webhooks/v1/checkout/test?source=ci'));
    assert.ok(detailData.snippets.typescriptFetch.includes('await fetch('));
  } finally {
    ws.close();
    await env.close();
  }
});

test('Live HTTP replay against ephemeral target server measures latency and computes structural diff', async () => {
  const env = await startTestServer();

  // Ephemeral downstream HTTP target server
  let lastTargetMethod = '';
  let lastTargetBody = '';
  let lastReplayedHeader = '';

  const targetServer = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      lastTargetMethod = req.method ?? '';
      lastTargetBody = Buffer.concat(chunks).toString('utf8');
      lastReplayedHeader = String(req.headers['x-wiretap-replayed-from'] ?? '');

      const parsed = JSON.parse(lastTargetBody) as { id?: string; type?: string };
      res.writeHead(202, {
        'content-type': 'application/json',
        'x-target-env': 'ephemeral-staging',
      });
      res.end(
        JSON.stringify({
          received: false, // changed from mock's received: true
          eventId: parsed.id ?? null,
          eventType: 42, // type changed from string to number
          upstreamAccepted: true, // added field
        })
      );
    });
  });

  await new Promise<void>((resolve) => {
    targetServer.listen(0, '127.0.0.1', () => resolve());
  });
  const targetPort = (targetServer.address() as AddressInfo).port;
  const targetUrl = `http://127.0.0.1:${targetPort}/webhooks/receive`;

  try {
    const replayRes = await fetch(
      `${env.baseUrl}/api/v1/requests/req_stripe_checkout_01/replay`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ targetUrl }),
      }
    );

    assert.equal(replayRes.status, 200);
    const { replay } = (await replayRes.json()) as { replay: RequestReplay };

    assert.equal(lastTargetMethod, 'POST');
    assert.equal(lastReplayedHeader, 'req_stripe_checkout_01');
    assert.ok(lastTargetBody.includes('checkout.session.completed'));

    assert.equal(replay.error, null);
    assert.equal(replay.responseStatus, 202);
    assert.ok(replay.durationMs >= 0);

    // Structural diff checks (original mock status 201 vs target 202)
    assert.equal(replay.diff.statusChanged, true);
    assert.equal(replay.diff.originalStatus, 201);
    assert.equal(replay.diff.replayedStatus, 202);
    assert.equal(replay.diff.bodyMode, 'json');
    assert.equal(replay.diff.bodyIdentical, false);

    assert.ok(
      replay.diff.headerDiffs.some(
        (h) => h.key === 'x-target-env' && h.changeType === 'ADDED'
      )
    );
    assert.ok(
      replay.diff.headerDiffs.some(
        (h) => h.key === 'x-stripe-ack' && h.changeType === 'REMOVED'
      )
    );

    const jsonDiffMap = new Map(replay.diff.jsonDiffs.map((d) => [d.path, d]));
    assert.equal(jsonDiffMap.get('$.received')?.changeType, 'CHANGED');
    assert.equal(jsonDiffMap.get('$.eventType')?.changeType, 'TYPE_CHANGED');
    assert.equal(jsonDiffMap.get('$.upstreamAccepted')?.changeType, 'ADDED');
    assert.equal(jsonDiffMap.get('$.processedAt')?.changeType, 'REMOVED');

    // Verify replay persisted in history endpoint
    const historyRes = await fetch(
      `${env.baseUrl}/api/v1/requests/req_stripe_checkout_01/replays`
    );
    const { replays } = (await historyRes.json()) as { replays: RequestReplay[] };
    assert.equal(replays.length, 1);
    assert.equal(replays[0].id, replay.id);
  } finally {
    await new Promise<void>((resolve) => targetServer.close(() => resolve()));
    await env.close();
  }
});

test('Recursive JSON Schema diff detects BREAKING, WARNING, and NON_BREAKING changes across schemas and raw payloads', async () => {
  // 1. Explicit schema comparison (response direction)
  const baselineSchema = {
    type: 'object',
    required: ['created_at', 'event_source', 'data'],
    properties: {
      created_at: { type: 'string', format: 'date-time' },
      event_source: { type: 'string', enum: ['billing'] },
      data: {
        type: 'object',
        required: ['subtotal', 'customer_email', 'tax_percent', 'status', 'items'],
        properties: {
          subtotal: { type: 'integer' },
          customer_email: { type: 'string', format: 'email' },
          tax_percent: { type: 'number' },
          status: { type: 'string', enum: ['draft', 'open', 'paid'] },
          items: {
            type: 'array',
            items: {
              type: 'object',
              required: ['sku', 'amount'],
              properties: {
                sku: { type: 'string' },
                amount: { type: 'integer' },
              },
            },
          },
        },
      },
    },
  };

  const candidateSchema = {
    type: 'object',
    required: ['created_at', 'event_source', 'data'],
    properties: {
      created_at: { type: 'string', format: 'date' }, // WARNING: FORMAT_CHANGED
      event_source: { type: 'string', enum: ['billing', 'checkout'] }, // NON_BREAKING: ENUM_WIDENED
      data: {
        type: 'object',
        required: ['subtotal', 'customer_email', 'items'], // status became optional -> BREAKING
        properties: {
          subtotal: { type: 'number' }, // WARNING: TYPE_WIDENED (integer -> number)
          customer_email: { type: ['string', 'null'], format: 'email' }, // BREAKING: BECAME_NULLABLE
          // tax_percent removed -> BREAKING: PROPERTY_REMOVED
          status: { type: 'string', enum: ['open', 'paid'] }, // BREAKING: ENUM_NARROWED & REQUIRED_TO_OPTIONAL
          trace_id: { type: 'string' }, // NON_BREAKING: OPTIONAL_PROPERTY_ADDED
          items: {
            type: 'array',
            items: {
              type: 'object',
              required: ['sku', 'amount'],
              properties: {
                sku: { type: 'string' },
                amount: { type: 'string' }, // BREAKING: TYPE_CHANGED_INCOMPATIBLE at $.data.items[*].amount
              },
            },
          },
        },
      },
    },
  };

  const result = analyzeSchemaDiff({
    baseline: baselineSchema,
    candidate: candidateSchema,
    mode: 'schema',
    direction: 'response',
  });

  assert.equal(result.verdict, 'BREAKING_CHANGES_DETECTED');
  const byPathRule = new Map(
    result.changes.map((c) => [`${c.path}::${c.ruleCode}`, c])
  );

  assert.equal(
    byPathRule.get('$.data.tax_percent::PROPERTY_REMOVED')?.severity,
    'BREAKING'
  );
  assert.equal(
    byPathRule.get('$.data.items[*].amount::TYPE_CHANGED_INCOMPATIBLE')?.severity,
    'BREAKING'
  );
  assert.equal(
    byPathRule.get('$.data.customer_email::BECAME_NULLABLE')?.severity,
    'BREAKING'
  );
  assert.equal(
    byPathRule.get('$.data.status::REQUIRED_TO_OPTIONAL')?.severity,
    'BREAKING'
  );
  assert.equal(
    byPathRule.get('$.data.status::ENUM_NARROWED')?.severity,
    'BREAKING'
  );
  assert.equal(
    byPathRule.get('$.data.subtotal::TYPE_WIDENED')?.severity,
    'WARNING'
  );
  assert.equal(
    byPathRule.get('$.created_at::FORMAT_CHANGED')?.severity,
    'WARNING'
  );
  assert.equal(
    byPathRule.get('$.data.trace_id::OPTIONAL_PROPERTY_ADDED')?.severity,
    'NON_BREAKING'
  );
  assert.equal(
    byPathRule.get('$.event_source::ENUM_WIDENED')?.severity,
    'NON_BREAKING'
  );

  // 2. Request direction check: optional -> required is BREAKING, required -> optional is NON_BREAKING
  const reqDirectionResult = analyzeSchemaDiff({
    baseline: {
      type: 'object',
      required: ['id'],
      properties: {
        id: { type: 'string' },
        region: { type: 'string' },
      },
    },
    candidate: {
      type: 'object',
      required: ['region'],
      properties: {
        id: { type: 'string' },
        region: { type: 'string' },
      },
    },
    mode: 'schema',
    direction: 'request',
  });

  assert.equal(reqDirectionResult.verdict, 'BREAKING_CHANGES_DETECTED');
  const idRule = reqDirectionResult.changes.find((c) => c.path === '$.id');
  const regionRule = reqDirectionResult.changes.find((c) => c.path === '$.region');
  assert.equal(idRule?.ruleCode, 'REQUIRED_TO_OPTIONAL');
  assert.equal(idRule?.severity, 'NON_BREAKING');
  assert.equal(regionRule?.ruleCode, 'OPTIONAL_TO_REQUIRED');
  assert.equal(regionRule?.severity, 'BREAKING');

  // 3. Raw JSON payload inference via HTTP endpoint + COMPATIBLE check
  const env = await startTestServer();
  try {
    const payloadDiffRes = await fetch(`${env.baseUrl}/api/v1/schemas/diff`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        mode: 'auto',
        direction: 'response',
        baseline: JSON.stringify({
          id: '550e8400-e29b-41d4-a716-446655440000',
          items: [{ sku: 'A', amount: 100 }],
        }),
        candidate: JSON.stringify({
          id: '550e8400-e29b-41d4-a716-446655440000',
          items: [{ sku: 'A', amount: '100.00' }],
        }),
      }),
    });
    assert.equal(payloadDiffRes.status, 200);
    const { result: payloadDiff } = (await payloadDiffRes.json()) as {
      result: SchemaDiffResult;
    };
    assert.equal(payloadDiff.resolvedMode.baseline, 'payload');
    assert.equal(payloadDiff.resolvedMode.candidate, 'payload');
    assert.equal(payloadDiff.verdict, 'BREAKING_CHANGES_DETECTED');
    assert.ok(
      payloadDiff.changes.some(
        (c) => c.path === '$.items[*].amount' && c.severity === 'BREAKING'
      )
    );

    const compatRes = await fetch(`${env.baseUrl}/api/v1/schemas/diff`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        mode: 'schema',
        direction: 'response',
        baseline: {
          type: 'object',
          required: ['id'],
          properties: {
            id: { type: 'string' },
            count: { type: 'integer' },
          },
        },
        candidate: {
          type: 'object',
          required: ['id'],
          properties: {
            id: { type: 'string' },
            count: { type: 'number' },
            note: { type: 'string' },
          },
        },
      }),
    });
    assert.equal(compatRes.status, 200);
    const { result: compatDiff } = (await compatRes.json()) as {
      result: SchemaDiffResult;
    };
    assert.equal(compatDiff.verdict, 'COMPATIBLE');
    assert.equal(compatDiff.summary.breaking, 0);
    assert.equal(compatDiff.summary.warning, 1);
    assert.equal(compatDiff.summary.nonBreaking, 1);

    // Malformed JSON returns clean 400
    const badJsonRes = await fetch(`${env.baseUrl}/api/v1/schemas/diff`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        mode: 'auto',
        baseline: '{broken json',
        candidate: '{}',
      }),
    });
    assert.equal(badJsonRes.status, 400);
  } finally {
    await env.close();
  }
});

test('Bucket and Mock Rule CRUD integrates cleanly with DELETE and PATCH sink traffic', async () => {
  const env = await startTestServer();
  try {
    const createBucketRes = await fetch(`${env.baseUrl}/api/v1/buckets`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        slug: 'ci-ephemeral',
        name: 'CI Ephemeral Sink',
        description: 'Temporary test bucket',
        signingSecret: null,
      }),
    });
    assert.equal(createBucketRes.status, 201);

    const createRuleRes = await fetch(
      `${env.baseUrl}/api/v1/buckets/ci-ephemeral/rules`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          name: 'Delete Resource 202',
          enabled: true,
          priority: 1,
          method: 'DELETE',
          pathPattern: '/resources/*',
          statusCode: 202,
          delayMs: 0,
          headers: { 'x-deleted-handler': 'mock' },
          responseTemplate: '{"deleted":true,"path":"{{request.path}}"}',
        }),
      }
    );
    assert.equal(createRuleRes.status, 201);
    const { rule } = (await createRuleRes.json()) as { rule: { id: string } };

    const delSinkRes = await fetch(
      `${env.baseUrl}/sink/ci-ephemeral/resources/item_99`,
      { method: 'DELETE' }
    );
    assert.equal(delSinkRes.status, 202);
    assert.equal(delSinkRes.headers.get('x-deleted-handler'), 'mock');
    const delBody = (await delSinkRes.json()) as { deleted: boolean; path: string };
    assert.equal(delBody.deleted, true);
    assert.equal(delBody.path, '/resources/item_99');

    // Disable rule and verify fallback 200 responder runs
    const patchRuleRes = await fetch(`${env.baseUrl}/api/v1/rules/${rule.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: false }),
    });
    assert.equal(patchRuleRes.status, 200);

    const fallbackRes = await fetch(
      `${env.baseUrl}/sink/ci-ephemeral/resources/item_99`,
      { method: 'DELETE' }
    );
    assert.equal(fallbackRes.status, 200);
    const fallbackJson = (await fallbackRes.json()) as { captured: boolean };
    assert.equal(fallbackJson.captured, true);
  } finally {
    await env.close();
  }
});
