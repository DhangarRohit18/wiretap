import { useState } from 'react';
import { X, KeyRound } from 'lucide-react';
import { createBucket } from '../api';
import type { Bucket } from '../types';

interface NewBucketModalProps {
  onClose: () => void;
  onCreated: (bucket: Bucket) => void;
}

export function NewBucketModal({ onClose, onCreated }: NewBucketModalProps) {
  const [name, setName] = useState('');
  const [slug, setSlug] = useState('');
  const [description, setDescription] = useState('');
  const [signingSecret, setSigningSecret] = useState(
    () => `whsec_${Math.random().toString(36).slice(2, 12)}`
  );
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleNameChange = (value: string) => {
    setName(value);
    const autoSlug = value
      .toLowerCase()
      .trim()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '');
    setSlug(autoSlug);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setSubmitting(true);
    try {
      const created = await createBucket({
        name: name.trim(),
        slug: slug.trim(),
        description: description.trim(),
        signingSecret: signingSecret.trim() || null,
      });
      onCreated(created);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create bucket');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="wt-modal-backdrop" onClick={onClose}>
      <div className="wt-modal" onClick={(e) => e.stopPropagation()}>
        <div className="wt-modal-header">
          <div style={{ fontWeight: 700, fontSize: 14 }}>Create Webhook Sink Bucket</div>
          <button className="wt-btn wt-btn-ghost wt-btn-sm" onClick={onClose}>
            <X size={15} />
          </button>
        </div>
        <form onSubmit={handleSubmit}>
          <div className="wt-modal-body">
            {error && (
              <div className="wt-badge tone-danger" style={{ padding: '7px 10px' }}>
                {error}
              </div>
            )}
            <div className="wt-form-grid-2">
              <div className="wt-field">
                <label className="wt-field-label">Bucket Name</label>
                <input
                  className="wt-input"
                  placeholder="e.g. GitHub Actions Webhooks"
                  value={name}
                  onChange={(e) => handleNameChange(e.target.value)}
                  required
                />
              </div>
              <div className="wt-field">
                <label className="wt-field-label">URL Slug (/sink/:slug)</label>
                <input
                  className="wt-input mono"
                  placeholder="github-actions"
                  value={slug}
                  onChange={(e) => setSlug(e.target.value.toLowerCase())}
                  pattern="[a-z0-9-]{2,64}"
                  required
                />
              </div>
            </div>
            <div className="wt-field">
              <label className="wt-field-label">Description</label>
              <input
                className="wt-input"
                placeholder="Captures CI workflow events and verifies HMAC-SHA256"
                value={description}
                onChange={(e) => setDescription(e.target.value)}
              />
            </div>
            <div className="wt-field">
              <label className="wt-field-label">
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                  <KeyRound size={12} /> HMAC-SHA256 Signing Secret (optional)
                </span>
              </label>
              <input
                className="wt-input mono"
                placeholder="Leave blank to disable HMAC checks"
                value={signingSecret}
                onChange={(e) => setSigningSecret(e.target.value)}
              />
            </div>
          </div>
          <div className="wt-modal-footer">
            <button type="button" className="wt-btn" onClick={onClose}>
              Cancel
            </button>
            <button type="submit" className="wt-btn wt-btn-primary" disabled={submitting}>
              {submitting ? 'Creating...' : 'Create Bucket'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
