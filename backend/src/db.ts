import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { signStripeStyleHmac, signWebhookHmac } from './hmac.ts';
import type {
  Bucket,
  CapturedRequest,
  HmacStatus,
  MockRule,
  RequestReplay,
  ResponseDiff,
  SchemaDirection,
  SchemaInputMode,
  SchemaPreset,
} from './types.ts';

function parseJsonObject(raw: unknown): Record<string, string> {
  if (typeof raw !== 'string' || !raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, string>)
      : {};
  } catch {
    return {};
  }
}

function parseJsonUnknown(raw: unknown): unknown {
  if (typeof raw !== 'string' || !raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export interface CreateBucketInput {
  slug: string;
  name: string;
  description?: string;
  signingSecret?: string | null;
}

export interface UpdateBucketInput {
  name?: string;
  description?: string;
  signingSecret?: string | null;
}

export interface CreateMockRuleInput {
  bucketId: string;
  name: string;
  enabled?: boolean;
  priority?: number;
  method?: string;
  pathPattern: string;
  statusCode?: number;
  delayMs?: number;
  headers?: Record<string, string>;
  responseTemplate: string;
}

export interface UpdateMockRuleInput {
  name?: string;
  enabled?: boolean;
  priority?: number;
  method?: string;
  pathPattern?: string;
  statusCode?: number;
  delayMs?: number;
  headers?: Record<string, string>;
  responseTemplate?: string;
}

export interface InsertCapturedRequestInput {
  id?: string;
  bucketId: string;
  bucketSlug: string;
  method: string;
  path: string;
  fullUrl: string;
  query: Record<string, unknown>;
  headers: Record<string, string>;
  rawBody: string;
  parsedJson: unknown | null;
  isValidJson: boolean;
  byteSize: number;
  hmacStatus: HmacStatus;
  hmacHeaderUsed: string | null;
  matchedRuleId: string | null;
  matchedRuleName: string | null;
  responseStatus: number;
  responseHeaders: Record<string, string>;
  responseBody: string;
  processingLatencyMs: number;
  sourceIp: string;
  createdAt?: string;
}

export interface InsertReplayInput {
  id?: string;
  requestId: string;
  targetUrl: string;
  method: string;
  requestHeaders: Record<string, string>;
  requestBody: string;
  responseStatus: number | null;
  responseHeaders: Record<string, string>;
  responseBody: string;
  durationMs: number;
  error: string | null;
  diff: ResponseDiff;
  createdAt?: string;
}

export interface ListRequestsFilter {
  method?: string;
  search?: string;
  hmacStatus?: string;
  limit?: number;
  offset?: number;
}

export class WireTapStore {
  public readonly db: DatabaseSync;

  constructor(dbPath: string) {
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA foreign_keys = ON;');
    if (dbPath !== ':memory:') {
      this.db.exec('PRAGMA journal_mode = WAL;');
    }
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS buckets (
        id TEXT PRIMARY KEY,
        slug TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        signing_secret TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS mock_rules (
        id TEXT PRIMARY KEY,
        bucket_id TEXT NOT NULL REFERENCES buckets(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        priority INTEGER NOT NULL DEFAULT 10,
        method TEXT NOT NULL DEFAULT 'ALL',
        path_pattern TEXT NOT NULL,
        status_code INTEGER NOT NULL DEFAULT 200,
        delay_ms INTEGER NOT NULL DEFAULT 0,
        headers_json TEXT NOT NULL DEFAULT '{}',
        response_template TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS captured_requests (
        id TEXT PRIMARY KEY,
        bucket_id TEXT NOT NULL REFERENCES buckets(id) ON DELETE CASCADE,
        bucket_slug TEXT NOT NULL,
        method TEXT NOT NULL,
        path TEXT NOT NULL,
        full_url TEXT NOT NULL,
        query_json TEXT NOT NULL DEFAULT '{}',
        headers_json TEXT NOT NULL DEFAULT '{}',
        raw_body TEXT NOT NULL DEFAULT '',
        parsed_json TEXT,
        is_valid_json INTEGER NOT NULL DEFAULT 0,
        byte_size INTEGER NOT NULL DEFAULT 0,
        hmac_status TEXT NOT NULL DEFAULT 'MISSING',
        hmac_header_used TEXT,
        matched_rule_id TEXT,
        matched_rule_name TEXT,
        response_status INTEGER NOT NULL DEFAULT 200,
        response_headers_json TEXT NOT NULL DEFAULT '{}',
        response_body TEXT NOT NULL DEFAULT '',
        processing_latency_ms REAL NOT NULL DEFAULT 0,
        source_ip TEXT NOT NULL DEFAULT '127.0.0.1',
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS replays (
        id TEXT PRIMARY KEY,
        request_id TEXT NOT NULL REFERENCES captured_requests(id) ON DELETE CASCADE,
        target_url TEXT NOT NULL,
        method TEXT NOT NULL,
        request_headers_json TEXT NOT NULL DEFAULT '{}',
        request_body TEXT NOT NULL DEFAULT '',
        response_status INTEGER,
        response_headers_json TEXT NOT NULL DEFAULT '{}',
        response_body TEXT NOT NULL DEFAULT '',
        duration_ms REAL NOT NULL DEFAULT 0,
        error TEXT,
        diff_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS schema_presets (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT NOT NULL,
        mode TEXT NOT NULL,
        direction TEXT NOT NULL,
        baseline_text TEXT NOT NULL,
        candidate_text TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_requests_bucket_created
        ON captured_requests(bucket_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_rules_bucket_priority
        ON mock_rules(bucket_id, priority ASC, created_at ASC);
      CREATE INDEX IF NOT EXISTS idx_replays_request_created
        ON replays(request_id, created_at DESC);
    `);
  }

  public close(): void {
    this.db.close();
  }

  private mapBucket(row: Record<string, unknown>): Bucket {
    return {
      id: String(row.id),
      slug: String(row.slug),
      name: String(row.name),
      description: String(row.description ?? ''),
      signingSecret: row.signing_secret === null ? null : String(row.signing_secret),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
      requestCount:
        typeof row.request_count === 'number' ? row.request_count : undefined,
      ruleCount: typeof row.rule_count === 'number' ? row.rule_count : undefined,
      lastCapturedAt:
        row.last_captured_at === undefined
          ? undefined
          : row.last_captured_at === null
            ? null
            : String(row.last_captured_at),
    };
  }

  private mapMockRule(row: Record<string, unknown>): MockRule {
    return {
      id: String(row.id),
      bucketId: String(row.bucket_id),
      name: String(row.name),
      enabled: Number(row.enabled) === 1,
      priority: Number(row.priority),
      method: String(row.method),
      pathPattern: String(row.path_pattern),
      statusCode: Number(row.status_code),
      delayMs: Number(row.delay_ms),
      headers: parseJsonObject(row.headers_json),
      responseTemplate: String(row.response_template),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  private mapCapturedRequest(row: Record<string, unknown>): CapturedRequest {
    const queryParsed = parseJsonUnknown(row.query_json);
    return {
      id: String(row.id),
      bucketId: String(row.bucket_id),
      bucketSlug: String(row.bucket_slug),
      method: String(row.method),
      path: String(row.path),
      fullUrl: String(row.full_url),
      query:
        typeof queryParsed === 'object' && queryParsed !== null && !Array.isArray(queryParsed)
          ? (queryParsed as Record<string, unknown>)
          : {},
      headers: parseJsonObject(row.headers_json),
      rawBody: String(row.raw_body ?? ''),
      parsedJson: parseJsonUnknown(row.parsed_json),
      isValidJson: Number(row.is_valid_json) === 1,
      byteSize: Number(row.byte_size),
      hmacStatus: String(row.hmac_status) as HmacStatus,
      hmacHeaderUsed:
        row.hmac_header_used === null ? null : String(row.hmac_header_used),
      matchedRuleId: row.matched_rule_id === null ? null : String(row.matched_rule_id),
      matchedRuleName:
        row.matched_rule_name === null ? null : String(row.matched_rule_name),
      responseStatus: Number(row.response_status),
      responseHeaders: parseJsonObject(row.response_headers_json),
      responseBody: String(row.response_body ?? ''),
      processingLatencyMs: Number(row.processing_latency_ms),
      sourceIp: String(row.source_ip ?? '127.0.0.1'),
      createdAt: String(row.created_at),
    };
  }

  private mapReplay(row: Record<string, unknown>): RequestReplay {
    return {
      id: String(row.id),
      requestId: String(row.request_id),
      targetUrl: String(row.target_url),
      method: String(row.method),
      requestHeaders: parseJsonObject(row.request_headers_json),
      requestBody: String(row.request_body ?? ''),
      responseStatus:
        row.response_status === null ? null : Number(row.response_status),
      responseHeaders: parseJsonObject(row.response_headers_json),
      responseBody: String(row.response_body ?? ''),
      durationMs: Number(row.duration_ms),
      error: row.error === null ? null : String(row.error),
      diff: parseJsonUnknown(row.diff_json) as ResponseDiff,
      createdAt: String(row.created_at),
    };
  }

  // ---- Buckets ----

  public listBuckets(): Bucket[] {
    const rows = this.db
      .prepare(
        `SELECT b.*,
                (SELECT COUNT(*) FROM captured_requests r WHERE r.bucket_id = b.id) AS request_count,
                (SELECT COUNT(*) FROM mock_rules m WHERE m.bucket_id = b.id) AS rule_count,
                (SELECT MAX(r.created_at) FROM captured_requests r WHERE r.bucket_id = b.id) AS last_captured_at
         FROM buckets b
         ORDER BY b.created_at ASC`
      )
      .all() as Record<string, unknown>[];
    return rows.map((r) => this.mapBucket(r));
  }

  public getBucketBySlug(slug: string): Bucket | null {
    const row = this.db
      .prepare(
        `SELECT b.*,
                (SELECT COUNT(*) FROM captured_requests r WHERE r.bucket_id = b.id) AS request_count,
                (SELECT COUNT(*) FROM mock_rules m WHERE m.bucket_id = b.id) AS rule_count,
                (SELECT MAX(r.created_at) FROM captured_requests r WHERE r.bucket_id = b.id) AS last_captured_at
         FROM buckets b WHERE b.slug = ?`
      )
      .get(slug) as Record<string, unknown> | undefined;
    return row ? this.mapBucket(row) : null;
  }

  public createBucket(input: CreateBucketInput): Bucket {
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO buckets (id, slug, name, description, signing_secret, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        input.slug,
        input.name,
        input.description ?? '',
        input.signingSecret ?? null,
        now,
        now
      );
    return this.getBucketBySlug(input.slug)!;
  }

  public updateBucket(slug: string, input: UpdateBucketInput): Bucket | null {
    const existing = this.getBucketBySlug(slug);
    if (!existing) return null;

    const now = new Date().toISOString();
    const nextName = input.name ?? existing.name;
    const nextDesc = input.description ?? existing.description;
    const nextSecret =
      input.signingSecret !== undefined ? input.signingSecret : existing.signingSecret;

    this.db
      .prepare(
        `UPDATE buckets SET name = ?, description = ?, signing_secret = ?, updated_at = ? WHERE slug = ?`
      )
      .run(nextName, nextDesc, nextSecret, now, slug);
    return this.getBucketBySlug(slug);
  }

  public deleteBucket(slug: string): boolean {
    const res = this.db.prepare(`DELETE FROM buckets WHERE slug = ?`).run(slug);
    return Number(res.changes) > 0;
  }

  // ---- Mock Rules ----

  public listMockRules(bucketId: string): MockRule[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM mock_rules WHERE bucket_id = ? ORDER BY priority ASC, created_at ASC`
      )
      .all(bucketId) as Record<string, unknown>[];
    return rows.map((r) => this.mapMockRule(r));
  }

  public getMockRuleById(ruleId: string): MockRule | null {
    const row = this.db
      .prepare(`SELECT * FROM mock_rules WHERE id = ?`)
      .get(ruleId) as Record<string, unknown> | undefined;
    return row ? this.mapMockRule(row) : null;
  }

  public createMockRule(input: CreateMockRuleInput): MockRule {
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO mock_rules (
          id, bucket_id, name, enabled, priority, method, path_pattern,
          status_code, delay_ms, headers_json, response_template, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        input.bucketId,
        input.name,
        input.enabled === false ? 0 : 1,
        input.priority ?? 10,
        (input.method ?? 'ALL').toUpperCase(),
        input.pathPattern,
        input.statusCode ?? 200,
        input.delayMs ?? 0,
        JSON.stringify(input.headers ?? {}),
        input.responseTemplate,
        now,
        now
      );
    return this.getMockRuleById(id)!;
  }

  public updateMockRule(ruleId: string, input: UpdateMockRuleInput): MockRule | null {
    const existing = this.getMockRuleById(ruleId);
    if (!existing) return null;

    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE mock_rules SET
          name = ?, enabled = ?, priority = ?, method = ?, path_pattern = ?,
          status_code = ?, delay_ms = ?, headers_json = ?, response_template = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(
        input.name ?? existing.name,
        (input.enabled ?? existing.enabled) ? 1 : 0,
        input.priority ?? existing.priority,
        (input.method ?? existing.method).toUpperCase(),
        input.pathPattern ?? existing.pathPattern,
        input.statusCode ?? existing.statusCode,
        input.delayMs ?? existing.delayMs,
        JSON.stringify(input.headers ?? existing.headers),
        input.responseTemplate ?? existing.responseTemplate,
        now,
        ruleId
      );
    return this.getMockRuleById(ruleId);
  }

  public deleteMockRule(ruleId: string): boolean {
    const res = this.db.prepare(`DELETE FROM mock_rules WHERE id = ?`).run(ruleId);
    return Number(res.changes) > 0;
  }

  // ---- Captured Requests ----

  public insertCapturedRequest(input: InsertCapturedRequestInput): CapturedRequest {
    const id = input.id ?? crypto.randomUUID();
    const createdAt = input.createdAt ?? new Date().toISOString();

    this.db
      .prepare(
        `INSERT INTO captured_requests (
          id, bucket_id, bucket_slug, method, path, full_url,
          query_json, headers_json, raw_body, parsed_json, is_valid_json, byte_size,
          hmac_status, hmac_header_used, matched_rule_id, matched_rule_name,
          response_status, response_headers_json, response_body, processing_latency_ms,
          source_ip, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        input.bucketId,
        input.bucketSlug,
        input.method.toUpperCase(),
        input.path,
        input.fullUrl,
        JSON.stringify(input.query ?? {}),
        JSON.stringify(input.headers ?? {}),
        input.rawBody,
        input.parsedJson === null || input.parsedJson === undefined
          ? null
          : JSON.stringify(input.parsedJson),
        input.isValidJson ? 1 : 0,
        input.byteSize,
        input.hmacStatus,
        input.hmacHeaderUsed,
        input.matchedRuleId,
        input.matchedRuleName,
        input.responseStatus,
        JSON.stringify(input.responseHeaders ?? {}),
        input.responseBody,
        input.processingLatencyMs,
        input.sourceIp,
        createdAt
      );

    return this.getCapturedRequestById(id)!;
  }

  public getCapturedRequestById(id: string): CapturedRequest | null {
    const row = this.db
      .prepare(`SELECT * FROM captured_requests WHERE id = ?`)
      .get(id) as Record<string, unknown> | undefined;
    return row ? this.mapCapturedRequest(row) : null;
  }

  public listCapturedRequests(
    bucketId: string,
    filter: ListRequestsFilter = {}
  ): { items: CapturedRequest[]; total: number } {
    const clauses: string[] = ['bucket_id = ?'];
    const params: (string | number)[] = [bucketId];

    if (filter.method && filter.method.toUpperCase() !== 'ALL') {
      clauses.push('method = ?');
      params.push(filter.method.toUpperCase());
    }
    if (filter.hmacStatus && filter.hmacStatus.toUpperCase() !== 'ALL') {
      clauses.push('hmac_status = ?');
      params.push(filter.hmacStatus.toUpperCase());
    }
    if (filter.search && filter.search.trim() !== '') {
      const q = `%${filter.search.trim().toLowerCase()}%`;
      clauses.push(
        '(LOWER(path) LIKE ? OR LOWER(raw_body) LIKE ? OR LOWER(id) LIKE ? OR LOWER(headers_json) LIKE ?)'
      );
      params.push(q, q, q, q);
    }

    const where = clauses.join(' AND ');
    const countRow = this.db
      .prepare(`SELECT COUNT(*) AS cnt FROM captured_requests WHERE ${where}`)
      .get(...params) as Record<string, unknown>;
    const total = Number(countRow?.cnt ?? 0);

    const limit = Math.min(Math.max(filter.limit ?? 100, 1), 500);
    const offset = Math.max(filter.offset ?? 0, 0);

    const rows = this.db
      .prepare(
        `SELECT * FROM captured_requests WHERE ${where}
         ORDER BY created_at DESC
         LIMIT ? OFFSET ?`
      )
      .all(...params, limit, offset) as Record<string, unknown>[];

    return {
      items: rows.map((r) => this.mapCapturedRequest(r)),
      total,
    };
  }

  public clearCapturedRequests(bucketId: string): number {
    const res = this.db
      .prepare(`DELETE FROM captured_requests WHERE bucket_id = ?`)
      .run(bucketId);
    return Number(res.changes);
  }

  // ---- Replays ----

  public insertReplay(input: InsertReplayInput): RequestReplay {
    const id = input.id ?? crypto.randomUUID();
    const createdAt = input.createdAt ?? new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO replays (
          id, request_id, target_url, method, request_headers_json, request_body,
          response_status, response_headers_json, response_body, duration_ms, error,
          diff_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        input.requestId,
        input.targetUrl,
        input.method,
        JSON.stringify(input.requestHeaders),
        input.requestBody,
        input.responseStatus,
        JSON.stringify(input.responseHeaders),
        input.responseBody,
        input.durationMs,
        input.error,
        JSON.stringify(input.diff),
        createdAt
      );

    const row = this.db
      .prepare(`SELECT * FROM replays WHERE id = ?`)
      .get(id) as Record<string, unknown>;
    return this.mapReplay(row);
  }

  public listReplaysForRequest(requestId: string): RequestReplay[] {
    const rows = this.db
      .prepare(`SELECT * FROM replays WHERE request_id = ? ORDER BY created_at DESC`)
      .all(requestId) as Record<string, unknown>[];
    return rows.map((r) => this.mapReplay(r));
  }

  // ---- Schema Presets ----

  public listSchemaPresets(): SchemaPreset[] {
    const rows = this.db
      .prepare(`SELECT * FROM schema_presets ORDER BY created_at ASC`)
      .all() as Record<string, unknown>[];
    return rows.map((row) => ({
      id: String(row.id),
      name: String(row.name),
      description: String(row.description),
      mode: String(row.mode) as SchemaInputMode,
      direction: String(row.direction) as SchemaDirection,
      baselineText: String(row.baseline_text),
      candidateText: String(row.candidate_text),
      createdAt: String(row.created_at),
    }));
  }

  public getCounts(): { buckets: number; requests: number; rules: number; replays: number } {
    const b = this.db.prepare(`SELECT COUNT(*) AS c FROM buckets`).get() as Record<string, unknown>;
    const r = this.db.prepare(`SELECT COUNT(*) AS c FROM captured_requests`).get() as Record<string, unknown>;
    const m = this.db.prepare(`SELECT COUNT(*) AS c FROM mock_rules`).get() as Record<string, unknown>;
    const p = this.db.prepare(`SELECT COUNT(*) AS c FROM replays`).get() as Record<string, unknown>;
    return {
      buckets: Number(b.c ?? 0),
      requests: Number(r.c ?? 0),
      rules: Number(m.c ?? 0),
      replays: Number(p.c ?? 0),
    };
  }

  // ---- Seeding ----

  public seedIfEmpty(): void {
    const existing = this.db.prepare(`SELECT COUNT(*) AS cnt FROM buckets`).get() as Record<
      string,
      unknown
    >;
    if (Number(existing.cnt ?? 0) > 0) {
      return;
    }

    const baseTime = Date.now() - 1000 * 60 * 35;
    const ts = (offsetMinutes: number) =>
      new Date(baseTime + offsetMinutes * 60 * 1000).toISOString();

    const stripeSecret = 'whsec_wiretap_stripe_live_9f4a2c';
    const ordersSecret = 'whsec_orders_v2_8b1e7d';

    const stripeBucket = this.createBucket({
      slug: 'stripe-webhooks',
      name: 'Stripe Billing Webhooks',
      description:
        'Payment intent, invoice, and checkout webhook sink with deterministic mock responses.',
      signingSecret: stripeSecret,
    });

    const ordersBucket = this.createBucket({
      slug: 'orders-v2-migration',
      name: 'Orders API v2 Migration',
      description:
        'Staging REST & webhook sink validating v1 -> v2 checkout payload compatibility.',
      signingSecret: ordersSecret,
    });

    // Seed mock rules
    const ruleCheckoutCreated = this.createMockRule({
      bucketId: stripeBucket.id,
      name: 'Checkout Session Created Ack',
      enabled: true,
      priority: 1,
      method: 'POST',
      pathPattern: '/v1/checkout/*',
      statusCode: 201,
      delayMs: 18,
      headers: {
        'content-type': 'application/json',
        'x-stripe-ack': 'processed',
      },
      responseTemplate: JSON.stringify(
        {
          received: true,
          eventId: '{{body.id}}',
          eventType: '{{body.type}}',
          requestId: '{{request.id}}',
          processedAt: '{{timestamp}}',
        },
        null,
        2
      ),
    });

    const ruleRateLimit = this.createMockRule({
      bucketId: stripeBucket.id,
      name: 'Simulate 429 Backoff on /fail',
      enabled: true,
      priority: 2,
      method: 'POST',
      pathPattern: '/v1/payment_intents/fail',
      statusCode: 429,
      delayMs: 115,
      headers: {
        'content-type': 'application/json',
        'retry-after': '30',
      },
      responseTemplate: JSON.stringify(
        {
          error: {
            code: 'rate_limit_exceeded',
            message: 'Simulated upstream rate limit for retry testing',
            requestId: '{{request.id}}',
          },
        },
        null,
        2
      ),
    });

    const ruleStripeFallback = this.createMockRule({
      bucketId: stripeBucket.id,
      name: 'Default Webhook 200 Ack',
      enabled: true,
      priority: 50,
      method: 'ALL',
      pathPattern: '/*',
      statusCode: 200,
      delayMs: 5,
      headers: {
        'content-type': 'application/json',
      },
      responseTemplate: JSON.stringify(
        {
          ok: true,
          bucket: '{{request.bucket}}',
          method: '{{request.method}}',
          path: '{{request.path}}',
          requestId: '{{request.id}}',
        },
        null,
        2
      ),
    });

    const ruleOrdersAccepted = this.createMockRule({
      bucketId: ordersBucket.id,
      name: 'Orders v2 Async Accepted',
      enabled: true,
      priority: 1,
      method: 'POST',
      pathPattern: '/orders*',
      statusCode: 202,
      delayMs: 12,
      headers: {
        'content-type': 'application/json',
        'x-api-version': '2026-02',
      },
      responseTemplate: JSON.stringify(
        {
          accepted: true,
          orderId: '{{body.orderId}}',
          traceId: '{{request.id}}',
          queuedAt: '{{timestamp}}',
        },
        null,
        2
      ),
    });

    // Seed 6 rich captured HTTP requests across both buckets
    const body1Obj = {
      id: 'evt_3Q9xK2LkdIwHu7ix18b9cA',
      type: 'checkout.session.completed',
      api_version: '2025-11-15',
      created: 1765548120,
      data: {
        object: {
          id: 'cs_live_a1b2c3d4e5f6',
          customer: 'cus_R92mKp01',
          customer_email: 'billing@acme-cloud.io',
          amount_total: 14900,
          currency: 'usd',
          payment_status: 'paid',
          line_items: [
            { sku: 'pro_seat_annual', quantity: 2, unit_amount: 6900 },
            { sku: 'dedicated_ip', quantity: 1, unit_amount: 1100 },
          ],
        },
      },
    };
    const rawBody1 = JSON.stringify(body1Obj, null, 2);
    const sig1 = signStripeStyleHmac(rawBody1, stripeSecret, 1765548120);

    this.insertCapturedRequest({
      id: 'req_stripe_checkout_01',
      bucketId: stripeBucket.id,
      bucketSlug: stripeBucket.slug,
      method: 'POST',
      path: '/v1/checkout/sessions',
      fullUrl: '/sink/stripe-webhooks/v1/checkout/sessions?env=prod',
      query: { env: 'prod' },
      headers: {
        'content-type': 'application/json',
        'user-agent': 'Stripe/1.0 (+https://stripe.com/docs/webhooks)',
        'stripe-signature': sig1,
        'x-request-id': 'req_str_9901',
      },
      rawBody: rawBody1,
      parsedJson: body1Obj,
      isValidJson: true,
      byteSize: Buffer.byteLength(rawBody1),
      hmacStatus: 'VERIFIED',
      hmacHeaderUsed: 'stripe-signature',
      matchedRuleId: ruleCheckoutCreated.id,
      matchedRuleName: ruleCheckoutCreated.name,
      responseStatus: 201,
      responseHeaders: {
        'content-type': 'application/json',
        'x-stripe-ack': 'processed',
        'x-wiretap-responder': ruleCheckoutCreated.name,
      },
      responseBody: JSON.stringify(
        {
          received: true,
          eventId: body1Obj.id,
          eventType: body1Obj.type,
          requestId: 'req_stripe_checkout_01',
          processedAt: ts(5),
        },
        null,
        2
      ),
      processingLatencyMs: 21.4,
      sourceIp: '54.187.205.235',
      createdAt: ts(5),
    });

    const body2Obj = {
      id: 'evt_3Q9xL8LkdIwHu7ix0042fF',
      type: 'invoice.payment_succeeded',
      data: {
        object: {
          id: 'in_1Q9xL7LkdIwHu7ix',
          subscription: 'sub_88412a',
          amount_due: 4900,
          amount_paid: 4900,
          currency: 'usd',
          status: 'paid',
          tax_percent: 8.25,
        },
      },
    };
    const rawBody2 = JSON.stringify(body2Obj, null, 2);
    const sig2 = signWebhookHmac(rawBody2, stripeSecret);

    this.insertCapturedRequest({
      id: 'req_stripe_invoice_02',
      bucketId: stripeBucket.id,
      bucketSlug: stripeBucket.slug,
      method: 'POST',
      path: '/v1/invoices/webhook',
      fullUrl: '/sink/stripe-webhooks/v1/invoices/webhook',
      query: {},
      headers: {
        'content-type': 'application/json',
        'user-agent': 'Stripe/1.0 (+https://stripe.com/docs/webhooks)',
        'x-wiretap-signature': sig2,
      },
      rawBody: rawBody2,
      parsedJson: body2Obj,
      isValidJson: true,
      byteSize: Buffer.byteLength(rawBody2),
      hmacStatus: 'VERIFIED',
      hmacHeaderUsed: 'x-wiretap-signature',
      matchedRuleId: ruleStripeFallback.id,
      matchedRuleName: ruleStripeFallback.name,
      responseStatus: 200,
      responseHeaders: {
        'content-type': 'application/json',
        'x-wiretap-responder': ruleStripeFallback.name,
      },
      responseBody: JSON.stringify(
        {
          ok: true,
          bucket: 'stripe-webhooks',
          method: 'POST',
          path: '/v1/invoices/webhook',
          requestId: 'req_stripe_invoice_02',
        },
        null,
        2
      ),
      processingLatencyMs: 7.2,
      sourceIp: '54.187.174.169',
      createdAt: ts(12),
    });

    const body3Obj = {
      id: 'evt_tampered_pi_429',
      type: 'payment_intent.payment_failed',
      data: {
        object: {
          id: 'pi_9912440',
          amount: 25900,
          currency: 'usd',
          last_payment_error: {
            code: 'card_declined',
            decline_code: 'insufficient_funds',
          },
        },
      },
    };
    const rawBody3 = JSON.stringify(body3Obj, null, 2);

    this.insertCapturedRequest({
      id: 'req_stripe_ratelimit_03',
      bucketId: stripeBucket.id,
      bucketSlug: stripeBucket.slug,
      method: 'POST',
      path: '/v1/payment_intents/fail',
      fullUrl: '/sink/stripe-webhooks/v1/payment_intents/fail?attempt=3',
      query: { attempt: '3' },
      headers: {
        'content-type': 'application/json',
        'user-agent': 'checkout-worker/2.4.1',
        'x-wiretap-signature':
          'sha256=deadbeef0000000000000000000000000000000000000000000000000000cafe',
      },
      rawBody: rawBody3,
      parsedJson: body3Obj,
      isValidJson: true,
      byteSize: Buffer.byteLength(rawBody3),
      hmacStatus: 'INVALID',
      hmacHeaderUsed: 'x-wiretap-signature',
      matchedRuleId: ruleRateLimit.id,
      matchedRuleName: ruleRateLimit.name,
      responseStatus: 429,
      responseHeaders: {
        'content-type': 'application/json',
        'retry-after': '30',
        'x-wiretap-responder': ruleRateLimit.name,
      },
      responseBody: JSON.stringify(
        {
          error: {
            code: 'rate_limit_exceeded',
            message: 'Simulated upstream rate limit for retry testing',
            requestId: 'req_stripe_ratelimit_03',
          },
        },
        null,
        2
      ),
      processingLatencyMs: 118.6,
      sourceIp: '10.42.8.19',
      createdAt: ts(18),
    });

    this.insertCapturedRequest({
      id: 'req_stripe_health_04',
      bucketId: stripeBucket.id,
      bucketSlug: stripeBucket.slug,
      method: 'GET',
      path: '/v1/webhook-health',
      fullUrl: '/sink/stripe-webhooks/v1/webhook-health?region=us-east-1',
      query: { region: 'us-east-1' },
      headers: {
        accept: 'application/json',
        'user-agent': 'uptime-probe/1.9',
      },
      rawBody: '',
      parsedJson: null,
      isValidJson: false,
      byteSize: 0,
      hmacStatus: 'MISSING',
      hmacHeaderUsed: null,
      matchedRuleId: ruleStripeFallback.id,
      matchedRuleName: ruleStripeFallback.name,
      responseStatus: 200,
      responseHeaders: {
        'content-type': 'application/json',
        'x-wiretap-responder': ruleStripeFallback.name,
      },
      responseBody: JSON.stringify(
        {
          ok: true,
          bucket: 'stripe-webhooks',
          method: 'GET',
          path: '/v1/webhook-health',
          requestId: 'req_stripe_health_04',
        },
        null,
        2
      ),
      processingLatencyMs: 5.9,
      sourceIp: '34.201.14.88',
      createdAt: ts(22),
    });

    // Orders v2 Migration bucket requests
    const body5Obj = {
      orderId: 'ord_01JFM89XQZ2W',
      customerId: 'cus_77102',
      status: 'confirmed',
      currency: 'USD',
      totalAmount: 198.5,
      items: [
        { sku: 'KB-MECH-75', qty: 1, unitPrice: 149.0 },
        { sku: 'CABLE-USB4-BRAIDED', qty: 2, unitPrice: 24.75 },
      ],
      shipping: {
        country: 'US',
        postalCode: '94107',
        expedited: true,
      },
    };
    const rawBody5 = JSON.stringify(body5Obj, null, 2);
    const sig5 = signWebhookHmac(rawBody5, ordersSecret);

    this.insertCapturedRequest({
      id: 'req_orders_create_05',
      bucketId: ordersBucket.id,
      bucketSlug: ordersBucket.slug,
      method: 'POST',
      path: '/orders',
      fullUrl: '/sink/orders-v2-migration/orders?dryRun=false',
      query: { dryRun: 'false' },
      headers: {
        'content-type': 'application/json',
        'x-wiretap-signature': sig5,
        'x-idempotency-key': 'idem_9f81a2b3',
      },
      rawBody: rawBody5,
      parsedJson: body5Obj,
      isValidJson: true,
      byteSize: Buffer.byteLength(rawBody5),
      hmacStatus: 'VERIFIED',
      hmacHeaderUsed: 'x-wiretap-signature',
      matchedRuleId: ruleOrdersAccepted.id,
      matchedRuleName: ruleOrdersAccepted.name,
      responseStatus: 202,
      responseHeaders: {
        'content-type': 'application/json',
        'x-api-version': '2026-02',
        'x-wiretap-responder': ruleOrdersAccepted.name,
      },
      responseBody: JSON.stringify(
        {
          accepted: true,
          orderId: 'ord_01JFM89XQZ2W',
          traceId: 'req_orders_create_05',
          queuedAt: ts(27),
        },
        null,
        2
      ),
      processingLatencyMs: 14.3,
      sourceIp: '172.18.0.14',
      createdAt: ts(27),
    });

    const body6Obj = {
      status: 'shipped',
      carrier: 'UPS',
      trackingNumber: '1Z999AA10123456784',
    };
    const rawBody6 = JSON.stringify(body6Obj, null, 2);
    const sig6 = signWebhookHmac(rawBody6, ordersSecret);

    this.insertCapturedRequest({
      id: 'req_orders_patch_06',
      bucketId: ordersBucket.id,
      bucketSlug: ordersBucket.slug,
      method: 'PATCH',
      path: '/orders/ord_01JFM89XQZ2W/fulfillment',
      fullUrl: '/sink/orders-v2-migration/orders/ord_01JFM89XQZ2W/fulfillment',
      query: {},
      headers: {
        'content-type': 'application/json',
        'x-wiretap-signature': sig6,
      },
      rawBody: rawBody6,
      parsedJson: body6Obj,
      isValidJson: true,
      byteSize: Buffer.byteLength(rawBody6),
      hmacStatus: 'VERIFIED',
      hmacHeaderUsed: 'x-wiretap-signature',
      matchedRuleId: null,
      matchedRuleName: null,
      responseStatus: 200,
      responseHeaders: {
        'content-type': 'application/json',
        'x-wiretap-responder': 'default',
      },
      responseBody: JSON.stringify(
        {
          ok: true,
          captured: true,
          bucket: 'orders-v2-migration',
          requestId: 'req_orders_patch_06',
          method: 'PATCH',
          path: '/orders/ord_01JFM89XQZ2W/fulfillment',
          receivedAt: ts(31),
        },
        null,
        2
      ),
      processingLatencyMs: 3.1,
      sourceIp: '172.18.0.21',
      createdAt: ts(31),
    });

    // Seed Schema Diff presets
    const insertPreset = this.db.prepare(
      `INSERT INTO schema_presets (id, name, description, mode, direction, baseline_text, candidate_text, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    );

    const invoiceBaseSchema = {
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      type: 'object',
      required: ['id', 'created_at', 'event_source', 'data'],
      properties: {
        id: { type: 'string', format: 'uuid' },
        created_at: { type: 'string', format: 'date-time' },
        event_source: { type: 'string', enum: ['billing', 'checkout'] },
        data: {
          type: 'object',
          required: ['items', 'subtotal', 'amount_due', 'customer_email', 'status', 'tax_percent'],
          properties: {
            subtotal: { type: 'integer' },
            amount_due: { type: 'integer' },
            customer_email: { type: 'string', format: 'email' },
            tax_percent: { type: 'number' },
            status: { type: 'string', enum: ['draft', 'open', 'paid', 'void'] },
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

    const invoiceCandSchema = {
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      type: 'object',
      required: ['id', 'created_at', 'event_source', 'data'],
      properties: {
        id: { type: 'string', format: 'uuid' },
        created_at: { type: 'string', format: 'date' },
        event_source: { type: 'string', enum: ['billing', 'checkout', 'portal'] },
        data: {
          type: 'object',
          required: ['items', 'subtotal', 'amount_due', 'customer_email'],
          properties: {
            subtotal: { type: 'number' },
            amount_due: { type: 'string' },
            customer_email: { type: ['string', 'null'], format: 'email' },
            status: { type: 'string', enum: ['open', 'paid'] },
            trace_id: { type: 'string' },
            items: {
              type: 'array',
              items: {
                type: 'object',
                required: ['sku', 'amount'],
                properties: {
                  sku: { type: 'string' },
                  amount: { type: 'string' },
                },
              },
            },
          },
        },
      },
    };

    insertPreset.run(
      'preset_stripe_invoice_breaking',
      'Stripe Invoice Schema v1 -> v2 (Breaking)',
      'Explicit JSON Schema comparison showcasing removed properties, incompatible type changes, nullability, enum narrowing, format drift, and optional additions.',
      'schema',
      'response',
      JSON.stringify(invoiceBaseSchema, null, 2),
      JSON.stringify(invoiceCandSchema, null, 2),
      ts(1)
    );

    const ordersPayloadV1 = {
      orderId: '550e8400-e29b-41d4-a716-446655440000',
      createdAt: '2026-12-10T10:15:30Z',
      customerEmail: 'ops@northstar.dev',
      totalCents: 19850,
      legacyNote: 'priority-dispatch',
      items: [
        { sku: 'KB-75', qty: 1, amount: 14900 },
        { sku: 'PAD-XL', qty: 1, amount: 4950 },
      ],
    };

    const ordersPayloadV2 = {
      orderId: '550e8400-e29b-41d4-a716-446655440000',
      createdAt: '2026-12-10',
      customerEmail: null,
      totalCents: 198.5,
      correlationId: 'trace_88219a',
      items: [
        { sku: 'KB-75', qty: 1, amount: '149.00' },
        { sku: 'PAD-XL', qty: 1, amount: '49.50' },
      ],
    };

    insertPreset.run(
      'preset_orders_payload_inference',
      'Orders Payload Auto-Inference (v1 -> v2)',
      'Infers normalized JSON Schemas directly from two raw JSON payload snapshots and flags nested array & scalar breaking changes.',
      'payload',
      'response',
      JSON.stringify(ordersPayloadV1, null, 2),
      JSON.stringify(ordersPayloadV2, null, 2),
      ts(2)
    );

    const compatBase = {
      type: 'object',
      required: ['version', 'status', 'data'],
      properties: {
        version: { type: 'string' },
        status: { type: 'string', enum: ['queued', 'running', 'completed'] },
        data: {
          type: 'object',
          required: ['id'],
          properties: {
            id: { type: 'string', format: 'uuid' },
          },
        },
      },
    };

    const compatCand = {
      type: 'object',
      required: ['version', 'status', 'data'],
      properties: {
        version: { type: 'string' },
        status: { type: 'string', enum: ['queued', 'running', 'completed', 'cancelled'] },
        metadata: { type: 'object', properties: { region: { type: 'string' } } },
        data: {
          type: 'object',
          required: ['id'],
          properties: {
            id: { type: 'string', format: 'uuid' },
            duration_ms: { type: 'integer' },
          },
        },
      },
    };

    insertPreset.run(
      'preset_compatible_release',
      'Compatible Additive Release (v2.1 -> v2.2)',
      'Clean backward-compatible contract evolution with optional properties and widened enum values.',
      'schema',
      'response',
      JSON.stringify(compatBase, null, 2),
      JSON.stringify(compatCand, null, 2),
      ts(3)
    );
  }
}
