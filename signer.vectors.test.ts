import { describe, expect, it } from 'vitest';

import fixture from './fixtures/tenant-hmac-vectors.json';

import {
  buildCanonicalRequest,
  isCanonicalTimestamp,
  isTimestampWithinSkew,
  signCanonicalRequest,
  signRequest,
} from './src/tenant/signer';

type VectorBody = Readonly<{ state: 'absent' }> | Readonly<{ state: 'present'; utf8Text: string }>;

type VectorView = Readonly<{
  method: string;
  url: string;
  headers: ReadonlyArray<readonly [string, string]>;
  body: VectorBody;
}>;

type Vector = Readonly<{
  name: string;
  outcome: 'accept' | 'reject';
  request: VectorView;
  /** Tamper vectors publish only the elements that differ from `request`. */
  signed?: Partial<VectorView>;
  expected: Readonly<{
    normalizedPath: string;
    normalizedQuery: string;
    canonicalBodyText: string;
    bodyHashHex: string;
    canonicalRequest: string;
    signatureHex: string;
    rejection?: Readonly<{ status: number; code: string; detail: string }>;
  }>;
}>;

const vectors = fixture.vectors as unknown as ReadonlyArray<Vector>;
const credential = fixture.credential;

function headerValue(view: VectorView, name: string): string {
  return view.headers.find(([headerName]) => headerName.toLowerCase() === name)?.[1] ?? '';
}

function bodyText(body: VectorBody): string | undefined {
  return body.state === 'present' ? body.utf8Text : undefined;
}

async function canonicalize(view: VectorView) {
  return buildCanonicalRequest({
    method: view.method,
    url: view.url,
    timestamp: headerValue(view, fixture.timestampHeader),
    headers: new Headers(view.headers.map(([name, value]) => [name, value])),
    bodyText: bodyText(view.body),
  });
}

describe('tenant HMAC signer conformance', () => {
  it('targets the pinned protocol revision', () => {
    expect(fixture.protocolVersion).toBe('tenant-hmac-v1');
    expect(fixture.algorithm).toBe('HMAC-SHA-256');
    expect(fixture.signatureEncoding).toBe('hex');
    expect(fixture.signatureHeader).toBe('x-signature');
    expect(fixture.timestampUnit).toBe('epoch_milliseconds');
    expect(vectors).toHaveLength(18);
  });

  it.each(vectors.map((vector) => [vector.name, vector] as const))(
    'reproduces the published canonical request and signature for %s',
    async (_name, vector) => {
      const canonical = await canonicalize({ ...vector.request, ...vector.signed });

      expect(canonical.normalizedPath).toBe(vector.expected.normalizedPath);
      expect(canonical.normalizedQuery).toBe(vector.expected.normalizedQuery);
      expect(canonical.canonicalBodyText).toBe(vector.expected.canonicalBodyText);
      expect(canonical.bodyHashHex).toBe(vector.expected.bodyHashHex);
      expect(canonical.canonicalRequest).toBe(vector.expected.canonicalRequest);

      const signature = await signCanonicalRequest(canonical.canonicalRequest, credential.secret);
      if (vector.name === 'tampered-signature-rejected') {
        expect(signature).not.toBe(vector.expected.signatureHex);
      } else {
        expect(signature).toBe(vector.expected.signatureHex);
      }
    },
  );

  it.each(
    vectors
      .filter((vector) => vector.signed !== undefined)
      .map((vector) => [vector.name, vector] as const),
  )('covers the tampered element of %s in the signature', async (_name, vector) => {
    const tampered = await canonicalize(vector.request);
    const signedSignature = await signCanonicalRequest(
      vector.expected.canonicalRequest,
      credential.secret,
    );
    const tamperedSignature = await signCanonicalRequest(
      tampered.canonicalRequest,
      credential.secret,
    );

    expect(tampered.canonicalRequest).not.toBe(vector.expected.canonicalRequest);
    expect(tamperedSignature).not.toBe(signedSignature);
    expect(vector.expected.rejection).toEqual({
      status: 403,
      code: 'forbidden',
      detail: 'Authentication failed',
    });
  });

  it('applies the timestamp grammar and skew window the platform enforces', () => {
    const malformed = vectors.find((vector) => vector.name === 'reject-malformed-timestamp');
    const inSeconds = vectors.find((vector) => vector.name === 'reject-timestamp-in-seconds');
    const accepted = vectors.find((vector) => vector.name === 'get-collection-with-query');
    if (!malformed || !inSeconds || !accepted) throw new Error('fixture vectors missing');

    const pinnedInstant = Number(headerValue(accepted.request, fixture.timestampHeader));
    const skew = fixture.timestampSkewToleranceMs;

    expect(isCanonicalTimestamp(headerValue(malformed.request, fixture.timestampHeader))).toBe(
      false,
    );
    expect(malformed.expected.rejection?.detail).toBe('Invalid timestamp');

    const secondsValue = headerValue(inSeconds.request, fixture.timestampHeader);
    expect(isCanonicalTimestamp(secondsValue)).toBe(true);
    expect(isTimestampWithinSkew(secondsValue, pinnedInstant, skew)).toBe(false);
    expect(inSeconds.expected.rejection?.detail).toBe('Request timestamp expired');

    expect(isTimestampWithinSkew(String(pinnedInstant), pinnedInstant + skew, skew)).toBe(true);
    expect(isTimestampWithinSkew(String(pinnedInstant), pinnedInstant + skew + 1, skew)).toBe(
      false,
    );
    for (const rejected of ['+1750000000000', '01750000000000', '0', '', '1e12', '1.5e12']) {
      expect(isCanonicalTimestamp(rejected)).toBe(false);
    }
    expect(isCanonicalTimestamp('9007199254740993')).toBe(false);
  });

  it('signs a live Request with the credential headers and keeps the body sendable', async () => {
    const vector = vectors.find((vector) => vector.name === 'post-action-with-idempotency-key');
    if (!vector) throw new Error('fixture vector missing');
    const timestamp = headerValue(vector.request, fixture.timestampHeader);
    const request = new Request(vector.request.url, {
      method: vector.request.method,
      headers: vector.request.headers
        .filter(([name]) => !['x-tenant-id', 'x-timestamp'].includes(name.toLowerCase()))
        .map(([name, value]) => [name, value]),
      body: bodyText(vector.request.body),
    });

    const signed = await signRequest(
      request,
      { keyId: credential.keyId, secret: credential.secret },
      timestamp,
    );

    expect(signed.headers.get('x-tenant-id')).toBe(credential.keyId);
    expect(signed.headers.get('x-timestamp')).toBe(timestamp);
    expect(signed.headers.get('x-signature')).toBe(vector.expected.signatureHex);
    await expect(signed.text()).resolves.toBe(bodyText(vector.request.body));
  });

  it('refuses to sign with a malformed key id or timestamp', async () => {
    const request = new Request('https://api.example.invalid/v1/resources');

    await expect(
      signRequest(request, { keyId: 'bad key id', secret: credential.secret }, '1750000000000'),
    ).rejects.toThrow('key id');
    await expect(
      signRequest(request, { keyId: credential.keyId, secret: credential.secret }, '1750000000'),
    ).resolves.toBeInstanceOf(Request);
    await expect(
      signRequest(
        request,
        { keyId: credential.keyId, secret: credential.secret },
        '+1750000000000',
      ),
    ).rejects.toThrow('timestamp');
  });
});
