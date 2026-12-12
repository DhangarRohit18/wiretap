import { useEffect, useMemo, useState } from 'react';
import {
  Check,
  Code2,
  Copy,
  Play,
  RefreshCw,
  Search,
  ShieldAlert,
  ShieldCheck,
  ShieldQuestion,
  Trash2,
  X,
} from 'lucide-react';
import {
  clearCapturedRequests,
  executeReplay,
  fetchRequestDetail,
} from '../api';
import type {
  Bucket,
  CapturedRequest,
  HmacStatus,
  RequestReplay,
  RequestSnippets,
} from '../types';
import {
  formatBytes,
  formatLatency,
  formatRelativeTime,
  formatTimestamp,
  getMethodClass,
  getStatusClass,
  prettyFormatBody,
} from '../utils/format';

interface TrafficInspectorProps {
  bucket: Bucket;
  requests: CapturedRequest[];
  loading: boolean;
  selectedRequestId: string | null;
  onSelectRequest: (id: string) => void;
  methodFilter: string;
  onMethodFilterChange: (method: string) => void;
  searchQuery: string;
  onSearchQueryChange: (q: string) => void;
  onRefresh: () => void;
  onSendTestClick: () => void;
  onReplayCompleted?: (replay: RequestReplay) => void;
}

const METHOD_FILTERS = ['ALL', 'POST', 'GET', 'PATCH', 'PUT', 'DELETE'];

function HmacBadge({
  status,
  headerUsed,
  compact = false,
}: {
  status: HmacStatus;
  headerUsed?: string | null;
  compact?: boolean;
}) {
  if (status === 'VERIFIED') {
    return (
      <span className="wt-badge tone-success" title={headerUsed ? `Verified via ${headerUsed}` : 'HMAC Verified'}>
        <ShieldCheck size={12} />
        {compact ? 'HMAC OK' : `HMAC VERIFIED${headerUsed ? ` (${headerUsed})` : ''}`}
      </span>
    );
  }
  if (status === 'INVALID') {
    return (
      <span className="wt-badge tone-danger" title={headerUsed ? `Invalid signature in ${headerUsed}` : 'HMAC Invalid'}>
        <ShieldAlert size={12} />
        {compact ? 'HMAC BAD' : `HMAC INVALID${headerUsed ? ` (${headerUsed})` : ''}`}
      </span>
    );
  }
  if (status === 'MISSING') {
    return (
      <span className="wt-badge tone-warn" title="No signature header supplied">
        <ShieldQuestion size={12} />
        {compact ? 'UNSIGNED' : 'HMAC MISSING'}
      </span>
    );
  }
  return (
    <span className="wt-badge tone-neutral">
      <ShieldQuestion size={12} />
      {compact ? 'NO SECRET' : 'HMAC UNCONFIGURED'}
    </span>
  );
}

