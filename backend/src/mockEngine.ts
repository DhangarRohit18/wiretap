import type { MockRule } from './types.ts';

export interface MockMatchContext {
  requestId: string;
  bucketSlug: string;
  method: string;
  path: string;
  query: Record<string, unknown>;
  parsedJson: unknown | null;
}

export interface MockResponseOutput {
  matchedRule: MockRule | null;
  statusCode: number;
  headers: Record<string, string>;
  body: string;
  delayMs: number;
}

function normalizePath(path: string): string {
  if (!path || path === '') return '/';
  return path.startsWith('/') ? path : `/${path}`;
}

/**
 * Matches a request path against a glob pattern supporting `*` (single/multi segment wildcard)
 * and exact matches.
 */
export function matchPathPattern(pattern: string, actualPath: string): boolean {
  const normPattern = normalizePath(pattern.trim());
  const normActual = normalizePath(actualPath);

  if (normPattern === '*' || normPattern === '/*') {
    return true;
  }
  if (normPattern === normActual) {
    return true;
  }

  // Convert glob `*` into regex `.*` after escaping regex metacharacters
  const escaped = normPattern
    .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*');
  const regex = new RegExp(`^${escaped}$`);
  return regex.test(normActual);
}

/**
 * Selects the highest-priority enabled mock rule matching method and path.
 */
export function findMatchingMockRule(
  rules: MockRule[],
  method: string,
  path: string
): MockRule | null {
  const upperMethod = method.toUpperCase();
  const sorted = [...rules].sort((a, b) => {
    if (a.priority !== b.priority) return a.priority - b.priority;
    return a.createdAt.localeCompare(b.createdAt);
  });

  for (const rule of sorted) {
    if (!rule.enabled) continue;
    const ruleMethod = rule.method.toUpperCase();
    if (ruleMethod !== 'ALL' && ruleMethod !== upperMethod) continue;
    if (matchPathPattern(rule.pathPattern, path)) {
      return rule;
    }
  }
  return null;
}

function resolveDotPath(root: unknown, dotPath: string): unknown {
  if (root === null || typeof root !== 'object') return undefined;
  const parts = dotPath.split('.');
  let curr: unknown = root;
  for (const part of parts) {
    if (curr === null || typeof curr !== 'object') return undefined;
    curr = (curr as Record<string, unknown>)[part];
  }
  return curr;
}

/**
 * Renders template placeholders like `{{request.id}}`, `{{request.method}}`, `{{request.path}}`,
 * `{{timestamp}}`, and `{{body.someField}}`.
 */
export function renderMockTemplate(template: string, ctx: MockMatchContext): string {
  const now = new Date().toISOString();
  return template.replace(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g, (_full, key: string) => {
    if (key === 'request.id') return ctx.requestId;
    if (key === 'request.bucket') return ctx.bucketSlug;
    if (key === 'request.method') return ctx.method.toUpperCase();
    if (key === 'request.path') return ctx.path;
    if (key === 'timestamp') return now;
    if (key.startsWith('body.')) {
      const val = resolveDotPath(ctx.parsedJson, key.slice('body.'.length));
      if (val !== undefined && val !== null) {
        return typeof val === 'object' ? JSON.stringify(val) : String(val);
      }
      return '';
    }
    if (key.startsWith('query.')) {
      const val = resolveDotPath(ctx.query, key.slice('query.'.length));
      if (val !== undefined && val !== null) {
        return typeof val === 'object' ? JSON.stringify(val) : String(val);
      }
      return '';
    }
    return `{{${key}}}`;
  });
}

export function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function executeMockResponder(
  rules: MockRule[],
  ctx: MockMatchContext
): Promise<MockResponseOutput> {
  const matched = findMatchingMockRule(rules, ctx.method, ctx.path);

  if (!matched) {
    const defaultHeaders: Record<string, string> = {
      'content-type': 'application/json; charset=utf-8',
      'x-wiretap-responder': 'default',
      'x-wiretap-request-id': ctx.requestId,
    };
    const defaultBody = JSON.stringify(
      {
        ok: true,
        captured: true,
        bucket: ctx.bucketSlug,
        requestId: ctx.requestId,
        method: ctx.method.toUpperCase(),
        path: ctx.path,
        receivedAt: new Date().toISOString(),
      },
      null,
      2
    );
    return {
      matchedRule: null,
      statusCode: 200,
      headers: defaultHeaders,
      body: defaultBody,
      delayMs: 0,
    };
  }

  if (matched.delayMs > 0) {
    await sleep(matched.delayMs);
  }

  const normalizedHeaders: Record<string, string> = {};
  for (const [k, v] of Object.entries(matched.headers ?? {})) {
    normalizedHeaders[k.toLowerCase()] = v;
  }
  if (!normalizedHeaders['content-type']) {
    normalizedHeaders['content-type'] = 'application/json; charset=utf-8';
  }
  normalizedHeaders['x-wiretap-responder'] = matched.name;
  normalizedHeaders['x-wiretap-request-id'] = ctx.requestId;

  const renderedBody = renderMockTemplate(matched.responseTemplate, ctx);

  return {
    matchedRule: matched,
    statusCode: matched.statusCode,
    headers: normalizedHeaders,
    body: renderedBody,
    delayMs: matched.delayMs,
  };
}
