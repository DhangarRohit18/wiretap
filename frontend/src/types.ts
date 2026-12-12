export type HmacStatus = 'VERIFIED' | 'INVALID' | 'MISSING' | 'UNCONFIGURED';

export interface Bucket {
  id: string;
  slug: string;
  name: string;
  description: string;
  signingSecret: string | null;
  createdAt: string;
  updatedAt: string;
  requestCount?: number;
  ruleCount?: number;
  lastCapturedAt?: string | null;
}

export interface MockRule {
  id: string;
  bucketId: string;
  name: string;
  enabled: boolean;
  priority: number;
  method: string;
  pathPattern: string;
  statusCode: number;
  delayMs: number;
  headers: Record<string, string>;
  responseTemplate: string;
  createdAt: string;
  updatedAt: string;
}

export interface CapturedRequest {
  id: string;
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
  createdAt: string;
}

export interface JsonBodyDiffEntry {
  path: string;
  changeType: 'ADDED' | 'REMOVED' | 'CHANGED' | 'TYPE_CHANGED';
  before?: unknown;
  after?: unknown;
}

export interface HeaderDiffEntry {
  key: string;
  changeType: 'ADDED' | 'REMOVED' | 'CHANGED';
  before?: string;
  after?: string;
}

export interface ResponseDiff {
  statusChanged: boolean;
  originalStatus: number;
  replayedStatus: number | null;
  headerDiffs: HeaderDiffEntry[];
  bodyMode: 'json' | 'text' | 'empty';
  bodyIdentical: boolean;
  jsonDiffs: JsonBodyDiffEntry[];
  summary: {
    totalChanges: number;
    headerChanges: number;
    bodyChanges: number;
  };
}

export interface RequestReplay {
  id: string;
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
  createdAt: string;
}

export interface RequestSnippets {
  curl: string;
  typescriptFetch: string;
}

export type SchemaSeverity = 'BREAKING' | 'WARNING' | 'NON_BREAKING';
export type SchemaDirection = 'response' | 'request';
export type SchemaInputMode = 'auto' | 'payload' | 'schema';
export type SchemaVerdict = 'COMPATIBLE' | 'BREAKING_CHANGES_DETECTED';

export interface SchemaChange {
  id: string;
  path: string;
  severity: SchemaSeverity;
  ruleCode: string;
  message: string;
  before: string;
  after: string;
}

export interface SchemaDiffResult {
  verdict: SchemaVerdict;
  direction: SchemaDirection;
  resolvedMode: {
    baseline: 'payload' | 'schema';
    candidate: 'payload' | 'schema';
  };
  summary: {
    total: number;
    breaking: number;
    warning: number;
    nonBreaking: number;
  };
  changes: SchemaChange[];
  baselineSchema: Record<string, unknown>;
  candidateSchema: Record<string, unknown>;
}

export interface SchemaPreset {
  id: string;
  name: string;
  description: string;
  mode: SchemaInputMode;
  direction: SchemaDirection;
  baselineText: string;
  candidateText: string;
  createdAt: string;
}

export type WsEvent =
  | {
      type: 'bucket.connected';
      bucketSlug: string;
      timestamp: string;
    }
  | {
      type: 'request.captured';
      bucketSlug: string;
      data: CapturedRequest;
    }
  | {
      type: 'request.replayed';
      bucketSlug: string;
      data: RequestReplay;
    };
