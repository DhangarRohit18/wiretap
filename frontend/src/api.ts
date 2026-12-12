import type {
  Bucket,
  CapturedRequest,
  MockRule,
  RequestReplay,
  RequestSnippets,
  SchemaDiffResult,
  SchemaDirection,
  SchemaInputMode,
  SchemaPreset,
} from './types';

async function apiFetch<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    ...init,
    headers: {
      'content-type': 'application/json',
      ...(init?.headers ?? {}),
    },
  });

  const text = await res.text();
  let parsed: unknown = {};
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = { message: text };
    }
  }

  if (!res.ok) {
    const errObj = parsed as { message?: string; error?: string };
    throw new Error(errObj.message || errObj.error || `Request failed (${res.status})`);
  }

  return parsed as T;
}

export async function fetchBuckets(): Promise<Bucket[]> {
  const data = await apiFetch<{ buckets: Bucket[] }>('/api/v1/buckets');
  return data.buckets;
}

export async function createBucket(payload: {
  slug: string;
  name: string;
  description?: string;
  signingSecret?: string | null;
}): Promise<Bucket> {
  const data = await apiFetch<{ bucket: Bucket }>('/api/v1/buckets', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
  return data.bucket;
}

export async function updateBucket(
  slug: string,
  payload: { name?: string; description?: string; signingSecret?: string | null }
): Promise<Bucket> {
  const data = await apiFetch<{ bucket: Bucket }>(`/api/v1/buckets/${encodeURIComponent(slug)}`, {
    method: 'PATCH',
    body: JSON.stringify(payload),
  });
  return data.bucket;
}

export async function fetchCapturedRequests(
  slug: string,
  params?: { method?: string; search?: string; hmacStatus?: string }
): Promise<{ items: CapturedRequest[]; total: number }> {
  const qs = new URLSearchParams();
  if (params?.method && params.method !== 'ALL') qs.set('method', params.method);
  if (params?.search) qs.set('search', params.search);
  if (params?.hmacStatus && params.hmacStatus !== 'ALL') {
    qs.set('hmacStatus', params.hmacStatus);
  }
  const suffix = qs.toString() ? `?${qs.toString()}` : '';
  return apiFetch<{ items: CapturedRequest[]; total: number }>(
    `/api/v1/buckets/${encodeURIComponent(slug)}/requests${suffix}`
  );
}

export async function clearCapturedRequests(slug: string): Promise<{ deleted: number }> {
  return apiFetch<{ deleted: number }>(
    `/api/v1/buckets/${encodeURIComponent(slug)}/requests`,
    { method: 'DELETE' }
  );
}

export async function fetchRequestDetail(requestId: string): Promise<{
  request: CapturedRequest;
  replays: RequestReplay[];
  snippets: RequestSnippets;
}> {
  return apiFetch<{
    request: CapturedRequest;
    replays: RequestReplay[];
    snippets: RequestSnippets;
  }>(`/api/v1/requests/${encodeURIComponent(requestId)}`);
}

export async function executeReplay(
  requestId: string,
  payload: {
    targetUrl: string;
    method?: string;
    headers?: Record<string, string>;
    body?: string;
  }
): Promise<RequestReplay> {
  const data = await apiFetch<{ replay: RequestReplay }>(
    `/api/v1/requests/${encodeURIComponent(requestId)}/replay`,
    {
      method: 'POST',
      body: JSON.stringify(payload),
    }
  );
  return data.replay;
}

export async function fetchMockRules(slug: string): Promise<MockRule[]> {
  const data = await apiFetch<{ rules: MockRule[] }>(
    `/api/v1/buckets/${encodeURIComponent(slug)}/rules`
  );
  return data.rules;
}

export async function createMockRule(
  slug: string,
  payload: {
    name: string;
    enabled: boolean;
    priority: number;
    method: string;
    pathPattern: string;
    statusCode: number;
    delayMs: number;
    headers: Record<string, string>;
    responseTemplate: string;
  }
): Promise<MockRule> {
  const data = await apiFetch<{ rule: MockRule }>(
    `/api/v1/buckets/${encodeURIComponent(slug)}/rules`,
    {
      method: 'POST',
      body: JSON.stringify(payload),
    }
  );
  return data.rule;
}

export async function updateMockRule(
  ruleId: string,
  payload: Partial<{
    name: string;
    enabled: boolean;
    priority: number;
    method: string;
    pathPattern: string;
    statusCode: number;
    delayMs: number;
    headers: Record<string, string>;
    responseTemplate: string;
  }>
): Promise<MockRule> {
  const data = await apiFetch<{ rule: MockRule }>(
    `/api/v1/rules/${encodeURIComponent(ruleId)}`,
    {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }
  );
  return data.rule;
}

export async function deleteMockRule(ruleId: string): Promise<void> {
  await apiFetch<{ deleted: boolean }>(`/api/v1/rules/${encodeURIComponent(ruleId)}`, {
    method: 'DELETE',
  });
}

export async function fetchSchemaPresets(): Promise<SchemaPreset[]> {
  const data = await apiFetch<{ presets: SchemaPreset[] }>('/api/v1/schemas/presets');
  return data.presets;
}

export async function runSchemaDiff(payload: {
  baseline: string;
  candidate: string;
  mode: SchemaInputMode;
  direction: SchemaDirection;
}): Promise<SchemaDiffResult> {
  const data = await apiFetch<{ result: SchemaDiffResult }>('/api/v1/schemas/diff', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
  return data.result;
}

/**
 * Computes real HMAC-SHA256 hex digest in the browser using Web Crypto API
 * so quick-fire test webhooks send genuine cryptographic signatures to /sink/:slug.
 */
export async function computeHmacSha256Hex(secret: string, message: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(message));
  return Array.from(new Uint8Array(sig))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export async function fireToSink(params: {
  bucketSlug: string;
  subpath: string;
  method: string;
  headers: Record<string, string>;
  body: string;
}): Promise<{
  status: number;
  headers: Record<string, string>;
  body: string;
  durationMs: number;
}> {
  const normalizedSubpath = params.subpath.startsWith('/')
    ? params.subpath
    : `/${params.subpath}`;
  const url = `/sink/${encodeURIComponent(params.bucketSlug)}${normalizedSubpath}`;
  const method = params.method.toUpperCase();
  const hasBody = method !== 'GET' && method !== 'HEAD';

  const startedAt = performance.now();
  const res = await fetch(url, {
    method,
    headers: params.headers,
    body: hasBody ? params.body : undefined,
  });
  const body = await res.text();
  const durationMs = Math.round((performance.now() - startedAt) * 100) / 100;
  const headers: Record<string, string> = {};
  res.headers.forEach((v, k) => {
    headers[k] = v;
  });

  return { status: res.status, headers, body, durationMs };
}
