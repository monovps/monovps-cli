import createClient, { type Client } from 'openapi-fetch';

import { signRequest, type SigningCredential } from './signer';

export type PlatformClientOptions = Readonly<{
  baseUrl: string;
  credential: SigningCredential;
  /** Safe correlation identifier forwarded upstream as `x-correlation-id`. */
  correlationId: string;
  fetch?: (request: Request) => Promise<Response>;
  now?: () => number;
}>;

export function createSignedTenantClient<
  Paths extends {} = Record<string, Record<'get' | 'post' | 'delete', unknown>>,
>(options: PlatformClientOptions): Client<Paths> {
  const upstreamFetch = options.fetch ?? ((request: Request) => globalThis.fetch(request));
  const client = createClient<Paths>({
    baseUrl: options.baseUrl,
    fetch: upstreamFetch,
  });

  client.use({
    async onRequest({ request }) {
      const headers = new Headers(request.headers);
      headers.set('accept', 'application/json');
      headers.set('x-correlation-id', options.correlationId);
      const timestamp = String(options.now?.() ?? Date.now());
      return signRequest(new Request(request, { headers }), options.credential, timestamp);
    },
  });

  return client;
}
