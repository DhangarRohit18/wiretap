import type { CapturedRequest, RequestSnippets } from './types.ts';

const STRIPPED_SNIPPET_HEADERS = new Set([
  'host',
  'content-length',
  'connection',
  'accept-encoding',
]);

function escapeSingleQuotesShell(value: string): string {
  return value.replace(/'/g, `'\\''`);
}

function buildTargetUrl(request: CapturedRequest, baseOrigin?: string): string {
  const origin = baseOrigin ?? 'http://localhost:4000';
  const queryEntries = Object.entries(request.query ?? {});
  const qs = new URLSearchParams();
  for (const [key, val] of queryEntries) {
    if (Array.isArray(val)) {
      for (const item of val) {
        qs.append(key, String(item));
      }
    } else if (val !== undefined && val !== null) {
      qs.append(key, String(val));
    }
  }
  const queryString = qs.toString();
  const normalizedPath = request.path.startsWith('/') ? request.path : `/${request.path}`;
  return `${origin}/sink/${request.bucketSlug}${normalizedPath === '/' ? '' : normalizedPath}${queryString ? `?${queryString}` : ''}`;
}

/**
 * Generates clean, copy-ready cURL and TypeScript fetch() snippets for any captured request.
 */
export function generateRequestSnippets(
  request: CapturedRequest,
  baseOrigin?: string
): RequestSnippets {
  const url = buildTargetUrl(request, baseOrigin);
  const method = request.method.toUpperCase();
  const filteredHeaders = Object.entries(request.headers ?? {}).filter(
    ([k]) => !STRIPPED_SNIPPET_HEADERS.has(k.toLowerCase())
  );

  // cURL snippet
  const curlLines: string[] = [`curl -X ${method} '${escapeSingleQuotesShell(url)}'`];
  for (const [key, val] of filteredHeaders) {
    curlLines.push(`  -H '${escapeSingleQuotesShell(`${key}: ${val}`)}'`);
  }
  const hasBody = request.rawBody.length > 0 && method !== 'GET' && method !== 'HEAD';
  if (hasBody) {
    curlLines.push(`  --data-raw '${escapeSingleQuotesShell(request.rawBody)}'`);
  }
  const curl = curlLines.join(' \\\n');

  // TypeScript fetch() snippet
  const headerLines = filteredHeaders.map(
    ([k, v]) => `    ${JSON.stringify(k)}: ${JSON.stringify(v)},`
  );
  const tsLines: string[] = [
    `const response = await fetch(${JSON.stringify(url)}, {`,
    `  method: ${JSON.stringify(method)},`,
  ];
  if (headerLines.length > 0) {
    tsLines.push(`  headers: {`);
    tsLines.push(...headerLines);
    tsLines.push(`  },`);
  }
  if (hasBody) {
    if (request.isValidJson && request.parsedJson !== null) {
      const formatted = JSON.stringify(request.parsedJson, null, 2)
        .split('\n')
        .map((line, idx) => (idx === 0 ? line : `  ${line}`))
        .join('\n');
      tsLines.push(`  body: JSON.stringify(${formatted}),`);
    } else {
      tsLines.push(`  body: ${JSON.stringify(request.rawBody)},`);
    }
  }
  tsLines.push(`});`);
  tsLines.push(`const data = await response.text();`);
  tsLines.push(`console.log(response.status, data);`);

  return {
    curl,
    typescriptFetch: tsLines.join('\n'),
  };
}
