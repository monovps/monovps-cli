import { canonicalJson } from './canonical-json';

const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
export const BODYLESS_METHODS = new Set(['GET', 'HEAD']);
const CANONICAL_TIMESTAMP_PATTERN = /^[1-9][0-9]{0,15}$/;
const encoder = new TextEncoder();

function toHex(bytes: ArrayBuffer): string {
  return [...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

export function isCanonicalTimestamp(value: string): boolean {
  return CANONICAL_TIMESTAMP_PATTERN.test(value) && Number.isSafeInteger(Number(value));
}

export function isTimestampWithinSkew(
  value: string,
  nowMs: number,
  skewToleranceMs: number,
): boolean {
  return isCanonicalTimestamp(value) && Math.abs(nowMs - Number(value)) <= skewToleranceMs;
}

export function isMutatingMethod(method: string): boolean {
  return MUTATING_METHODS.has(method.toUpperCase());
}

export function canonicalBodyText(method: string, bodyText: string | undefined): string {
  if (BODYLESS_METHODS.has(method.toUpperCase())) return '';
  if (bodyText === undefined || bodyText.length === 0) return '';

  try {
    return canonicalJson(JSON.parse(bodyText));
  } catch {
    return canonicalJson(bodyText);
  }
}

export async function sha256Hex(text: string): Promise<string> {
  return toHex(await crypto.subtle.digest('SHA-256', encoder.encode(text)));
}

export async function signCanonicalRequest(
  canonicalRequest: string,
  secret: string,
): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  return toHex(await crypto.subtle.sign('HMAC', key, encoder.encode(canonicalRequest)));
}
