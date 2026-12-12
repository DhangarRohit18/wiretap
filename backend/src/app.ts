import crypto from 'node:crypto';
import cors from 'cors';
import express from 'express';
import type { Request, Response } from 'express';
import { z } from 'zod';
import type { WireTapStore } from './db.ts';
import { verifyWebhookHmac } from './hmac.ts';
import { executeMockResponder } from './mockEngine.ts';
import { executeLiveReplay } from './replayEngine.ts';
import { analyzeSchemaDiff } from './schemaDiff.ts';
import { generateRequestSnippets } from './snippets.ts';
import type { WireTapWsHub } from './wsHub.ts';

export interface CreateAppOptions {
  store: WireTapStore;
  getWsHub?: () => WireTapWsHub | null;
}

const createBucketSchema = z.object({
  slug: z
    .string()
    .trim()
    .min(2)
    .max(64)
    .regex(/^[a-z0-9-]+$/, 'Slug may only contain lowercase letters, numbers, and hyphens'),
  name: z.string().trim().min(1).max(120),
  description: z.string().max(500).optional(),
  signingSecret: z.string().max(256).nullable().optional(),
});

const updateBucketSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  description: z.string().max(500).optional(),
  signingSecret: z.string().max(256).nullable().optional(),
});

const createRuleSchema = z.object({
  name: z.string().trim().min(1).max(120),
  enabled: z.boolean().optional(),
  priority: z.number().int().min(0).max(10000).optional(),
  method: z
    .enum(['ALL', 'GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'])
    .optional(),
  pathPattern: z.string().trim().min(1).max(256),
  statusCode: z.number().int().min(100).max(599).optional(),
  delayMs: z.number().int().min(0).max(10000).optional(),
  headers: z.record(z.string(), z.string()).optional(),
  responseTemplate: z.string().max(100_000),
});

const updateRuleSchema = createRuleSchema.partial();

const replaySchema = z.object({
  targetUrl: z
    .string()
    .trim()
    .url()
    .refine(
      (u) => u.startsWith('http://') || u.startsWith('https://'),
      'targetUrl must use http:// or https://'
    ),
  method: z
    .enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'])
    .optional(),
  headers: z.record(z.string(), z.string()).optional(),
  body: z.string().optional(),
  timeoutMs: z.number().int().min(100).max(60000).optional(),
});

const schemaDiffSchema = z.object({
  baseline: z.union([z.string().min(1), z.unknown()]),
  candidate: z.union([z.string().min(1), z.unknown()]),
  mode: z.enum(['auto', 'payload', 'schema']).optional(),
  direction: z.enum(['response', 'request']).optional(),
});

function flattenHeaders(headers: Request['headers']): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    if (typeof v === 'string') {
      out[k.toLowerCase()] = v;
    } else if (Array.isArray(v)) {
      out[k.toLowerCase()] = v.join(', ');
    }
  }
  return out;
}

function getRequestOrigin(req: Request): string {
  const proto = req.headers['x-forwarded-proto']
    ? String(req.headers['x-forwarded-proto']).split(',')[0].trim()
    : req.protocol || 'http';
  const host = req.headers['x-forwarded-host']
    ? String(req.headers['x-forwarded-host']).split(',')[0].trim()
    : req.get('host') || 'localhost:4000';
  return `${proto}://${host}`;
}

