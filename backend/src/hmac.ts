import crypto from 'node:crypto';
import type { HmacStatus } from './types.ts';

export interface HmacVerificationResult {
  status: HmacStatus;
  headerUsed: string | null;
}

const SIGNATURE_HEADER_CANDIDATES = [
  'x-wiretap-signature',
  'x-hub-signature-256',
  'stripe-signature',
  'x-signature-sha256',
  'x-signature',
] as const;

function safeHexEquals(expectedHex: string, candidateHex: string): boolean {
  const normalizedExpected = expectedHex.trim().toLowerCase();
  const normalizedCandidate = candidateHex.trim().toLowerCase();
  if (!/^[0-9a-f]+$/.test(normalizedCandidate)) {
    return false;
  }
  const a = Buffer.from(normalizedExpected, 'hex');
  const b = Buffer.from(normalizedCandidate, 'hex');
  if (a.length === 0 || a.length !== b.length) {
    return false;
  }
  return crypto.timingSafeEqual(a, b);
}

/**
 * Computes an HMAC-SHA256 hex digest formatted as `sha256=<hex>`.
 */
export function signWebhookHmac(rawBody: string | Buffer, secret: string): string {
  const digest = crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
  return `sha256=${digest}`;
}

/**
 * Computes a Stripe-style `t=<ts>,v1=<hex>` signature header for tests and quick-fire webhooks.
 */
export function signStripeStyleHmac(
  rawBody: string | Buffer,
  secret: string,
  timestampSeconds = Math.floor(Date.now() / 1000)
): string {
  const payload = typeof rawBody === 'string' ? rawBody : rawBody.toString('utf8');
  const signedPayload = `${timestampSeconds}.${payload}`;
  const digest = crypto.createHmac('sha256', secret).update(signedPayload).digest('hex');
  return `t=${timestampSeconds},v1=${digest}`;
}

/**
 * Verifies inbound webhook HMAC-SHA256 signatures against a bucket's signing secret.
 */
export function verifyWebhookHmac(
  headers: Record<string, string>,
  rawBody: Buffer,
  signingSecret: string | null
): HmacVerificationResult {
  if (!signingSecret || signingSecret.trim() === '') {
    return { status: 'UNCONFIGURED', headerUsed: null };
  }

  for (const headerName of SIGNATURE_HEADER_CANDIDATES) {
    const rawValue = headers[headerName];
    if (!rawValue) continue;

    if (headerName === 'stripe-signature') {
      const parts = rawValue.split(',').map((part) => part.trim());
      let timestamp: string | null = null;
      const v1Signatures: string[] = [];

      for (const part of parts) {
        const eqIdx = part.indexOf('=');
        if (eqIdx === -1) continue;
        const key = part.slice(0, eqIdx).trim();
        const val = part.slice(eqIdx + 1).trim();
        if (key === 't') timestamp = val;
        if (key === 'v1' && val) v1Signatures.push(val);
      }

      if (timestamp && v1Signatures.length > 0) {
        const signedPayload = `${timestamp}.${rawBody.toString('utf8')}`;
        const expected = crypto.createHmac('sha256', signingSecret).update(signedPayload).digest('hex');
        const matched = v1Signatures.some((sig) => safeHexEquals(expected, sig));
        return {
          status: matched ? 'VERIFIED' : 'INVALID',
          headerUsed: headerName,
        };
      }
      return { status: 'INVALID', headerUsed: headerName };
    }

    const stripped = rawValue.startsWith('sha256=') ? rawValue.slice('sha256='.length) : rawValue;
    const expected = crypto.createHmac('sha256', signingSecret).update(rawBody).digest('hex');
    return {
      status: safeHexEquals(expected, stripped) ? 'VERIFIED' : 'INVALID',
      headerUsed: headerName,
    };
  }

  return { status: 'MISSING', headerUsed: null };
}
