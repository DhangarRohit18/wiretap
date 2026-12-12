import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  Check,
  Copy,
  Eye,
  EyeOff,
  GitCompareArrows,
  KeyRound,
  Plus,
  Send,
  Sliders,
} from 'lucide-react';
import {
  fetchBuckets,
  fetchCapturedRequests,
  fetchMockRules,
} from './api';
import { MockRulesStudio } from './components/MockRulesStudio';
import { NewBucketModal } from './components/NewBucketModal';
import { SchemaDiffAnalyzer } from './components/SchemaDiffAnalyzer';
import { TestWebhookModal } from './components/TestWebhookModal';
import { TrafficInspector } from './components/TrafficInspector';
import type { Bucket, CapturedRequest, MockRule, WsEvent } from './types';

type ActiveView = 'traffic' | 'rules' | 'schema';

export function App() {
  const [buckets, setBuckets] = useState<Bucket[]>([]);
  const [activeSlug, setActiveSlug] = useState<string>('');
  const [activeView, setActiveView] = useState<ActiveView>('traffic');

  const [requests, setRequests] = useState<CapturedRequest[]>([]);
  const [loadingRequests, setLoadingRequests] = useState(false);
  const [selectedRequestId, setSelectedRequestId] = useState<string | null>(null);
  const [methodFilter, setMethodFilter] = useState<string>('ALL');
  const [searchQuery, setSearchQuery] = useState<string>('');

  const [rules, setRules] = useState<MockRule[]>([]);
  const [wsConnected, setWsConnected] = useState<boolean>(false);

  const [showNewBucket, setShowNewBucket] = useState(false);
  const [showTestWebhook, setShowTestWebhook] = useState(false);
  const [revealSecret, setRevealSecret] = useState(false);
  const [copiedEndpoint, setCopiedEndpoint] = useState(false);
  const [copiedSecret, setCopiedSecret] = useState(false);

  const wsRef = useRef<WebSocket | null>(null);
  const reconnectTimerRef = useRef<number | null>(null);

  const activeBucket = useMemo(
    () => buckets.find((b) => b.slug === activeSlug) ?? buckets[0] ?? null,
    [buckets, activeSlug]
  );

  const loadBuckets = useCallback(async (preferredSlug?: string) => {
    const list = await fetchBuckets();
    setBuckets(list);
    setActiveSlug((curr) => {
      if (preferredSlug && list.some((b) => b.slug === preferredSlug)) {
        return preferredSlug;
      }
      if (curr && list.some((b) => b.slug === curr)) {
        return curr;
      }
      return list[0]?.slug ?? '';
    });
  }, []);

  const loadRequests = useCallback(
    async (slug: string, method: string, search: string) => {
      if (!slug) return;
      setLoadingRequests(true);
      try {
        const res = await fetchCapturedRequests(slug, { method, search });
        setRequests(res.items);
        setSelectedRequestId((curr) =>
          curr && res.items.some((r) => r.id === curr)
            ? curr
            : (res.items[0]?.id ?? null)
        );
      } finally {
        setLoadingRequests(false);
      }
    },
    []
  );

  const loadRules = useCallback(async (slug: string) => {
    if (!slug) return;
    const list = await fetchMockRules(slug);
    setRules(list);
  }, []);

  useEffect(() => {
    void loadBuckets();
  }, [loadBuckets]);

  useEffect(() => {
    if (!activeBucket) return;
    void loadRequests(activeBucket.slug, methodFilter, searchQuery);
  }, [activeBucket?.slug, methodFilter, searchQuery, loadRequests]);

  useEffect(() => {
    if (!activeBucket) return;
    void loadRules(activeBucket.slug);
  }, [activeBucket?.slug, loadRules]);

  // Live WebSocket stream subscription per active bucket
  useEffect(() => {
    const slug = activeBucket?.slug;
    if (!slug) return;

    let disposed = false;

    const connect = () => {
      if (disposed) return;
      const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const wsUrl = `${proto}//${window.location.host}/ws/buckets/${encodeURIComponent(slug)}`;
      const ws = new WebSocket(wsUrl);
      wsRef.current = ws;

      ws.onopen = () => {
        if (!disposed) setWsConnected(true);
      };

      ws.onmessage = (msg) => {
        try {
          const event = JSON.parse(String(msg.data)) as WsEvent;
          if (event.type === 'request.captured' && event.bucketSlug === slug) {
            const incoming = event.data;
            setRequests((prev) => {
              const deduped = prev.filter((r) => r.id !== incoming.id);
              return [incoming, ...deduped];
            });
            setSelectedRequestId((curr) => curr ?? incoming.id);
            void loadBuckets(slug);
          }
        } catch {
          // ignore malformed frames
        }
      };

      ws.onclose = () => {
        if (disposed) return;
        setWsConnected(false);
        reconnectTimerRef.current = window.setTimeout(connect, 2000);
      };

      ws.onerror = () => {
        ws.close();
      };
    };

    connect();

    return () => {
      disposed = true;
      setWsConnected(false);
      if (reconnectTimerRef.current !== null) {
        window.clearTimeout(reconnectTimerRef.current);
        reconnectTimerRef.current = null;
      }
      if (wsRef.current) {
        wsRef.current.close();
        wsRef.current = null;
      }
    };
  }, [activeBucket?.slug, loadBuckets]);

  const sinkEndpointUrl = activeBucket
    ? `${window.location.origin}/sink/${activeBucket.slug}`
    : '';

  const copyText = async (text: string, which: 'endpoint' | 'secret') => {
    try {
      await navigator.clipboard.writeText(text);
      if (which === 'endpoint') {
        setCopiedEndpoint(true);
        setTimeout(() => setCopiedEndpoint(false), 1500);
      } else {
        setCopiedSecret(true);
        setTimeout(() => setCopiedSecret(false), 1500);
      }
    } catch {
      // ignore clipboard errors
    }
  };

  return (
    <div className="wt-shell">
      {/* Top Workbench Bar */}
      <header className="wt-topbar">
        <div className="wt-topbar-left">
          <div className="wt-brand">
            <svg width="22" height="22" viewBox="0 0 24 24" fill="none" aria-hidden="true">
              <rect
                x="1.5"
                y="1.5"
                width="21"
                height="21"
                rx="5"
                fill="#EFF6FF"
                stroke="#1D4ED8"
                strokeWidth="1.6"
              />
              <path
                d="M4.5 12H8L10.2 7.2L13.6 16.8L16 12H19.5"
                stroke="#1D4ED8"
                strokeWidth="1.9"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
            <span className="wt-brand-title">WireTap</span>
            <span className="wt-version-tag">INSPECTOR</span>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <select
              className="wt-select"
              style={{ minWidth: 220, fontWeight: 600 }}
              value={activeBucket?.slug ?? ''}
              onChange={(e) => {
                setActiveSlug(e.target.value);
                setSelectedRequestId(null);
              }}
            >
              {buckets.map((b) => (
                <option key={b.id} value={b.slug}>
                  {b.name} ({b.requestCount ?? 0})
                </option>
              ))}
            </select>

            <button
              className="wt-btn wt-btn-sm"
              title="Create new webhook sink bucket"
              onClick={() => setShowNewBucket(true)}
            >
              <Plus size={13} /> New Bucket
            </button>
          </div>

          <div className={`wt-ws-pill ${wsConnected ? 'connected' : 'disconnected'}`}>
            <span className="wt-pulse-dot" />
            <span>{wsConnected ? 'LIVE WS' : 'RECONNECTING'}</span>
          </div>
        </div>

        <nav className="wt-nav-tabs" aria-label="Primary workbench views">
          <button
            className={`wt-nav-tab ${activeView === 'traffic' ? 'active' : ''}`}
            onClick={() => setActiveView('traffic')}
          >
            <Activity size={14} />
            <span>Traffic Inspector</span>
            <span className="wt-tab-count">{requests.length}</span>
          </button>
          <button
            className={`wt-nav-tab ${activeView === 'rules' ? 'active' : ''}`}
            onClick={() => setActiveView('rules')}
          >
            <Sliders size={14} />
            <span>Mock Rules</span>
            <span className="wt-tab-count">{rules.filter((r) => r.enabled).length}</span>
          </button>
          <button
            className={`wt-nav-tab ${activeView === 'schema' ? 'active' : ''}`}
            onClick={() => setActiveView('schema')}
          >
            <GitCompareArrows size={14} />
            <span>Schema Diff</span>
          </button>
        </nav>

        <div className="wt-topbar-right">
          {activeBucket && (
            <button
              className="wt-btn wt-btn-primary"
              onClick={() => setShowTestWebhook(true)}
            >
              <Send size={13} />
              Send Test Webhook
            </button>
          )}
        </div>
      </header>

      {/* Endpoint & Signing Secret Strip */}
      {activeBucket && (
        <div className="wt-endpoint-strip">
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
            <span style={{ fontWeight: 600, color: '#4B5563' }}>Sink URL:</span>
            <div className="wt-endpoint-url">
              <span>{sinkEndpointUrl}/*</span>
              <button
                type="button"
                className="wt-btn wt-btn-ghost wt-btn-sm"
                style={{ height: 20, padding: '0 4px' }}
                onClick={() => void copyText(sinkEndpointUrl, 'endpoint')}
                title="Copy sink base URL"
              >
                {copiedEndpoint ? <Check size={12} color="#047857" /> : <Copy size={12} />}
              </button>
            </div>
            <span style={{ color: '#6B7280', fontSize: 12, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {activeBucket.description}
            </span>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <KeyRound size={13} color="#6B7280" />
            <span style={{ fontWeight: 600, color: '#4B5563' }}>HMAC Secret:</span>
            {activeBucket.signingSecret ? (
              <div className="wt-endpoint-url">
                <span>
                  {revealSecret
                    ? activeBucket.signingSecret
                    : `${activeBucket.signingSecret.slice(0, 10)}••••••••`}
                </span>
                <button
                  type="button"
                  className="wt-btn wt-btn-ghost wt-btn-sm"
                  style={{ height: 20, padding: '0 4px' }}
                  onClick={() => setRevealSecret((v) => !v)}
                  title={revealSecret ? 'Hide secret' : 'Reveal secret'}
                >
                  {revealSecret ? <EyeOff size={12} /> : <Eye size={12} />}
                </button>
                <button
                  type="button"
                  className="wt-btn wt-btn-ghost wt-btn-sm"
                  style={{ height: 20, padding: '0 4px' }}
                  onClick={() => void copyText(activeBucket.signingSecret!, 'secret')}
                  title="Copy signing secret"
                >
                  {copiedSecret ? <Check size={12} color="#047857" /> : <Copy size={12} />}
                </button>
              </div>
            ) : (
              <span className="wt-badge tone-neutral">Unconfigured</span>
            )}
          </div>
        </div>
      )}

      {/* Main Workbench Area */}
      <main className="wt-workspace">
        {!activeBucket ? (
          <div className="wt-empty-state" style={{ flex: 1 }}>
            Loading WireTap workbench...
          </div>
        ) : activeView === 'traffic' ? (
          <TrafficInspector
            bucket={activeBucket}
            requests={requests}
            loading={loadingRequests}
            selectedRequestId={selectedRequestId}
            onSelectRequest={setSelectedRequestId}
            methodFilter={methodFilter}
            onMethodFilterChange={setMethodFilter}
            searchQuery={searchQuery}
            onSearchQueryChange={setSearchQuery}
            onRefresh={() => {
              void loadRequests(activeBucket.slug, methodFilter, searchQuery);
              void loadBuckets(activeBucket.slug);
            }}
            onSendTestClick={() => setShowTestWebhook(true)}
          />
        ) : activeView === 'rules' ? (
          <MockRulesStudio
            bucket={activeBucket}
            rules={rules}
            onRulesChanged={() => {
              void loadRules(activeBucket.slug);
              void loadBuckets(activeBucket.slug);
            }}
            onTrafficCaptured={() => {
              void loadRequests(activeBucket.slug, methodFilter, searchQuery);
              void loadBuckets(activeBucket.slug);
            }}
          />
        ) : (
          <SchemaDiffAnalyzer capturedRequests={requests} />
        )}
      </main>

      {/* Modals */}
      {showNewBucket && (
        <NewBucketModal
          onClose={() => setShowNewBucket(false)}
          onCreated={(created) => {
            setShowNewBucket(false);
            void loadBuckets(created.slug);
          }}
        />
      )}

      {showTestWebhook && activeBucket && (
        <TestWebhookModal
          bucket={activeBucket}
          onClose={() => setShowTestWebhook(false)}
          onSent={() => {
            void loadRequests(activeBucket.slug, methodFilter, searchQuery);
            void loadBuckets(activeBucket.slug);
          }}
        />
      )}
    </div>
  );
}
