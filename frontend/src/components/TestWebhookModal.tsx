import { useState } from 'react';
import { Send, ShieldCheck, ShieldAlert, X } from 'lucide-react';
import { computeHmacSha256Hex, fireToSink } from '../api';
import type { Bucket } from '../types';
import { getStatusClass } from '../utils/format';

interface TestWebhookModalProps {
  bucket: Bucket;
  onClose: () => void;
  onSent: () => void;
}

const PRESET_TEMPLATES = [
  {
    id: 'stripe-checkout',
    label: 'Stripe checkout.session.completed',
    method: 'POST',
    subpath: '/v1/checkout/sessions',
    body: JSON.stringify(
      {
        id: 'evt_live_test_991a',
        type: 'checkout.session.completed',
        data: {
          object: {
            id: 'cs_test_991a',
            customer_email: 'dev@wiretap.local',
            amount_total: 7900,
            currency: 'usd',
            payment_status: 'paid',
          },
        },
      },
      null,
      2
    ),
  },
  {
    id: 'stripe-ratelimit',
    label: 'Trigger 429 Rate Limit Rule (/fail)',
    method: 'POST',
    subpath: '/v1/payment_intents/fail',
    body: JSON.stringify(
      {
        id: 'evt_fail_probe_429',
        type: 'payment_intent.payment_failed',
        attempt: 4,
      },
      null,
      2
    ),
  },
  {
    id: 'orders-patch',
    label: 'Orders Fulfillment PATCH',
    method: 'PATCH',
    subpath: '/orders/ord_live_204/fulfillment',
    body: JSON.stringify(
      {
        orderId: 'ord_live_204',
        status: 'delivered',
        carrier: 'FedEx',
        deliveredAt: new Date().toISOString(),
      },
      null,
      2
    ),
  },
  {
    id: 'health-get',
    label: 'GET Probe with Query Params',
    method: 'GET',
    subpath: '/v1/webhook-health?region=eu-west-1&check=hmac',
    body: '',
  },
];

