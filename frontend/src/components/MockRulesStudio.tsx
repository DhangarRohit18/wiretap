import { useEffect, useState } from 'react';
import { FlaskConical, Play, Plus, Save, Trash2 } from 'lucide-react';
import {
  createMockRule,
  deleteMockRule,
  fireToSink,
  updateMockRule,
} from '../api';
import type { Bucket, MockRule } from '../types';
import { getMethodClass, getStatusClass, prettyFormatBody } from '../utils/format';

interface MockRulesStudioProps {
  bucket: Bucket;
  rules: MockRule[];
  onRulesChanged: () => void;
  onTrafficCaptured: () => void;
}

interface RuleFormState {
  id: string | null;
  name: string;
  enabled: boolean;
  priority: number;
  method: string;
  pathPattern: string;
  statusCode: number;
  delayMs: number;
  headers: Array<{ key: string; value: string }>;
  responseTemplate: string;
}

function ruleToForm(rule: MockRule): RuleFormState {
  const headerRows = Object.entries(rule.headers ?? {}).map(([key, value]) => ({
    key,
    value,
  }));
  return {
    id: rule.id,
    name: rule.name,
    enabled: rule.enabled,
    priority: rule.priority,
    method: rule.method,
    pathPattern: rule.pathPattern,
    statusCode: rule.statusCode,
    delayMs: rule.delayMs,
    headers: headerRows.length > 0 ? headerRows : [{ key: 'content-type', value: 'application/json' }],
    responseTemplate: rule.responseTemplate,
  };
}

function emptyRuleForm(): RuleFormState {
  return {
    id: null,
    name: 'New Mock Responder Rule',
    enabled: true,
    priority: 10,
    method: 'POST',
    pathPattern: '/v1/events/*',
    statusCode: 200,
    delayMs: 0,
    headers: [{ key: 'content-type', value: 'application/json' }],
    responseTemplate: JSON.stringify(
      {
        ok: true,
        requestId: '{{request.id}}',
        method: '{{request.method}}',
        path: '{{request.path}}',
        timestamp: '{{timestamp}}',
      },
      null,
      2
    ),
  };
}

const TEMPLATE_VARS = [
  '{{request.id}}',
  '{{request.method}}',
  '{{request.path}}',
  '{{timestamp}}',
  '{{body.id}}',
];

