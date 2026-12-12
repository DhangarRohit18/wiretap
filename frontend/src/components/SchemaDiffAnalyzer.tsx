import { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  GitCompareArrows,
  Sparkles,
} from 'lucide-react';
import { fetchSchemaPresets, runSchemaDiff } from '../api';
import type {
  CapturedRequest,
  SchemaDiffResult,
  SchemaDirection,
  SchemaInputMode,
  SchemaPreset,
  SchemaSeverity,
} from '../types';

interface SchemaDiffAnalyzerProps {
  capturedRequests: CapturedRequest[];
}

function SeverityBadge({ severity }: { severity: SchemaSeverity }) {
  if (severity === 'BREAKING') {
    return <span className="wt-badge tone-danger">BREAKING</span>;
  }
  if (severity === 'WARNING') {
    return <span className="wt-badge tone-warn">WARNING</span>;
  }
  return <span className="wt-badge tone-success">NON_BREAKING</span>;
}

export function SchemaDiffAnalyzer({ capturedRequests }: SchemaDiffAnalyzerProps) {
  const [presets, setPresets] = useState<SchemaPreset[]>([]);
  const [selectedPresetId, setSelectedPresetId] = useState<string>('');
  const [mode, setMode] = useState<SchemaInputMode>('auto');
  const [direction, setDirection] = useState<SchemaDirection>('response');
  const [baselineText, setBaselineText] = useState('');
  const [candidateText, setCandidateText] = useState('');
  const [analyzing, setAnalyzing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<SchemaDiffResult | null>(null);
  const [severityFilter, setSeverityFilter] = useState<'ALL' | SchemaSeverity>('ALL');
  const [showNormalizedSchemas, setShowNormalizedSchemas] = useState(false);

  const jsonCapturedRequests = useMemo(
    () => capturedRequests.filter((r) => r.isValidJson && r.rawBody.trim().length > 0),
    [capturedRequests]
  );

  const executeDiff = async (
    base: string,
    cand: string,
    m: SchemaInputMode,
    dir: SchemaDirection
  ) => {
    if (!base.trim() || !cand.trim()) return;
    setAnalyzing(true);
    setError(null);
    try {
      const diffResult = await runSchemaDiff({
        baseline: base,
        candidate: cand,
        mode: m,
        direction: dir,
      });
      setResult(diffResult);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Schema diff analysis failed');
    } finally {
      setAnalyzing(false);
    }
  };

  useEffect(() => {
    fetchSchemaPresets()
      .then((list) => {
        setPresets(list);
        if (list.length > 0) {
          const first = list[0];
          setSelectedPresetId(first.id);
          setMode(first.mode);
          setDirection(first.direction);
          setBaselineText(first.baselineText);
          setCandidateText(first.candidateText);
          void executeDiff(first.baselineText, first.candidateText, first.mode, first.direction);
        }
      })
      .catch((err) => {
        setError(err instanceof Error ? err.message : 'Failed to load presets');
      });
  }, []);

  const handleLoadPreset = (presetId: string) => {
    setSelectedPresetId(presetId);
    const preset = presets.find((p) => p.id === presetId);
    if (!preset) return;
    setMode(preset.mode);
    setDirection(preset.direction);
    setBaselineText(preset.baselineText);
    setCandidateText(preset.candidateText);
    setSeverityFilter('ALL');
    void executeDiff(preset.baselineText, preset.candidateText, preset.mode, preset.direction);
  };

  const handleFormat = (which: 'baseline' | 'candidate') => {
    try {
      if (which === 'baseline') {
        setBaselineText(JSON.stringify(JSON.parse(baselineText), null, 2));
      } else {
        setCandidateText(JSON.stringify(JSON.parse(candidateText), null, 2));
      }
      setError(null);
    } catch {
      setError(`Cannot format ${which}: invalid JSON syntax`);
    }
  };

  const handleLoadFromRequest = (which: 'baseline' | 'candidate', reqId: string) => {
    const found = jsonCapturedRequests.find((r) => r.id === reqId);
    if (!found) return;
    const formatted = JSON.stringify(found.parsedJson, null, 2);
    if (which === 'baseline') {
      setBaselineText(formatted);
    } else {
      setCandidateText(formatted);
    }
  };

  const filteredChanges = useMemo(() => {
    if (!result) return [];
    if (severityFilter === 'ALL') return result.changes;
    return result.changes.filter((c) => c.severity === severityFilter);
  }, [result, severityFilter]);

  return (
    <div className="wt-schema-layout">
      {/* Control Strip */}
      <div className="wt-schema-toolbar">
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <Sparkles size={14} color="#1D4ED8" />
            <span style={{ fontWeight: 700, fontSize: 12.5 }}>Preset:</span>
          </div>
          <select
            className="wt-select"
            style={{ minWidth: 260 }}
            value={selectedPresetId}
            onChange={(e) => handleLoadPreset(e.target.value)}
          >
            {presets.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>

          <select
            className="wt-select"
            value={mode}
            onChange={(e) => setMode(e.target.value as SchemaInputMode)}
            title="Schema extraction mode"
          >
            <option value="auto">Mode: Auto-Detect</option>
            <option value="payload">Mode: Infer from JSON Payloads</option>
            <option value="schema">Mode: Explicit JSON Schema</option>
          </select>

          <select
            className="wt-select"
            value={direction}
            onChange={(e) => {
              const nextDir = e.target.value as SchemaDirection;
              setDirection(nextDir);
              void executeDiff(baselineText, candidateText, mode, nextDir);
            }}
            title="Contract compatibility direction"
          >
            <option value="response">Direction: Response (Producer → Consumer)</option>
            <option value="request">Direction: Request (Client → Server)</option>
          </select>
        </div>

        <button
          className="wt-btn wt-btn-primary"
          onClick={() => void executeDiff(baselineText, candidateText, mode, direction)}
          disabled={analyzing}
        >
          <GitCompareArrows size={14} />
          {analyzing ? 'Analyzing...' : 'Analyze Compatibility'}
        </button>
      </div>

      {error && (
        <div className="wt-badge tone-danger" style={{ padding: '9px 12px' }}>
          {error}
        </div>
      )}

      {/* Dual-Pane Baseline vs Candidate Editor */}
      <div className="wt-schema-editors">
        <div className="wt-card">
          <div className="wt-card-header">
            <span className="wt-card-title">
              Baseline Contract / Payload (v1)
              {result && (
                <span className="wt-badge tone-neutral">
                  {result.resolvedMode.baseline}
                </span>
              )}
            </span>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              {jsonCapturedRequests.length > 0 && (
                <select
                  className="wt-select"
                  style={{ height: 26, fontSize: 11.5, maxWidth: 180 }}
                  value=""
                  onChange={(e) => {
                    if (e.target.value) handleLoadFromRequest('baseline', e.target.value);
                  }}
                >
                  <option value="">Import captured body...</option>
                  {jsonCapturedRequests.map((r) => (
                    <option key={r.id} value={r.id}>
                      {r.method} {r.path}
                    </option>
                  ))}
                </select>
              )}
              <button
                type="button"
                className="wt-btn wt-btn-sm"
                onClick={() => handleFormat('baseline')}
              >
                Format
              </button>
            </div>
          </div>
          <textarea
            className="wt-editor-textarea"
            value={baselineText}
            onChange={(e) => setBaselineText(e.target.value)}
            spellCheck={false}
          />
        </div>

        <div className="wt-card">
          <div className="wt-card-header">
            <span className="wt-card-title">
              Candidate Contract / Payload (v2)
              {result && (
                <span className="wt-badge tone-neutral">
                  {result.resolvedMode.candidate}
                </span>
              )}
            </span>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              {jsonCapturedRequests.length > 0 && (
                <select
                  className="wt-select"
                  style={{ height: 26, fontSize: 11.5, maxWidth: 180 }}
                  value=""
                  onChange={(e) => {
                    if (e.target.value) handleLoadFromRequest('candidate', e.target.value);
                  }}
                >
                  <option value="">Import captured body...</option>
                  {jsonCapturedRequests.map((r) => (
                    <option key={r.id} value={r.id}>
                      {r.method} {r.path}
                    </option>
                  ))}
                </select>
              )}
              <button
                type="button"
                className="wt-btn wt-btn-sm"
                onClick={() => handleFormat('candidate')}
              >
                Format
              </button>
            </div>
          </div>
          <textarea
            className="wt-editor-textarea"
            value={candidateText}
            onChange={(e) => setCandidateText(e.target.value)}
            spellCheck={false}
          />
        </div>
      </div>

      {/* Verdict & JSONPath Compatibility Report */}
      {result && (
        <>
          <div
            className={`wt-verdict-banner ${
              result.verdict === 'BREAKING_CHANGES_DETECTED' ? 'breaking' : 'compatible'
            }`}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
              {result.verdict === 'BREAKING_CHANGES_DETECTED' ? (
                <AlertTriangle size={20} />
              ) : (
                <CheckCircle2 size={20} />
              )}
              <div>
                <div className="mono" style={{ fontWeight: 700, fontSize: 14 }}>
                  {result.verdict}
                </div>
                <div style={{ fontSize: 12, opacity: 0.9 }}>
                  {result.verdict === 'BREAKING_CHANGES_DETECTED'
                    ? `${result.summary.breaking} breaking change(s) detected in ${result.direction} contract.`
                    : `No breaking changes detected (${result.summary.warning} warnings, ${result.summary.nonBreaking} additive/compatible changes).`}
                </div>
              </div>
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
              <button
                className={`wt-filter-chip ${severityFilter === 'ALL' ? 'active' : ''}`}
                onClick={() => setSeverityFilter('ALL')}
              >
                All ({result.summary.total})
              </button>
              <button
                className={`wt-filter-chip ${severityFilter === 'BREAKING' ? 'active' : ''}`}
                onClick={() => setSeverityFilter('BREAKING')}
              >
                Breaking ({result.summary.breaking})
              </button>
              <button
                className={`wt-filter-chip ${severityFilter === 'WARNING' ? 'active' : ''}`}
                onClick={() => setSeverityFilter('WARNING')}
              >
                Warning ({result.summary.warning})
              </button>
              <button
                className={`wt-filter-chip ${severityFilter === 'NON_BREAKING' ? 'active' : ''}`}
                onClick={() => setSeverityFilter('NON_BREAKING')}
              >
                Non-Breaking ({result.summary.nonBreaking})
              </button>
            </div>
          </div>

          <div className="wt-card">
            <div className="wt-card-header">
              <span className="wt-card-title">
                JSONPath Compatibility Report ({filteredChanges.length})
              </span>
              <span className="mono" style={{ fontSize: 11, color: '#6B7280' }}>
                Direction: {result.direction}
              </span>
            </div>

            {filteredChanges.length === 0 ? (
              <div className="wt-empty-state" style={{ padding: '26px 16px' }}>
                {result.summary.total === 0
                  ? 'Baseline and Candidate schemas are structurally identical.'
                  : 'No changes match the selected severity filter.'}
              </div>
            ) : (
              <div>
                {filteredChanges.map((change) => (
                  <div key={change.id} className="wt-change-row">
                    <div
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: 10,
                        flexWrap: 'wrap',
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                        <SeverityBadge severity={change.severity} />
                        <span
                          className="mono"
                          style={{
                            fontWeight: 700,
                            fontSize: 12.5,
                            color: '#111827',
                            background: '#F1F3F6',
                            padding: '2px 7px',
                            borderRadius: 4,
                            border: '1px solid #DFE3EA',
                          }}
                        >
                          {change.path}
                        </span>
                        <span className="wt-badge tone-neutral">{change.ruleCode}</span>
                      </div>

                      <div
                        className="mono"
                        style={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: 6,
                          fontSize: 11.5,
                        }}
                      >
                        <span className="wt-badge tone-neutral">{change.before}</span>
                        <ArrowRight size={12} color="#6B7280" />
                        <span className="wt-badge tone-info">{change.after}</span>
                      </div>
                    </div>

                    <div style={{ fontSize: 12.5, color: '#4B5563' }}>{change.message}</div>
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="wt-card">
            <div
              className="wt-card-header"
              style={{ cursor: 'pointer' }}
              onClick={() => setShowNormalizedSchemas((v) => !v)}
            >
              <span className="wt-card-title">
                {showNormalizedSchemas ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                Inferred / Normalized JSON Schemas
              </span>
              <span className="mono" style={{ fontSize: 11, color: '#6B7280' }}>
                Click to {showNormalizedSchemas ? 'collapse' : 'inspect'}
              </span>
            </div>
            {showNormalizedSchemas && (
              <div className="wt-split-grid" style={{ padding: 12 }}>
                <div className="wt-card">
                  <div className="wt-card-header">
                    <span className="wt-card-title">Normalized Baseline Schema</span>
                  </div>
                  <pre className="wt-code-block" style={{ maxHeight: 280 }}>
                    {JSON.stringify(result.baselineSchema, null, 2)}
                  </pre>
                </div>
                <div className="wt-card">
                  <div className="wt-card-header">
                    <span className="wt-card-title">Normalized Candidate Schema</span>
                  </div>
                  <pre className="wt-code-block" style={{ maxHeight: 280 }}>
                    {JSON.stringify(result.candidateSchema, null, 2)}
                  </pre>
                </div>
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
}
