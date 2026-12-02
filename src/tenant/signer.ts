import {
  BODYLESS_METHODS,
  sha256Hex,
  canonicalBodyText,
  isCanonicalTimestamp,
  isTimestampWithinSkew,
  isMutatingMethod,
  signCanonicalRequest,
} from './signing-primitives';

/**
 * Tenant HMAC request signing, protocol `tenant-hmac-v1`.
 * The included conformance vectors cover the client request format.
 */

export const TENANT_ID_HEADER = 'x-tenant-id';
export const TIMESTAMP_HEADER = 'x-timestamp';
export const SIGNATURE_HEADER = 'x-signature';
export const IDEMPOTENCY_KEY_HEADER = 'idempotency-key';

export const TENANT_KEY_ID_PATTERN = /^[a-zA-Z0-9_-]{1,128}$/;

export type SigningCredential = Readonly<{
  keyId: string;
  secret: string;
}>;

export type CanonicalRequestInput = Readonly<{
  method: string;
  url: string;
  timestamp: string;
  headers: Headers;
  bodyText: string | undefined;
}>;

export type CanonicalRequest = Readonly<{
  normalizedPath: string;
  normalizedQuery: string;
  canonicalBodyText: string;
  bodyHashHex: string;
  canonicalRequest: string;
}>;

function selectSignedHeaders(method: string, headers: Headers): string[] {
  const lines: string[] = [];
  const tenantId = headers.get(TENANT_ID_HEADER);
  if (tenantId !== null) lines.push(`${TENANT_ID_HEADER}:${tenantId.trim()}`);

  const idempotencyKey = headers.get(IDEMPOTENCY_KEY_HEADER);
  if (isMutatingMethod(method) && idempotencyKey !== null && idempotencyKey.trim().length > 0) {
    lines.push(`${IDEMPOTENCY_KEY_HEADER}:${idempotencyKey.trim()}`);
  }

  return lines.sort();
}

export async function buildCanonicalRequest(
  input: CanonicalRequestInput,
): Promise<CanonicalRequest> {
  const method = input.method.toUpperCase();
  const url = new URL(input.url);
  const bodyTextForHash = canonicalBodyText(method, input.bodyText);
  const bodyHashHex = bodyTextForHash.length === 0 ? '' : await sha256Hex(bodyTextForHash);
  const canonicalRequest = [
    method,
    `${url.pathname}${url.search}`,
    input.timestamp,
    selectSignedHeaders(method, input.headers).join('\n'),
    bodyHashHex,
    '',
  ].join('\n');

  return {
    normalizedPath: url.pathname,
    normalizedQuery: url.search,
    canonicalBodyText: bodyTextForHash,
    bodyHashHex,
    canonicalRequest,
  };
}

/**
 * Returns a copy of `request` carrying `x-tenant-id`, `x-timestamp`, and `x-signature`. The body is
 * read from a clone so the returned request remains sendable.
 */
export async function signRequest(
  request: Request,
  credential: SigningCredential,
  timestamp: string,
): Promise<Request> {
  if (!TENANT_KEY_ID_PATTERN.test(credential.keyId)) {
    throw new Error('Tenant key id does not match the platform key id format.');
  }
  if (!isCanonicalTimestamp(timestamp)) {
    throw new Error('Signing timestamp is not a canonical epoch-millisecond string.');
  }

  const headers = new Headers(request.headers);
  headers.set(TENANT_ID_HEADER, credential.keyId);
  headers.set(TIMESTAMP_HEADER, timestamp);
  headers.delete(SIGNATURE_HEADER);

  const bodyText = BODYLESS_METHODS.has(request.method.toUpperCase())
    ? undefined
    : await request.clone().text();
  const canonical = await buildCanonicalRequest({
    method: request.method,
    url: request.url,
    timestamp,
    headers,
    bodyText,
  });
  headers.set(
    SIGNATURE_HEADER,
    await signCanonicalRequest(canonical.canonicalRequest, credential.secret),
  );

  return new Request(request, { headers });
}

export {
  canonicalBodyText,
  isCanonicalTimestamp,
  isTimestampWithinSkew,
  isMutatingMethod,
  signCanonicalRequest,
};
