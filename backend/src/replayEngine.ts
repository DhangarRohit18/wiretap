import type {
  CapturedRequest,
  HeaderDiffEntry,
  JsonBodyDiffEntry,
  ResponseDiff,
} from './types.ts';

const HOP_BY_HOP_HEADERS = new Set([
  'host',
  'content-length',
  'connection',
  'keep-alive',
  'transfer-encoding',
  'te',
  'trailer',
  'upgrade',
  'proxy-authorization',
  'proxy-connection',
  'accept-encoding',
]);

const VOLATILE_DIFF_HEADERS = new Set([
  'date',
  'etag',
  'x-request-id',
  'x-wiretap-request-id',
  'content-length',
  'connection',
  'keep-alive',
]);

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return typeof val === 'object' && val !== null && !Array.isArray(val);
}

function tryParseJson(text: string): { ok: boolean; value: unknown } {
  const trimmed = text.trim();
  if (!trimmed) return { ok: false, value: null };
  try {
    return { ok: true, value: JSON.parse(trimmed) };
  } catch {
    return { ok: false, value: null };
  }
}

function diffJsonValues(
  before: unknown,
  after: unknown,
  path: string,
  diffs: JsonBodyDiffEntry[]
): void {
  if (Object.is(before, after)) return;

  const beforeType = Array.isArray(before)
    ? 'array'
    : before === null
      ? 'null'
      : typeof before;
  const afterType = Array.isArray(after)
    ? 'array'
    : after === null
      ? 'null'
      : typeof after;

  if (beforeType !== afterType) {
    diffs.push({
      path,
      changeType: 'TYPE_CHANGED',
      before,
      after,
    });
    return;
  }

  if (isPlainObject(before) && isPlainObject(after)) {
    const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
    for (const key of [...keys].sort()) {
      const childPath = /^[a-zA-Z_$][a-zA-Z0-9_$]*$/.test(key)
        ? `${path}.${key}`
        : `${path}[${JSON.stringify(key)}]`;
      if (!(key in before)) {
        diffs.push({ path: childPath, changeType: 'ADDED', after: after[key] });
      } else if (!(key in after)) {
        diffs.push({ path: childPath, changeType: 'REMOVED', before: before[key] });
      } else {
        diffJsonValues(before[key], after[key], childPath, diffs);
      }
    }
    return;
  }

  if (Array.isArray(before) && Array.isArray(after)) {
    const maxLen = Math.max(before.length, after.length);
    for (let i = 0; i < maxLen; i++) {
      const childPath = `${path}[${i}]`;
      if (i >= before.length) {
        diffs.push({ path: childPath, changeType: 'ADDED', after: after[i] });
      } else if (i >= after.length) {
        diffs.push({ path: childPath, changeType: 'REMOVED', before: before[i] });
      } else {
        diffJsonValues(before[i], after[i], childPath, diffs);
      }
    }
    return;
  }

  if (before !== after) {
    diffs.push({
      path,
      changeType: 'CHANGED',
      before,
      after,
    });
  }
}

/**
 * Computes a structural diff between the original mock response and a replayed target response.
 */