function KeyValueTable({
  data,
  emptyLabel,
}: {
  data: Record<string, unknown>;
  emptyLabel: string;
}) {
  const entries = Object.entries(data ?? {});
  if (entries.length === 0) {
    return (
      <div style={{ padding: '18px 14px', color: '#6B7280', fontSize: 12 }}>
        {emptyLabel}
      </div>
    );
  }
  return (
    <table className="wt-kv-table">
      <thead>
        <tr>
          <th>Key</th>
          <th>Value</th>
        </tr>
      </thead>
      <tbody>
        {entries.map(([key, val]) => (
          <tr key={key}>
            <td className="wt-kv-key">{key}</td>
            <td className="wt-kv-val">
              {typeof val === 'object' && val !== null ? JSON.stringify(val) : String(val)}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export function TrafficInspector({
  bucket,
  requests,
  loading,
  selectedRequestId,
  onSelectRequest,
  methodFilter,
  onMethodFilterChange,
  searchQuery,
  onSearchQueryChange,
  onRefresh,
  onSendTestClick,
  onReplayCompleted,
}: TrafficInspectorProps) {
  const [detailRequest, setDetailRequest] = useState<CapturedRequest | null>(null);
  const [replays, setReplays] = useState<RequestReplay[]>([]);
  const [snippets, setSnippets] = useState<RequestSnippets | null>(null);
  const [reqTab, setReqTab] = useState<'body' | 'headers' | 'query' | 'snippets'>('body');
  const [resTab, setResTab] = useState<'body' | 'headers'>('body');
  const [rawBodyMode, setRawBodyMode] = useState(false);
  const [copiedTag, setCopiedTag] = useState<string | null>(null);

  // Replay Drawer state
  const [replayOpen, setReplayOpen] = useState(false);
  const [targetUrl, setTargetUrl] = useState(() => `${window.location.origin}/api/v1/demo-target`);
  const [replayMethod, setReplayMethod] = useState('POST');
  const [replayBody, setReplayBody] = useState('');
  const [editOverrides, setEditOverrides] = useState(false);
  const [replaying, setReplaying] = useState(false);
  const [replayError, setReplayError] = useState<string | null>(null);
  const [activeReplayId, setActiveReplayId] = useState<string | null>(null);

  const selectedListItem = useMemo(
    () => requests.find((r) => r.id === selectedRequestId) ?? requests[0] ?? null,
    [requests, selectedRequestId]
  );

  useEffect(() => {
    const id = selectedListItem?.id;
    if (!id) {
      setDetailRequest(null);
      setReplays([]);
      setSnippets(null);
      return;
    }

    let cancelled = false;
    fetchRequestDetail(id)
      .then((res) => {
        if (cancelled) return;
        setDetailRequest(res.request);
        setReplays(res.replays);
        setSnippets(res.snippets);
        setReplayMethod(res.request.method);
        setReplayBody(res.request.rawBody);
        setActiveReplayId(res.replays[0]?.id ?? null);
        setReplayError(null);
      })
      .catch(() => {
        if (!cancelled) {
          setDetailRequest(selectedListItem);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [selectedListItem?.id]);

  const activeReplay = useMemo(
    () => replays.find((r) => r.id === activeReplayId) ?? replays[0] ?? null,
    [replays, activeReplayId]
  );

  const handleCopy = async (tag: string, content: string) => {
    try {
      await navigator.clipboard.writeText(content);
      setCopiedTag(tag);
      setTimeout(() => setCopiedTag((curr) => (curr === tag ? null : curr)), 1600);
    } catch {
      // ignore clipboard permissions issues
    }
  };

  const handleClearTraffic = async () => {
    await clearCapturedRequests(bucket.slug);
    onRefresh();
  };

  const handleExecuteReplay = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!detailRequest) return;
    setReplaying(true);
    setReplayError(null);
    try {
      const replay = await executeReplay(detailRequest.id, {
        targetUrl: targetUrl.trim(),
        ...(editOverrides
          ? {
              method: replayMethod,
              body: replayBody,
            }
          : {}),
      });
      setReplays((prev) => [replay, ...prev]);
      setActiveReplayId(replay.id);
      onReplayCompleted?.(replay);
    } catch (err) {
      setReplayError(err instanceof Error ? err.message : 'Replay failed');
    } finally {
      setReplaying(false);
    }
  };

  const displayRequest = detailRequest ?? selectedListItem;

  return (
    <div className="wt-traffic-layout">
      {/* Left Pane: Live Captured Traffic Stream */}
      <aside className="wt-stream-pane">
        <div className="wt-stream-controls">
          <div style={{ display: 'flex', gap: 6 }}>
            <div className="wt-search-wrap" style={{ flex: 1 }}>
              <Search size={13} className="wt-search-icon" />
              <input
                className="wt-input wt-search-input"
                placeholder="Search path, JSON body, ID..."
                value={searchQuery}
                onChange={(e) => onSearchQueryChange(e.target.value)}
              />
            </div>
            <button
              className="wt-btn wt-btn-sm"
              title="Refresh captured traffic"
              onClick={onRefresh}
            >
              <RefreshCw size={12} />
            </button>
            <button
              className="wt-btn wt-btn-sm wt-btn-ghost"
              title="Clear bucket requests"
              onClick={handleClearTraffic}
              disabled={requests.length === 0}
            >
              <Trash2 size={12} />
            </button>
          </div>

          <div className="wt-filter-row">
            {METHOD_FILTERS.map((m) => (
              <button
                key={m}
                className={`wt-filter-chip ${methodFilter === m ? 'active' : ''}`}
                onClick={() => onMethodFilterChange(m)}
              >
                {m}
              </button>
            ))}
          </div>
        </div>

        <div className="wt-stream-list">
          {loading && requests.length === 0 ? (
            <div className="wt-empty-state">Loading captured requests...</div>
          ) : requests.length === 0 ? (
            <div className="wt-empty-state">
              <div style={{ fontWeight: 600, color: '#111827' }}>No captured traffic yet</div>
              <div style={{ fontSize: 12 }}>
                Send any HTTP request to <span className="mono">/sink/{bucket.slug}/*</span> or fire a test webhook.
              </div>
              <button className="wt-btn wt-btn-primary wt-btn-sm" onClick={onSendTestClick}>
                Send Test Webhook
              </button>
            </div>
          ) : (
            requests.map((req) => {
              const isSelected = displayRequest?.id === req.id;
              return (
                <div
                  key={req.id}
                  className={`wt-stream-item ${isSelected ? 'selected' : ''}`}
                  onClick={() => onSelectRequest(req.id)}
                >
                  <div className="wt-stream-row-top">
                    <div style={{ display: 'flex', alignItems: 'center', gap: 7, minWidth: 0, flex: 1 }}>
                      <span className={`wt-method-pill ${getMethodClass(req.method)}`}>
                        {req.method}
                      </span>
                      <span className="wt-stream-path" title={req.path}>
                        {req.path}
                      </span>
                    </div>
                    <span className={`wt-badge ${getStatusClass(req.responseStatus)}`}>
                      {req.responseStatus}
                    </span>
                  </div>
                  <div className="wt-stream-row-bottom">
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                      <HmacBadge status={req.hmacStatus} compact />
                    </div>
                    <div className="wt-stream-meta">
                      <span>{formatLatency(req.processingLatencyMs)}</span>
                      <span>·</span>
                      <span>{formatBytes(req.byteSize)}</span>
                      <span>·</span>
                      <span title={req.createdAt}>{formatRelativeTime(req.createdAt)}</span>
                    </div>
                  </div>
                </div>
              );
            })
          )}
        </div>
      </aside>

      {/* Right Pane: Split-Pane Request/Response Inspector */}
      <section className="wt-inspector-pane">
        {!displayRequest ? (
          <div className="wt-empty-state" style={{ flex: 1 }}>
            <div style={{ fontWeight: 600, fontSize: 14, color: '#111827' }}>
              Select a captured HTTP request
            </div>
            <div>Inspect headers, JSON body, HMAC verification, cURL snippets, and live replays.</div>
          </div>
        ) : (
          <>
            <div className="wt-inspector-header">
              <div className="wt-inspector-title-group">
                <span className={`wt-method-pill ${getMethodClass(displayRequest.method)}`}>
                  {displayRequest.method}
                </span>
                <span className="wt-inspector-url" title={displayRequest.fullUrl}>
                  {displayRequest.fullUrl}
                </span>
                <span className="wt-badge tone-neutral" title="Captured Request ID">
                  {displayRequest.id}
                </span>
              </div>

              <div className="wt-inspector-actions">
                <HmacBadge
                  status={displayRequest.hmacStatus}
                  headerUsed={displayRequest.hmacHeaderUsed}
                />
                {snippets && (
                  <button
                    className="wt-btn wt-btn-sm"
                    onClick={() => handleCopy('curl', snippets.curl)}
                  >
                    {copiedTag === 'curl' ? <Check size={12} color="#047857" /> : <Copy size={12} />}
                    {copiedTag === 'curl' ? 'Copied cURL' : 'Copy cURL'}
                  </button>
                )}
                <button
                  className={`wt-btn wt-btn-sm ${replayOpen ? '' : 'wt-btn-primary'}`}
                  onClick={() => setReplayOpen((v) => !v)}
                >
                  <Play size={12} />
                  {replayOpen ? 'Hide Replay Drawer' : 'Replay to Target URL'}
                </button>
              </div>
            </div>

            <div className="wt-inspector-body">
              {/* Replay to Target URL Drawer */}
              {replayOpen && (
                <div className="wt-replay-drawer">
                  <div className="wt-replay-drawer-header">
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                      <Play size={14} color="#1D4ED8" />
                      <span style={{ fontWeight: 700, fontSize: 13, color: '#1E3A8A' }}>
                        Live HTTP Replay &amp; Response Diff Engine
                      </span>
                      {replays.length > 0 && (
                        <span className="wt-badge tone-info">
                          {replays.length} {replays.length === 1 ? 'run' : 'runs'}
                        </span>
                      )}
                    </div>
                    <button
                      className="wt-btn wt-btn-ghost wt-btn-sm"
                      onClick={() => setReplayOpen(false)}
                    >
                      <X size={14} />
                    </button>
                  </div>

                  <form className="wt-replay-form" onSubmit={handleExecuteReplay}>
                    <div className="wt-replay-target-row">
                      <input
                        className="wt-input mono"
                        style={{ flex: 1 }}
                        value={targetUrl}
                        onChange={(e) => setTargetUrl(e.target.value)}
                        placeholder="https://staging-api.internal/webhooks/stripe"
                        required
                      />
                      <button
                        type="button"
                        className="wt-btn wt-btn-sm"
                        onClick={() =>
                          setTargetUrl(`${window.location.origin}/api/v1/demo-target`)
                        }
                      >
                        Demo Target
                      </button>
                      <button
                        type="button"
                        className="wt-btn wt-btn-sm"
                        onClick={() =>
                          setTargetUrl(
                            `${window.location.origin}/sink/${bucket.slug}${displayRequest.path}`
                          )
                        }
                      >
                        Echo Sink
                      </button>
                      <button
                        type="submit"
                        className="wt-btn wt-btn-primary wt-btn-sm"
                        disabled={replaying}
                      >
                        <Play size={12} />
                        {replaying ? 'Replaying...' : 'Execute Replay'}
                      </button>
                    </div>

                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
                      <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12, color: '#4B5563', cursor: 'pointer' }}>
                        <input
                          type="checkbox"
                          checked={editOverrides}
                          onChange={(e) => setEditOverrides(e.target.checked)}
                        />
                        Override method / payload before replay
                      </label>

                      {replays.length > 0 && (
                        <div style={{ display: 'flex', alignItems: 'center', gap: 5, flexWrap: 'wrap' }}>
                          <span style={{ fontSize: 11, color: '#6B7280' }}>History:</span>
                          {replays.slice(0, 5).map((rep) => (
                            <button
                              type="button"
                              key={rep.id}
                              className={`wt-filter-chip ${activeReplay?.id === rep.id ? 'active' : ''}`}
                              onClick={() => setActiveReplayId(rep.id)}
                            >
                              {rep.responseStatus ?? 'ERR'} · {formatLatency(rep.durationMs)} ·{' '}
                              {formatTimestamp(rep.createdAt)}
                            </button>
                          ))}
                        </div>
                      )}
                    </div>

                    {editOverrides && (
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                        <div style={{ display: 'flex', gap: 8 }}>
                          <select
                            className="wt-select mono"
                            value={replayMethod}
                            onChange={(e) => setReplayMethod(e.target.value)}
                          >
                            <option value="POST">POST</option>
                            <option value="GET">GET</option>
                            <option value="PATCH">PATCH</option>
                            <option value="PUT">PUT</option>
                            <option value="DELETE">DELETE</option>
                          </select>
                          <div style={{ fontSize: 11.5, color: '#6B7280', alignSelf: 'center' }}>
                            Edited payload will be sent directly via Node <span className="mono">fetch()</span>
                          </div>
                        </div>
                        {replayMethod !== 'GET' && replayMethod !== 'HEAD' && (
                          <textarea
                            className="wt-textarea mono"
                            rows={5}
                            value={replayBody}
                            onChange={(e) => setReplayBody(e.target.value)}
                          />
                        )}
                      </div>
                    )}

                    {replayError && (
                      <div className="wt-badge tone-danger" style={{ padding: '7px 10px' }}>
                        {replayError}
                      </div>
                    )}
                  </form>

                  {activeReplay && (
                    <div style={{ padding: '12px 14px', display: 'flex', flexDirection: 'column', gap: 12 }}>
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                          <span className={`wt-badge ${getStatusClass(activeReplay.responseStatus)}`}>
                            Replayed: {activeReplay.responseStatus ?? 'NETWORK ERROR'}
                          </span>
                          <span className="wt-badge tone-neutral">
                            Original Mock: {activeReplay.diff.originalStatus}
                          </span>
                          <span className="wt-badge tone-info">
                            {formatLatency(activeReplay.durationMs)}
                          </span>
                          <span
                            className={`wt-badge ${
                              activeReplay.diff.summary.totalChanges > 0
                                ? 'tone-warn'
                                : 'tone-success'
                            }`}
                          >
                            {activeReplay.diff.summary.totalChanges} structural{' '}
                            {activeReplay.diff.summary.totalChanges === 1 ? 'diff' : 'diffs'}
                          </span>
                        </div>
                        <span className="mono" style={{ fontSize: 11, color: '#6B7280' }}>
                          Target: {activeReplay.targetUrl}
                        </span>
                      </div>

                      {activeReplay.error && (
                        <div className="wt-badge tone-danger" style={{ padding: '7px 10px' }}>
                          Target Error: {activeReplay.error}
                        </div>
                      )}

                      {(activeReplay.diff.headerDiffs.length > 0 ||
                        activeReplay.diff.jsonDiffs.length > 0) && (
                        <div className="wt-card">
                          <div className="wt-card-header">
                            <span className="wt-card-title">Structural Diff (Mock vs Target)</span>
                            <span className="mono" style={{ fontSize: 11, color: '#6B7280' }}>
                              {activeReplay.diff.headerDiffs.length} header ·{' '}
                              {activeReplay.diff.jsonDiffs.length} body
                            </span>
                          </div>
                          <table className="wt-kv-table">
                            <thead>
                              <tr>
                                <th>Location / Header</th>
                                <th>Change</th>
                                <th>Original Mock</th>
                                <th>Replayed Target</th>
                              </tr>
                            </thead>
                            <tbody>
                              {activeReplay.diff.headerDiffs.map((hd) => (
                                <tr key={`h-${hd.key}`}>
                                  <td className="wt-kv-key">header.{hd.key}</td>
                                  <td>
                                    <span
                                      className={`wt-badge ${
                                        hd.changeType === 'REMOVED'
                                          ? 'tone-danger'
                                          : hd.changeType === 'ADDED'
                                            ? 'tone-info'
                                            : 'tone-warn'
                                      }`}
                                    >
                                      {hd.changeType}
                                    </span>
                                  </td>
                                  <td className="wt-kv-val">{hd.before ?? '—'}</td>
                                  <td className="wt-kv-val">{hd.after ?? '—'}</td>
                                </tr>
                              ))}
                              {activeReplay.diff.jsonDiffs.map((jd, idx) => (
                                <tr key={`b-${jd.path}-${idx}`}>
                                  <td className="wt-kv-key">{jd.path}</td>
                                  <td>
                                    <span
                                      className={`wt-badge ${
                                        jd.changeType === 'REMOVED' ||
                                        jd.changeType === 'TYPE_CHANGED'
                                          ? 'tone-danger'
                                          : jd.changeType === 'ADDED'
                                            ? 'tone-info'
                                            : 'tone-warn'
                                      }`}
                                    >
                                      {jd.changeType}
                                    </span>
                                  </td>
                                  <td className="wt-kv-val">
                                    {jd.before !== undefined ? JSON.stringify(jd.before) : '—'}
                                  </td>
                                  <td className="wt-kv-val">
                                    {jd.after !== undefined ? JSON.stringify(jd.after) : '—'}
                                  </td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      )}

                      <div className="wt-split-grid">
                        <div className="wt-card">
                          <div className="wt-card-header">
                            <span className="wt-card-title">Original Mock Body</span>
                            <span className={`wt-badge ${getStatusClass(displayRequest.responseStatus)}`}>
                              {displayRequest.responseStatus}
                            </span>
                          </div>
                          <pre className="wt-code-block" style={{ maxHeight: 200 }}>
                            {prettyFormatBody(displayRequest.responseBody) || '(empty)'}
                          </pre>
                        </div>
                        <div className="wt-card">
                          <div className="wt-card-header">
                            <span className="wt-card-title">Replayed Target Body</span>
                            <span className={`wt-badge ${getStatusClass(activeReplay.responseStatus)}`}>
                              {activeReplay.responseStatus ?? 'ERR'}
                            </span>
                          </div>
                          <pre className="wt-code-block" style={{ maxHeight: 200 }}>
                            {prettyFormatBody(activeReplay.responseBody) || '(empty)'}
                          </pre>
                        </div>
                      </div>
                    </div>
                  )}
                </div>
              )}

              {/* Split-Pane Request & Captured Response */}
              <div className="wt-split-grid">
                {/* Inbound Request Card */}
                <div className="wt-card">
                  <div className="wt-card-header">
                    <div className="wt-card-title">
                      <span>Inbound Request</span>
                      <span className="wt-badge tone-neutral">
                        {formatBytes(displayRequest.byteSize)}
                      </span>
                      {displayRequest.isValidJson && (
                        <span className="wt-badge tone-success">Valid JSON</span>
                      )}
                    </div>
                    <div className="wt-subtabs">
                      <button
                        className={`wt-subtab ${reqTab === 'body' ? 'active' : ''}`}
                        onClick={() => setReqTab('body')}
                      >
                        Body
                      </button>
                      <button
                        className={`wt-subtab ${reqTab === 'headers' ? 'active' : ''}`}
                        onClick={() => setReqTab('headers')}
                      >
                        Headers ({Object.keys(displayRequest.headers).length})
                      </button>
                      <button
                        className={`wt-subtab ${reqTab === 'query' ? 'active' : ''}`}
                        onClick={() => setReqTab('query')}
                      >
                        Query ({Object.keys(displayRequest.query).length})
                      </button>
                      <button
                        className={`wt-subtab ${reqTab === 'snippets' ? 'active' : ''}`}
                        onClick={() => setReqTab('snippets')}
                      >
                        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                          <Code2 size={12} /> Snippets
                        </span>
                      </button>
                    </div>
                  </div>

                  {reqTab === 'body' && (
                    <div>
                      <div
                        style={{
                          padding: '6px 12px',
                          borderBottom: '1px solid #EAEDF2',
                          display: 'flex',
                          justifyContent: 'space-between',
                          alignItems: 'center',
                          background: '#FFFFFF',
                        }}
                      >
                        <span className="mono" style={{ fontSize: 11, color: '#6B7280' }}>
                          Source IP: {displayRequest.sourceIp} · {formatTimestamp(displayRequest.createdAt)}
                        </span>
                        <div style={{ display: 'flex', gap: 6 }}>
                          {displayRequest.isValidJson && (
                            <button
                              className="wt-btn wt-btn-sm"
                              onClick={() => setRawBodyMode((v) => !v)}
                            >
                              {rawBodyMode ? 'Pretty JSON' : 'Raw Body'}
                            </button>
                          )}
                          {displayRequest.rawBody && (
                            <button
                              className="wt-btn wt-btn-sm"
                              onClick={() => handleCopy('reqBody', displayRequest.rawBody)}
                            >
                              {copiedTag === 'reqBody' ? (
                                <Check size={11} color="#047857" />
                              ) : (
                                <Copy size={11} />
                              )}
                              Copy
                            </button>
                          )}
                        </div>
                      </div>
                      <pre className="wt-code-block" style={{ minHeight: 240, maxHeight: 480 }}>
                        {displayRequest.rawBody
                          ? rawBodyMode
                            ? displayRequest.rawBody
                            : prettyFormatBody(displayRequest.rawBody)
                          : '(empty request body)'}
                      </pre>
                    </div>
                  )}

                  {reqTab === 'headers' && (
                    <KeyValueTable
                      data={displayRequest.headers}
                      emptyLabel="No headers recorded."
                    />
                  )}

                  {reqTab === 'query' && (
                    <KeyValueTable
                      data={displayRequest.query}
                      emptyLabel="No query parameters on this request."
                    />
                  )}

                  {reqTab === 'snippets' && (
                    <div style={{ padding: 12, display: 'flex', flexDirection: 'column', gap: 12 }}>
                      <div className="wt-card">
                        <div className="wt-card-header">
                          <span className="wt-card-title">cURL</span>
                          <button
                            className="wt-btn wt-btn-sm"
                            onClick={() => handleCopy('snippetCurl', snippets?.curl ?? '')}
                          >
                            {copiedTag === 'snippetCurl' ? (
                              <Check size={11} color="#047857" />
                            ) : (
                              <Copy size={11} />
                            )}
                            Copy cURL
                          </button>
                        </div>
                        <pre className="wt-code-block">{snippets?.curl ?? 'Loading...'}</pre>
                      </div>

                      <div className="wt-card">
                        <div className="wt-card-header">
                          <span className="wt-card-title">TypeScript fetch()</span>
                          <button
                            className="wt-btn wt-btn-sm"
                            onClick={() =>
                              handleCopy('snippetTs', snippets?.typescriptFetch ?? '')
                            }
                          >
                            {copiedTag === 'snippetTs' ? (
                              <Check size={11} color="#047857" />
                            ) : (
                              <Copy size={11} />
                            )}
                            Copy TypeScript
                          </button>
                        </div>
                        <pre className="wt-code-block">
                          {snippets?.typescriptFetch ?? 'Loading...'}
                        </pre>
                      </div>
                    </div>
                  )}
                </div>

                {/* Captured Mock Response Card */}
                <div className="wt-card">
                  <div className="wt-card-header">
                    <div className="wt-card-title">
                      <span>Sink Response</span>
                      <span className={`wt-badge ${getStatusClass(displayRequest.responseStatus)}`}>
                        HTTP {displayRequest.responseStatus}
                      </span>
                      <span className="wt-badge tone-neutral">
                        {formatLatency(displayRequest.processingLatencyMs)}
                      </span>
                    </div>
                    <div className="wt-subtabs">
                      <button
                        className={`wt-subtab ${resTab === 'body' ? 'active' : ''}`}
                        onClick={() => setResTab('body')}
                      >
                        Body
                      </button>
                      <button
                        className={`wt-subtab ${resTab === 'headers' ? 'active' : ''}`}
                        onClick={() => setResTab('headers')}
                      >
                        Headers ({Object.keys(displayRequest.responseHeaders).length})
                      </button>
                    </div>
                  </div>

                  <div
                    style={{
                      padding: '6px 12px',
                      borderBottom: '1px solid #EAEDF2',
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                      background: '#FFFFFF',
                    }}
                  >
                    <span style={{ fontSize: 11.5, color: '#4B5563' }}>
                      Responder:{' '}
                      <strong className="mono" style={{ color: '#111827' }}>
                        {displayRequest.matchedRuleName ?? 'Default 200 OK Sink Responder'}
                      </strong>
                    </span>
                    {displayRequest.responseBody && (
                      <button
                        className="wt-btn wt-btn-sm"
                        onClick={() => handleCopy('resBody', displayRequest.responseBody)}
                      >
                        {copiedTag === 'resBody' ? (
                          <Check size={11} color="#047857" />
                        ) : (
                          <Copy size={11} />
                        )}
                        Copy
                      </button>
                    )}
                  </div>

                  {resTab === 'body' ? (
                    <pre className="wt-code-block" style={{ minHeight: 240, maxHeight: 480 }}>
                      {prettyFormatBody(displayRequest.responseBody) || '(empty response body)'}
                    </pre>
                  ) : (
                    <KeyValueTable
                      data={displayRequest.responseHeaders}
                      emptyLabel="No response headers recorded."
                    />
                  )}
                </div>
              </div>
            </div>
          </>
        )}
      </section>
    </div>
  );
}