export function TestWebhookModal({ bucket, onClose, onSent }: TestWebhookModalProps) {
  const [presetId, setPresetId] = useState(PRESET_TEMPLATES[0].id);
  const [method, setMethod] = useState(PRESET_TEMPLATES[0].method);
  const [subpath, setSubpath] = useState(PRESET_TEMPLATES[0].subpath);
  const [body, setBody] = useState(PRESET_TEMPLATES[0].body);
  const [hmacMode, setHmacMode] = useState<'valid-wiretap' | 'valid-stripe' | 'invalid' | 'none'>(
    bucket.signingSecret ? 'valid-wiretap' : 'none'
  );
  const [sending, setSending] = useState(false);
  const [result, setResult] = useState<{
    status: number;
    durationMs: number;
    body: string;
  } | null>(null);
  const [error, setError] = useState<string | null>(null);

  const applyPreset = (id: string) => {
    setPresetId(id);
    const found = PRESET_TEMPLATES.find((p) => p.id === id);
    if (found) {
      setMethod(found.method);
      setSubpath(found.subpath);
      setBody(found.body);
      setResult(null);
    }
  };

  const handleFire = async (e: React.FormEvent) => {
    e.preventDefault();
    setSending(true);
    setError(null);
    try {
      const headers: Record<string, string> = {
        'x-wiretap-test-client': 'workbench-quick-fire',
      };
      if (method !== 'GET' && method !== 'HEAD') {
        headers['content-type'] = 'application/json';
      }

      if (bucket.signingSecret && hmacMode !== 'none') {
        if (hmacMode === 'invalid') {
          headers['x-wiretap-signature'] =
            'sha256=bad000000000000000000000000000000000000000000000000000000000cafe';
        } else if (hmacMode === 'valid-wiretap') {
          const hex = await computeHmacSha256Hex(bucket.signingSecret, body);
          headers['x-wiretap-signature'] = `sha256=${hex}`;
        } else if (hmacMode === 'valid-stripe') {
          const ts = Math.floor(Date.now() / 1000);
          const hex = await computeHmacSha256Hex(bucket.signingSecret, `${ts}.${body}`);
          headers['stripe-signature'] = `t=${ts},v1=${hex}`;
        }
      }

      const res = await fireToSink({
        bucketSlug: bucket.slug,
        subpath,
        method,
        headers,
        body,
      });
      setResult(res);
      onSent();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to send test webhook');
    } finally {
      setSending(false);
    }
  };

  return (
    <div className="wt-modal-backdrop" onClick={onClose}>
      <div className="wt-modal" onClick={(e) => e.stopPropagation()}>
        <div className="wt-modal-header">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <Send size={15} color="#1D4ED8" />
            <span style={{ fontWeight: 700, fontSize: 14 }}>
              Send Live Test Request to <span className="mono">/sink/{bucket.slug}</span>
            </span>
          </div>
          <button className="wt-btn wt-btn-ghost wt-btn-sm" onClick={onClose}>
            <X size={15} />
          </button>
        </div>

        <form onSubmit={handleFire}>
          <div className="wt-modal-body">
            <div className="wt-field">
              <label className="wt-field-label">Quick-Fire Payload Preset</label>
              <select
                className="wt-select"
                value={presetId}
                onChange={(e) => applyPreset(e.target.value)}
              >
                {PRESET_TEMPLATES.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.label}
                  </option>
                ))}
              </select>
            </div>

            <div className="wt-form-grid-2">
              <div className="wt-field">
                <label className="wt-field-label">HTTP Method</label>
                <select
                  className="wt-select mono"
                  value={method}
                  onChange={(e) => setMethod(e.target.value)}
                >
                  <option value="POST">POST</option>
                  <option value="GET">GET</option>
                  <option value="PATCH">PATCH</option>
                  <option value="PUT">PUT</option>
                  <option value="DELETE">DELETE</option>
                </select>
              </div>
              <div className="wt-field">
                <label className="wt-field-label">HMAC-SHA256 Signature Mode</label>
                <select
                  className="wt-select"
                  value={hmacMode}
                  onChange={(e) =>
                    setHmacMode(
                      e.target.value as 'valid-wiretap' | 'valid-stripe' | 'invalid' | 'none'
                    )
                  }
                  disabled={!bucket.signingSecret}
                >
                  <option value="valid-wiretap">Valid x-wiretap-signature</option>
                  <option value="valid-stripe">Valid stripe-signature (t=...,v1=...)</option>
                  <option value="invalid">Invalid / Tampered Signature</option>
                  <option value="none">Unsigned (No Signature Header)</option>
                </select>
              </div>
            </div>

            <div className="wt-field">
              <label className="wt-field-label">Sink Subpath</label>
              <input
                className="wt-input mono"
                value={subpath}
                onChange={(e) => setSubpath(e.target.value)}
                placeholder="/v1/events"
                required
              />
            </div>

            {method !== 'GET' && method !== 'HEAD' && (
              <div className="wt-field">
                <label className="wt-field-label">Raw Request Payload</label>
                <textarea
                  className="wt-textarea mono"
                  rows={8}
                  value={body}
                  onChange={(e) => setBody(e.target.value)}
                />
              </div>
            )}

            {error && (
              <div className="wt-badge tone-danger" style={{ padding: '8px 10px' }}>
                {error}
              </div>
            )}

            {result && (
              <div className="wt-card">
                <div className="wt-card-header">
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    <span className={`wt-badge ${getStatusClass(result.status)}`}>
                      HTTP {result.status}
                    </span>
                    <span className="mono" style={{ fontSize: 11.5, color: '#4B5563' }}>
                      {result.durationMs} ms round-trip
                    </span>
                  </div>
                  <span className="wt-badge tone-info">Captured &amp; Broadcasted via WS</span>
                </div>
                <pre className="wt-code-block" style={{ maxHeight: 150 }}>
                  {result.body}
                </pre>
              </div>
            )}
          </div>

          <div className="wt-modal-footer">
            <div style={{ flex: 1, display: 'flex', alignItems: 'center', gap: 6, fontSize: 11.5, color: '#6B7280' }}>
              {bucket.signingSecret ? (
                <>
                  <ShieldCheck size={14} color="#047857" />
                  <span>Signing secret active</span>
                </>
              ) : (
                <>
                  <ShieldAlert size={14} color="#B45309" />
                  <span>No signing secret configured</span>
                </>
              )}
            </div>
            <button type="button" className="wt-btn" onClick={onClose}>
              Close
            </button>
            <button type="submit" className="wt-btn wt-btn-primary" disabled={sending}>
              <Send size={13} />
              {sending ? 'Sending...' : 'Fire to Sink'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