export function createApp(options: CreateAppOptions): express.Express {
  const { store } = options;
  const app = express();

  app.use(
    cors({
      origin: true,
      credentials: false,
    })
  );

  // ---- Programmable Webhook Sink & Traffic Capture ----
  app.use(
    '/sink/:bucketSlug',
    express.raw({ type: '*/*', limit: '5mb' }),
    async (req: Request, res: Response) => {
      const startTime = performance.now();
      const bucketSlug = req.params.bucketSlug;
      const bucket = store.getBucketBySlug(bucketSlug);

      if (!bucket) {
        res.status(404).json({
          error: 'BUCKET_NOT_FOUND',
          message: `Webhook sink bucket '${bucketSlug}' does not exist.`,
        });
        return;
      }

      const rawBuffer = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      const rawBody = rawBuffer.toString('utf8');
      const byteSize = rawBuffer.byteLength;

      let parsedJson: unknown | null = null;
      let isValidJson = false;
      if (rawBody.trim().length > 0) {
        try {
          parsedJson = JSON.parse(rawBody);
          isValidJson = true;
        } catch {
          parsedJson = null;
          isValidJson = false;
        }
      }

      const headers = flattenHeaders(req.headers);
      const hmacResult = verifyWebhookHmac(headers, rawBuffer, bucket.signingSecret);

      const requestId = `req_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
      const subpath = req.path && req.path.length > 0 ? req.path : '/';
      const query = (req.query ?? {}) as Record<string, unknown>;

      const rules = store.listMockRules(bucket.id);
      const mockOutcome = await executeMockResponder(rules, {
        requestId,
        bucketSlug: bucket.slug,
        method: req.method,
        path: subpath,
        query,
        parsedJson,
      });

      const processingLatencyMs =
        Math.round((performance.now() - startTime) * 100) / 100;

      const captured = store.insertCapturedRequest({
        id: requestId,
        bucketId: bucket.id,
        bucketSlug: bucket.slug,
        method: req.method.toUpperCase(),
        path: subpath,
        fullUrl: req.originalUrl,
        query,
        headers,
        rawBody,
        parsedJson,
        isValidJson,
        byteSize,
        hmacStatus: hmacResult.status,
        hmacHeaderUsed: hmacResult.headerUsed,
        matchedRuleId: mockOutcome.matchedRule?.id ?? null,
        matchedRuleName: mockOutcome.matchedRule?.name ?? null,
        responseStatus: mockOutcome.statusCode,
        responseHeaders: mockOutcome.headers,
        responseBody: mockOutcome.body,
        processingLatencyMs,
        sourceIp: req.ip || req.socket.remoteAddress || '127.0.0.1',
      });

      options.getWsHub?.()?.broadcast(bucket.slug, {
        type: 'request.captured',
        bucketSlug: bucket.slug,
        data: captured,
      });

      for (const [key, val] of Object.entries(mockOutcome.headers)) {
        res.setHeader(key, val);
      }
      res.status(mockOutcome.statusCode).send(mockOutcome.body);
    }
  );

  // ---- JSON Parser for Control Plane REST APIs ----
  app.use(express.json({ limit: '5mb' }));

  app.get('/api/v1/health', (_req, res) => {
    res.json({
      status: 'ok',
      service: 'wiretap-backend',
      counts: store.getCounts(),
      timestamp: new Date().toISOString(),
    });
  });

  // Built-in local demo replay target for interactive workbench testing
  app.all('/api/v1/demo-target*', (req, res) => {
    const incomingHeaders = flattenHeaders(req.headers);
    res
      .status(200)
      .setHeader('x-target-service', 'orders-consumer-staging')
      .setHeader('x-processed-by', 'wiretap-demo-target')
      .json({
        ok: true,
        targetService: 'orders-consumer-staging',
        replayedMethod: req.method,
        replayedPath: req.path,
        replayedFromId: incomingHeaders['x-wiretap-replayed-from'] ?? null,
        bodyEcho: req.body ?? null,
        verifiedAt: new Date().toISOString(),
      });
  });

  // ---- Buckets ----
  app.get('/api/v1/buckets', (_req, res) => {
    res.json({ buckets: store.listBuckets() });
  });

  app.post('/api/v1/buckets', (req, res) => {
    const parsed = createBucketSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: 'VALIDATION_ERROR',
        details: parsed.error.flatten(),
      });
      return;
    }

    const existing = store.getBucketBySlug(parsed.data.slug);
    if (existing) {
      res.status(409).json({
        error: 'BUCKET_EXISTS',
        message: `Bucket slug '${parsed.data.slug}' already exists.`,
      });
      return;
    }

    const bucket = store.createBucket(parsed.data);
    res.status(201).json({ bucket });
  });

  app.get('/api/v1/buckets/:slug', (req, res) => {
    const bucket = store.getBucketBySlug(req.params.slug);
    if (!bucket) {
      res.status(404).json({ error: 'BUCKET_NOT_FOUND' });
      return;
    }
    res.json({ bucket });
  });

  app.patch('/api/v1/buckets/:slug', (req, res) => {
    const parsed = updateBucketSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'VALIDATION_ERROR', details: parsed.error.flatten() });
      return;
    }
    const updated = store.updateBucket(req.params.slug, parsed.data);
    if (!updated) {
      res.status(404).json({ error: 'BUCKET_NOT_FOUND' });
      return;
    }
    res.json({ bucket: updated });
  });

  app.delete('/api/v1/buckets/:slug', (req, res) => {
    const deleted = store.deleteBucket(req.params.slug);
    if (!deleted) {
      res.status(404).json({ error: 'BUCKET_NOT_FOUND' });
      return;
    }
    res.json({ deleted: true });
  });

  // ---- Captured Requests ----
  app.get('/api/v1/buckets/:slug/requests', (req, res) => {
    const bucket = store.getBucketBySlug(req.params.slug);
    if (!bucket) {
      res.status(404).json({ error: 'BUCKET_NOT_FOUND' });
      return;
    }
    const limit = req.query.limit ? Number(req.query.limit) : 100;
    const offset = req.query.offset ? Number(req.query.offset) : 0;
    const result = store.listCapturedRequests(bucket.id, {
      method: typeof req.query.method === 'string' ? req.query.method : undefined,
      search: typeof req.query.search === 'string' ? req.query.search : undefined,
      hmacStatus:
        typeof req.query.hmacStatus === 'string' ? req.query.hmacStatus : undefined,
      limit: Number.isFinite(limit) ? limit : 100,
      offset: Number.isFinite(offset) ? offset : 0,
    });
    res.json(result);
  });

  app.delete('/api/v1/buckets/:slug/requests', (req, res) => {
    const bucket = store.getBucketBySlug(req.params.slug);
    if (!bucket) {
      res.status(404).json({ error: 'BUCKET_NOT_FOUND' });
      return;
    }
    const deleted = store.clearCapturedRequests(bucket.id);
    res.json({ deleted });
  });

  app.get('/api/v1/requests/:id', (req, res) => {
    const captured = store.getCapturedRequestById(req.params.id);
    if (!captured) {
      res.status(404).json({ error: 'REQUEST_NOT_FOUND' });
      return;
    }
    const replays = store.listReplaysForRequest(captured.id);
    const snippets = generateRequestSnippets(captured, getRequestOrigin(req));
    res.json({ request: captured, replays, snippets });
  });

  app.get('/api/v1/requests/:id/replays', (req, res) => {
    const captured = store.getCapturedRequestById(req.params.id);
    if (!captured) {
      res.status(404).json({ error: 'REQUEST_NOT_FOUND' });
      return;
    }
    res.json({ replays: store.listReplaysForRequest(captured.id) });
  });

  app.post('/api/v1/requests/:id/replay', async (req, res) => {
    const captured = store.getCapturedRequestById(req.params.id);
    if (!captured) {
      res.status(404).json({ error: 'REQUEST_NOT_FOUND' });
      return;
    }

    const parsed = replaySchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'VALIDATION_ERROR', details: parsed.error.flatten() });
      return;
    }

    const outcome = await executeLiveReplay({
      capturedRequest: captured,
      targetUrl: parsed.data.targetUrl,
      methodOverride: parsed.data.method,
      headersOverride: parsed.data.headers,
      bodyOverride: parsed.data.body,
      timeoutMs: parsed.data.timeoutMs,
    });

    const replay = store.insertReplay({
      requestId: captured.id,
      targetUrl: parsed.data.targetUrl,
      method: outcome.method,
      requestHeaders: outcome.requestHeaders,
      requestBody: outcome.requestBody,
      responseStatus: outcome.responseStatus,
      responseHeaders: outcome.responseHeaders,
      responseBody: outcome.responseBody,
      durationMs: outcome.durationMs,
      error: outcome.error,
      diff: outcome.diff,
    });

    options.getWsHub?.()?.broadcast(captured.bucketSlug, {
      type: 'request.replayed',
      bucketSlug: captured.bucketSlug,
      data: replay,
    });

    res.json({ replay });
  });

  // ---- Mock Rules ----
  app.get('/api/v1/buckets/:slug/rules', (req, res) => {
    const bucket = store.getBucketBySlug(req.params.slug);
    if (!bucket) {
      res.status(404).json({ error: 'BUCKET_NOT_FOUND' });
      return;
    }
    res.json({ rules: store.listMockRules(bucket.id) });
  });

  app.post('/api/v1/buckets/:slug/rules', (req, res) => {
    const bucket = store.getBucketBySlug(req.params.slug);
    if (!bucket) {
      res.status(404).json({ error: 'BUCKET_NOT_FOUND' });
      return;
    }
    const parsed = createRuleSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'VALIDATION_ERROR', details: parsed.error.flatten() });
      return;
    }
    const rule = store.createMockRule({
      bucketId: bucket.id,
      ...parsed.data,
    });
    res.status(201).json({ rule });
  });

  app.patch('/api/v1/rules/:ruleId', (req, res) => {
    const parsed = updateRuleSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'VALIDATION_ERROR', details: parsed.error.flatten() });
      return;
    }
    const updated = store.updateMockRule(req.params.ruleId, parsed.data);
    if (!updated) {
      res.status(404).json({ error: 'RULE_NOT_FOUND' });
      return;
    }
    res.json({ rule: updated });
  });

  app.delete('/api/v1/rules/:ruleId', (req, res) => {
    const deleted = store.deleteMockRule(req.params.ruleId);
    if (!deleted) {
      res.status(404).json({ error: 'RULE_NOT_FOUND' });
      return;
    }
    res.json({ deleted: true });
  });

  // ---- Schema Diff Analyzer ----
  app.get('/api/v1/schemas/presets', (_req, res) => {
    res.json({ presets: store.listSchemaPresets() });
  });

  app.post('/api/v1/schemas/diff', (req, res) => {
    const parsed = schemaDiffSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'VALIDATION_ERROR', details: parsed.error.flatten() });
      return;
    }

    try {
      const result = analyzeSchemaDiff({
        baseline: parsed.data.baseline,
        candidate: parsed.data.candidate,
        mode: parsed.data.mode,
        direction: parsed.data.direction,
      });
      res.json({ result });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Invalid JSON payload or schema';
      res.status(400).json({
        error: 'INVALID_JSON_INPUT',
        message,
      });
    }
  });

  return app;
}