export function MockRulesStudio({
  bucket,
  rules,
  onRulesChanged,
  onTrafficCaptured,
}: MockRulesStudioProps) {
  const [form, setForm] = useState<RuleFormState>(() =>
    rules[0] ? ruleToForm(rules[0]) : emptyRuleForm()
  );
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [savedMsg, setSavedMsg] = useState<string | null>(null);

  // Live Rule Test Bar
  const [testMethod, setTestMethod] = useState('POST');
  const [testPath, setTestPath] = useState('/v1/checkout/sessions');
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<{
    status: number;
    durationMs: number;
    headers: Record<string, string>;
    body: string;
  } | null>(null);

  useEffect(() => {
    if (rules.length > 0) {
      const match = rules.find((r) => r.id === form.id) ?? rules[0];
      setForm(ruleToForm(match));
      setTestMethod(match.method === 'ALL' ? 'POST' : match.method);
      setTestPath(match.pathPattern.replace('*', 'test'));
    } else {
      setForm(emptyRuleForm());
    }
    setTestResult(null);
  }, [bucket.slug]);

  const selectRule = (rule: MockRule) => {
    setForm(ruleToForm(rule));
    setError(null);
    setSavedMsg(null);
    setTestMethod(rule.method === 'ALL' ? 'POST' : rule.method);
    setTestPath(rule.pathPattern.replace(/\*/g, 'sample'));
  };

  const handleNewRule = () => {
    setForm(emptyRuleForm());
    setError(null);
    setSavedMsg(null);
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setError(null);
    setSavedMsg(null);

    const headersObj: Record<string, string> = {};
    for (const row of form.headers) {
      const k = row.key.trim();
      if (k) headersObj[k.toLowerCase()] = row.value;
    }

    try {
      if (form.id) {
        const updated = await updateMockRule(form.id, {
          name: form.name.trim(),
          enabled: form.enabled,
          priority: Number(form.priority),
          method: form.method,
          pathPattern: form.pathPattern.trim(),
          statusCode: Number(form.statusCode),
          delayMs: Number(form.delayMs),
          headers: headersObj,
          responseTemplate: form.responseTemplate,
        });
        setForm(ruleToForm(updated));
        setSavedMsg('Rule updated');
      } else {
        const created = await createMockRule(bucket.slug, {
          name: form.name.trim(),
          enabled: form.enabled,
          priority: Number(form.priority),
          method: form.method,
          pathPattern: form.pathPattern.trim(),
          statusCode: Number(form.statusCode),
          delayMs: Number(form.delayMs),
          headers: headersObj,
          responseTemplate: form.responseTemplate,
        });
        setForm(ruleToForm(created));
        setSavedMsg('Rule created');
      }
      onRulesChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save rule');
    } finally {
      setSaving(false);
    }
  };

  const handleToggleRule = async (rule: MockRule, e: React.MouseEvent) => {
    e.stopPropagation();
    await updateMockRule(rule.id, { enabled: !rule.enabled });
    onRulesChanged();
  };

  const handleDeleteRule = async (ruleId: string, e: React.MouseEvent) => {
    e.stopPropagation();
    await deleteMockRule(ruleId);
    onRulesChanged();
    if (form.id === ruleId) {
      const remaining = rules.filter((r) => r.id !== ruleId);
      setForm(remaining[0] ? ruleToForm(remaining[0]) : emptyRuleForm());
    }
  };

  const handleTestRule = async () => {
    setTesting(true);
    try {
      const res = await fireToSink({
        bucketSlug: bucket.slug,
        subpath: testPath,
        method: testMethod,
        headers: { 'content-type': 'application/json' },
        body:
          testMethod === 'GET' || testMethod === 'HEAD'
            ? ''
            : JSON.stringify({ id: 'evt_rule_test_01', type: 'mock.rule.probe' }),
      });
      setTestResult(res);
      onTrafficCaptured();
    } finally {
      setTesting(false);
    }
  };

  return (
    <div className="wt-studio-layout">
      {/* Left List of Rules */}
      <aside className="wt-studio-list-pane">
        <div
          style={{
            padding: '10px 14px',
            borderBottom: '1px solid #DFE3EA',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            background: '#FAFBFC',
          }}
        >
          <div>
            <div style={{ fontWeight: 700, fontSize: 13 }}>Mock Responder Rules</div>
            <div style={{ fontSize: 11.5, color: '#6B7280' }}>
              Evaluated top-to-bottom by priority on <span className="mono">/sink/{bucket.slug}</span>
            </div>
          </div>
          <button className="wt-btn wt-btn-primary wt-btn-sm" onClick={handleNewRule}>
            <Plus size={13} /> New Rule
          </button>
        </div>

        <div style={{ flex: 1, overflowY: 'auto' }}>
          {rules.length === 0 ? (
            <div className="wt-empty-state">
              <div style={{ fontWeight: 600, color: '#111827' }}>No custom rules yet</div>
              <div style={{ fontSize: 12 }}>
                Unmatched requests return a default <span className="mono">200 OK</span> JSON ack.
              </div>
            </div>
          ) : (
            rules.map((rule) => (
              <div
                key={rule.id}
                className={`wt-rule-card ${form.id === rule.id ? 'selected' : ''}`}
                onClick={() => selectRule(rule)}
              >
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
                    <span className="wt-badge tone-neutral">#{rule.priority}</span>
                    <span style={{ fontWeight: 600, fontSize: 12.5, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {rule.name}
                    </span>
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    <button
                      type="button"
                      className={`wt-badge ${rule.enabled ? 'tone-success' : 'tone-neutral'}`}
                      style={{ cursor: 'pointer' }}
                      onClick={(e) => handleToggleRule(rule, e)}
                    >
                      {rule.enabled ? 'ON' : 'OFF'}
                    </button>
                    <button
                      type="button"
                      className="wt-btn wt-btn-ghost wt-btn-sm"
                      title="Delete rule"
                      onClick={(e) => handleDeleteRule(rule.id, e)}
                    >
                      <Trash2 size={12} color="#DC2626" />
                    </button>
                  </div>
                </div>

                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
                    <span className={`wt-method-pill ${getMethodClass(rule.method)}`}>
                      {rule.method}
                    </span>
                    <span className="mono" style={{ fontSize: 12, color: '#374151', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {rule.pathPattern}
                    </span>
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    <span className={`wt-badge ${getStatusClass(rule.statusCode)}`}>
                      {rule.statusCode}
                    </span>
                    {rule.delayMs > 0 && (
                      <span className="wt-badge tone-warn">{rule.delayMs}ms</span>
                    )}
                  </div>
                </div>
              </div>
            ))
          )}
        </div>
      </aside>

      {/* Right Rule Editor & Live Tester */}
      <section className="wt-studio-editor-pane">
        <form className="wt-card" onSubmit={handleSave}>
          <div className="wt-card-header">
            <span className="wt-card-title">
              {form.id ? 'Edit Mock Responder Rule' : 'Create Mock Responder Rule'}
            </span>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              {savedMsg && <span className="wt-badge tone-success">{savedMsg}</span>}
              {error && <span className="wt-badge tone-danger">{error}</span>}
              <button type="submit" className="wt-btn wt-btn-primary wt-btn-sm" disabled={saving}>
                <Save size={12} />
                {saving ? 'Saving...' : form.id ? 'Save Changes' : 'Create Rule'}
              </button>
            </div>
          </div>

          <div style={{ padding: 14, display: 'flex', flexDirection: 'column', gap: 12 }}>
            <div className="wt-form-grid-2">
              <div className="wt-field">
                <label className="wt-field-label">Rule Name</label>
                <input
                  className="wt-input"
                  value={form.name}
                  onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))}
                  required
                />
              </div>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
                <div className="wt-field">
                  <label className="wt-field-label">Priority (lower runs first)</label>
                  <input
                    type="number"
                    className="wt-input mono"
                    min={0}
                    max={10000}
                    value={form.priority}
                    onChange={(e) => setForm((f) => ({ ...f, priority: Number(e.target.value) }))}
                  />
                </div>
                <div className="wt-field">
                  <label className="wt-field-label">Status</label>
                  <label
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: 7,
                      height: 32,
                      padding: '0 10px',
                      border: '1px solid #DFE3EA',
                      borderRadius: 6,
                      cursor: 'pointer',
                    }}
                  >
                    <input
                      type="checkbox"
                      checked={form.enabled}
                      onChange={(e) => setForm((f) => ({ ...f, enabled: e.target.checked }))}
                    />
                    <span>Enabled</span>
                  </label>
                </div>
              </div>
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: '120px 1fr 120px 120px', gap: 10 }}>
              <div className="wt-field">
                <label className="wt-field-label">Method</label>
                <select
                  className="wt-select mono"
                  value={form.method}
                  onChange={(e) => setForm((f) => ({ ...f, method: e.target.value }))}
                >
                  <option value="ALL">ALL</option>
                  <option value="POST">POST</option>
                  <option value="GET">GET</option>
                  <option value="PATCH">PATCH</option>
                  <option value="PUT">PUT</option>
                  <option value="DELETE">DELETE</option>
                </select>
              </div>
              <div className="wt-field">
                <label className="wt-field-label">Path Pattern (supports * wildcards)</label>
                <input
                  className="wt-input mono"
                  value={form.pathPattern}
                  onChange={(e) => setForm((f) => ({ ...f, pathPattern: e.target.value }))}
                  placeholder="/v1/checkout/*"
                  required
                />
              </div>
              <div className="wt-field">
                <label className="wt-field-label">HTTP Status</label>
                <input
                  type="number"
                  className="wt-input mono"
                  min={100}
                  max={599}
                  value={form.statusCode}
                  onChange={(e) => setForm((f) => ({ ...f, statusCode: Number(e.target.value) }))}
                />
              </div>
              <div className="wt-field">
                <label className="wt-field-label">Delay (ms)</label>
                <input
                  type="number"
                  className="wt-input mono"
                  min={0}
                  max={10000}
                  value={form.delayMs}
                  onChange={(e) => setForm((f) => ({ ...f, delayMs: Number(e.target.value) }))}
                />
              </div>
            </div>

            <div className="wt-field">
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                <label className="wt-field-label">Custom Response Headers</label>
                <button
                  type="button"
                  className="wt-btn wt-btn-sm"
                  onClick={() =>
                    setForm((f) => ({
                      ...f,
                      headers: [...f.headers, { key: '', value: '' }],
                    }))
                  }
                >
                  <Plus size={11} /> Add Header
                </button>
              </div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                {form.headers.map((row, idx) => (
                  <div key={idx} style={{ display: 'grid', gridTemplateColumns: '1fr 1fr auto', gap: 6 }}>
                    <input
                      className="wt-input mono"
                      placeholder="header-name"
                      value={row.key}
                      onChange={(e) =>
                        setForm((f) => {
                          const next = [...f.headers];
                          next[idx] = { ...next[idx], key: e.target.value };
                          return { ...f, headers: next };
                        })
                      }
                    />
                    <input
                      className="wt-input mono"
                      placeholder="header value"
                      value={row.value}
                      onChange={(e) =>
                        setForm((f) => {
                          const next = [...f.headers];
                          next[idx] = { ...next[idx], value: e.target.value };
                          return { ...f, headers: next };
                        })
                      }
                    />
                    <button
                      type="button"
                      className="wt-btn wt-btn-sm wt-btn-ghost"
                      onClick={() =>
                        setForm((f) => ({
                          ...f,
                          headers: f.headers.filter((_, i) => i !== idx),
                        }))
                      }
                    >
                      <Trash2 size={12} />
                    </button>
                  </div>
                ))}
              </div>
            </div>

            <div className="wt-field">
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 6 }}>
                <label className="wt-field-label">Response Body Template</label>
                <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
                  {TEMPLATE_VARS.map((tv) => (
                    <button
                      key={tv}
                      type="button"
                      className="wt-filter-chip"
                      onClick={() =>
                        setForm((f) => ({
                          ...f,
                          responseTemplate: `${f.responseTemplate}${tv}`,
                        }))
                      }
                    >
                      {tv}
                    </button>
                  ))}
                </div>
              </div>
              <textarea
                className="wt-textarea mono"
                rows={8}
                value={form.responseTemplate}
                onChange={(e) => setForm((f) => ({ ...f, responseTemplate: e.target.value }))}
              />
            </div>
          </div>
        </form>

        {/* Live Rule Tester */}
        <div className="wt-card">
          <div className="wt-card-header">
            <span className="wt-card-title">
              <FlaskConical size={13} color="#1D4ED8" />
              Test Mock Rules Live
            </span>
            <span className="mono" style={{ fontSize: 11, color: '#6B7280' }}>
              Hits /sink/{bucket.slug} directly
            </span>
          </div>
          <div style={{ padding: 14, display: 'flex', flexDirection: 'column', gap: 10 }}>
            <div style={{ display: 'flex', gap: 8 }}>
              <select
                className="wt-select mono"
                style={{ width: 110 }}
                value={testMethod}
                onChange={(e) => setTestMethod(e.target.value)}
              >
                <option value="POST">POST</option>
                <option value="GET">GET</option>
                <option value="PATCH">PATCH</option>
                <option value="PUT">PUT</option>
                <option value="DELETE">DELETE</option>
              </select>
              <input
                className="wt-input mono"
                style={{ flex: 1 }}
                value={testPath}
                onChange={(e) => setTestPath(e.target.value)}
                placeholder="/v1/checkout/sessions"
              />
              <button
                type="button"
                className="wt-btn wt-btn-primary"
                onClick={handleTestRule}
                disabled={testing}
              >
                <Play size={12} />
                {testing ? 'Sending...' : 'Test Rule Now'}
              </button>
            </div>

            {testResult && (
              <div className="wt-card">
                <div className="wt-card-header">
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    <span className={`wt-badge ${getStatusClass(testResult.status)}`}>
                      HTTP {testResult.status}
                    </span>
                    <span className="wt-badge tone-neutral">{testResult.durationMs} ms</span>
                    {testResult.headers['x-wiretap-responder'] && (
                      <span className="wt-badge tone-info">
                        Matched: {testResult.headers['x-wiretap-responder']}
                      </span>
                    )}
                  </div>
                </div>
                <pre className="wt-code-block" style={{ maxHeight: 180 }}>
                  {prettyFormatBody(testResult.body) || '(empty)'}
                </pre>
              </div>
            )}
          </div>
        </div>
      </section>
    </div>
  );
}