export function computeResponseDiff(
  originalStatus: number,
  originalHeaders: Record<string, string>,
  originalBody: string,
  replayedStatus: number | null,
  replayedHeaders: Record<string, string>,
  replayedBody: string
): ResponseDiff {
  const statusChanged = replayedStatus === null ? true : originalStatus !== replayedStatus;

  const normOrigHeaders: Record<string, string> = {};
  for (const [k, v] of Object.entries(originalHeaders ?? {})) {
    const lower = k.toLowerCase();
    if (!VOLATILE_DIFF_HEADERS.has(lower)) normOrigHeaders[lower] = v;
  }
  const normReplayHeaders: Record<string, string> = {};
  for (const [k, v] of Object.entries(replayedHeaders ?? {})) {
    const lower = k.toLowerCase();
    if (!VOLATILE_DIFF_HEADERS.has(lower)) normReplayHeaders[lower] = v;
  }

  const headerDiffs: HeaderDiffEntry[] = [];
  const allHeaderKeys = new Set([
    ...Object.keys(normOrigHeaders),
    ...Object.keys(normReplayHeaders),
  ]);
  for (const key of [...allHeaderKeys].sort()) {
    const inOrig = key in normOrigHeaders;
    const inReplay = key in normReplayHeaders;
    if (!inOrig && inReplay) {
      headerDiffs.push({ key, changeType: 'ADDED', after: normReplayHeaders[key] });
    } else if (inOrig && !inReplay) {
      headerDiffs.push({ key, changeType: 'REMOVED', before: normOrigHeaders[key] });
    } else if (normOrigHeaders[key] !== normReplayHeaders[key]) {
      headerDiffs.push({
        key,
        changeType: 'CHANGED',
        before: normOrigHeaders[key],
        after: normReplayHeaders[key],
      });
    }
  }

  const origParsed = tryParseJson(originalBody);
  const replayParsed = tryParseJson(replayedBody);
  const jsonDiffs: JsonBodyDiffEntry[] = [];
  let bodyMode: 'json' | 'text' | 'empty' = 'text';
  let bodyIdentical = originalBody === replayedBody;

  if (originalBody.trim() === '' && replayedBody.trim() === '') {
    bodyMode = 'empty';
    bodyIdentical = true;
  } else if (origParsed.ok && replayParsed.ok) {
    bodyMode = 'json';
    diffJsonValues(origParsed.value, replayParsed.value, '$', jsonDiffs);
    bodyIdentical = jsonDiffs.length === 0;
  } else {
    bodyMode = 'text';
    if (!bodyIdentical) {
      jsonDiffs.push({
        path: '$',
        changeType: 'CHANGED',
        before: originalBody,
        after: replayedBody,
      });
    }
  }

  const totalChanges = (statusChanged ? 1 : 0) + headerDiffs.length + jsonDiffs.length;

  return {
    statusChanged,
    originalStatus,
    replayedStatus,
    headerDiffs,
    bodyMode,
    bodyIdentical,
    jsonDiffs,
    summary: {
      totalChanges,
      headerChanges: headerDiffs.length,
      bodyChanges: jsonDiffs.length,
    },
  };
}

export interface ReplayExecutionInput {
  capturedRequest: CapturedRequest;
  targetUrl: string;
  methodOverride?: string;
  headersOverride?: Record<string, string>;
  bodyOverride?: string;
  timeoutMs?: number;
}

export interface ReplayExecutionResult {
  method: string;
  requestHeaders: Record<string, string>;
  requestBody: string;
  responseStatus: number | null;
  responseHeaders: Record<string, string>;
  responseBody: string;
  durationMs: number;
  error: string | null;
  diff: ResponseDiff;
}

/**
 * Executes a live HTTP replay against targetUrl using Node's native fetch()
 * and diffs the response against the original captured mock response.
 */
export async function executeLiveReplay(
  input: ReplayExecutionInput
): Promise<ReplayExecutionResult> {
  const { capturedRequest, targetUrl } = input;
  const method = (input.methodOverride ?? capturedRequest.method).toUpperCase();
  const rawHeaders = input.headersOverride ?? capturedRequest.headers ?? {};
  const requestHeaders: Record<string, string> = {};

  for (const [key, val] of Object.entries(rawHeaders)) {
    if (!HOP_BY_HOP_HEADERS.has(key.toLowerCase())) {
      requestHeaders[key] = val;
    }
  }
  requestHeaders['x-wiretap-replayed-from'] = capturedRequest.id;

  const canHaveBody = method !== 'GET' && method !== 'HEAD';
  const requestBody = canHaveBody ? (input.bodyOverride ?? capturedRequest.rawBody) : '';

  const timeoutMs = input.timeoutMs ?? 15000;
  const startedAt = performance.now();

  let responseStatus: number | null = null;
  const responseHeaders: Record<string, string> = {};
  let responseBody = '';
  let error: string | null = null;

  try {
    const res = await fetch(targetUrl, {
      method,
      headers: requestHeaders,
      body: canHaveBody && requestBody.length > 0 ? requestBody : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });

    responseStatus = res.status;
    res.headers.forEach((value, key) => {
      responseHeaders[key.toLowerCase()] = value;
    });
    responseBody = await res.text();
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
  }

  const durationMs = Math.max(0, Math.round((performance.now() - startedAt) * 100) / 100);

  const diff = computeResponseDiff(
    capturedRequest.responseStatus,
    capturedRequest.responseHeaders,
    capturedRequest.responseBody,
    responseStatus,
    responseHeaders,
    responseBody
  );

  return {
    method,
    requestHeaders,
    requestBody,
    responseStatus,
    responseHeaders,
    responseBody,
    durationMs,
    error,
    diff,
  };
}
