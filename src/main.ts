import { AsyncLocalStorage } from 'node:async_hooks';
import { parseArgs, isDeepStrictEqual } from 'node:util';
import { spawn } from 'node:child_process';
import { isIP } from 'node:net';
import { version } from '../package.json';
import { randomUUID, createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { mkdir, readFile, writeFile, chmod, unlink, lstat, rename, open } from 'node:fs/promises';
import { constants } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import { createSignedTenantClient as createPlatformClient } from './tenant/client-transport';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';

type Obj = Record<string, any>;
const configDir = join(homedir(), '.config', 'monovps');
const credentialsPath = join(configDir, 'credentials.json');
class CliError extends Error {
  constructor(
    public code: string,
    message: string,
    public exit = 1,
    public correlationId?: string,
    public extra?: unknown,
    public status?: number,
  ) {
    super(message);
  }
}
const fail = (message: string): never => {
  throw new CliError('usage', message, 2);
};
function baseUrl() {
  let url: URL;
  try {
    url = new URL(process.env.MONOVPS_API_URL || 'https://api.monovps.com');
  } catch {
    return fail('Invalid API URL');
  }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && url.hostname === 'localhost'))
    fail('API URL must use HTTPS (HTTP is allowed only on localhost)');
  if (url.username || url.password || url.search || url.hash) fail('Invalid API URL');
  return url.toString().replace(/\/$/, '');
}
type CallContext = {
  creds?: Promise<{ keyId: string; secret: string }>;
  signal?: AbortSignal;
  fileIdentity?: string;
};
const context = new AsyncLocalStorage<CallContext>();
function credentials() {
  const ctx = context.getStore();
  if (!ctx) return readCredentials();
  return (ctx.creds ??= readCredentials());
}
function checkCancelled() {
  if (context.getStore()?.signal?.aborted) throw new CliError('cancelled', 'Request cancelled');
}
async function readCredentials() {
  const { MONOVPS_API_KEY_ID: keyId, MONOVPS_API_SECRET: secret } = process.env;
  if (keyId !== undefined || secret !== undefined) {
    if (!keyId || !secret)
      throw new CliError('auth', 'Both credential environment variables are required', 3);
    return { keyId, secret };
  }
  try {
    const fd = await open(credentialsPath, constants.O_RDONLY | constants.O_NOFOLLOW);
    let c: Obj;
    try {
      const st = await fd.stat();
      if (!st.isFile() || st.mode & 0o077 || (process.getuid && st.uid !== process.getuid()))
        throw new CliError('auth', 'Unsafe credentials file ownership or permissions', 3);
      c = JSON.parse(await fd.readFile('utf8'));
      const ctx = context.getStore();
      if (ctx) ctx.fileIdentity = `${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
    } finally {
      await fd.close();
    }
    if (c.origin !== baseUrl())
      throw new CliError(
        'auth',
        'Stored credentials belong to a different API origin; log in again',
        3,
      );
    if (typeof c.keyId === 'string' && typeof c.secret === 'string' && c.keyId && c.secret)
      return { keyId: c.keyId, secret: c.secret };
  } catch (e) {
    if (e instanceof CliError) throw e;
  }
  throw new CliError('auth', 'Run monovps login or set credential environment variables', 3);
}
function exitFor(status: number, code: string) {
  if (code === 'scope_denied') return 3;
  if (/quota|limit_exceeded/.test(code) && !/rate/.test(code)) return 5;
  if (status === 429 || /rate.?limit/.test(code)) return 1;
  if (status === 404) return 4;
  if (
    status === 402 ||
    (/wallet_balance_insufficient|wallet_topup_required|quota|limit_exceeded/.test(code) &&
      !/rate/.test(code))
  )
    return 5;
  if (status === 401 || status === 403) return 3;
  return 1;
}
let debug = false;
// Browsing never reads local credentials or signs a request.
async function publicCatalog(noun: string, query: Obj) {
  const url = new URL(`${baseUrl()}/v1/public/catalog/${noun}`);
  for (const [name, value] of Object.entries(query)) url.searchParams.set(name, String(value));
  let response: Response;
  try {
    response = await fetch(
      new Request(url, { redirect: 'manual', signal: AbortSignal.timeout(15000) }),
    );
  } catch {
    throw new CliError('network', 'Catalog is temporarily unavailable');
  }
  if (response.status >= 300 && response.status < 400)
    throw new CliError('redirect', 'API redirects are not followed');
  const body = (await response.json().catch(() => ({}))) as Obj;
  if (!response.ok) {
    const item = body.errors?.[0] ?? {};
    const retry = response.headers.get('retry-after');
    throw new CliError(
      item.code ?? 'api_error',
      `${item.detail ?? 'Catalog request failed'}${retry ? `; retry after ${retry} seconds` : ''}`,
      exitFor(response.status, item.code ?? ''),
      body.meta?.correlationId,
      undefined,
      response.status,
    );
  }
  return body;
}

async function request(
  method: 'GET' | 'POST' | 'DELETE',
  path: string,
  query?: Obj,
  body?: Obj,
  key?: string,
  credential?: { keyId: string; secret: string },
  deadline?: number,
): Promise<any> {
  const creds = credential ?? (await credentials());
  const client = createPlatformClient({
    baseUrl: baseUrl(),
    credential: creds,
    correlationId: randomUUID(),
    fetch: (req: Request) => {
      checkCancelled();
      const signals = [
        req.signal,
        context.getStore()?.signal,
        deadline ? AbortSignal.timeout(Math.max(1, deadline - Date.now())) : undefined,
      ].filter((s): s is AbortSignal => !!s);
      return fetch(new Request(req, { redirect: 'manual', signal: AbortSignal.any(signals) }));
    },
  });
  const id = method === 'GET' ? undefined : key || randomUUID();
  let ambiguousBefore = false;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      if (debug) console.error(`${method} request${id ? ` idempotency-key=${id}` : ''}`);
      const options: Obj = {
        params: { query },
        headers: id ? { 'idempotency-key': id } : undefined,
      };
      if (body !== undefined) options.body = body;
      // The operation is chosen at runtime after validating the command's arguments.
      if (method !== 'GET') {
        checkCancelled();
        const identity = context.getStore()?.fileIdentity;
        if (identity) {
          const st = await lstat(credentialsPath).catch(() => undefined);
          if (!st || `${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}` !== identity)
            throw new CliError('auth', 'Credentials changed during this call; retry', 3);
        }
        checkCancelled();
      }
      const call = (client as any)[method](path, options);
      const result = deadline
        ? await Promise.race([
            call,
            new Promise<never>((_, reject) => {
              const timer = setTimeout(
                () => reject(new CliError('wait_timeout', 'Status request timed out')),
                Math.max(1, deadline - Date.now()),
              );
              timer.unref();
            }),
          ])
        : await call;
      if (result.response.ok) return result.data;
      if (result.response.status >= 300 && result.response.status < 400)
        throw new CliError(
          'redirect_refused',
          'API redirect refused',
          1,
          undefined,
          undefined,
          result.response.status,
        );
      const envelope = result.error ?? {};
      const item = envelope.errors?.[0] ?? envelope.error ?? {};
      const code = item.code ?? 'api_error';
      if (
        method === 'GET' &&
        (result.response.status === 429 ||
          (result.response.status === 503 && !!result.response.headers.get('retry-after'))) &&
        !/quota|limit_exceeded/.test(code.replace(/rate.?limit.*/, '')) &&
        attempt < 2
      ) {
        const hint = result.response.headers.get('retry-after');
        const seconds = hint && /^\d+(?:\.\d+)?$/.test(hint) ? Number(hint) : NaN;
        const parsedDate = hint ? Date.parse(hint) : NaN;
        const ms = Number.isFinite(seconds)
          ? seconds * 1000
          : Number.isFinite(parsedDate)
            ? Math.max(0, parsedDate - Date.now())
            : 250 * (attempt + 1);
        if (deadline && Date.now() + ms >= deadline)
          throw new CliError(
            'wait_timeout',
            `Retry after ${ms / 1000} seconds exceeds the wait deadline`,
            1,
            envelope.meta?.correlationId,
            { retryAfterSeconds: ms / 1000 },
            result.response.status,
          );
        if (deadline || ms <= 5000) {
          await new Promise((r) => setTimeout(r, ms));
          continue;
        }
      }
      if (method !== 'GET' && result.response.status >= 500) {
        ambiguousBefore = true;
        if (attempt < 2) {
          await new Promise((r) =>
            setTimeout(
              r,
              deadline
                ? Math.min(250 * (attempt + 1), Math.max(0, deadline - Date.now()))
                : 250 * (attempt + 1),
            ),
          );
          if (deadline && Date.now() >= deadline)
            throw new CliError('wait_timeout', 'Status request timed out');
          continue;
        }
        throw new CliError(
          'request_ambiguous',
          `Request outcome unknown; recovery idempotency key: ${id}`,
          1,
          envelope.meta?.correlationId,
        );
      }
      if (code === 'request_in_progress') {
        if (method !== 'GET') ambiguousBefore = true;
        if (attempt < 2) {
          await new Promise((r) =>
            setTimeout(
              r,
              deadline
                ? Math.min(250 * (attempt + 1), Math.max(0, deadline - Date.now()))
                : 250 * (attempt + 1),
            ),
          );
          if (deadline && Date.now() >= deadline)
            throw new CliError('wait_timeout', 'Status request timed out');
          continue;
        }
        throw new CliError(
          code,
          `Request still in progress; recovery idempotency key: ${id}`,
          1,
          envelope.meta?.correlationId,
        );
      }
      const detail = String(item.detail ?? item.message ?? 'API request failed')
        .split(creds.secret)
        .join('[REDACTED]');
      const ambiguousDelete =
        method === 'DELETE' && code === 'conflict' && detail.includes('termination was dispatched');
      const retryHeader = result.response.headers.get('retry-after');
      const retrySeconds =
        retryHeader && /^\d+(?:\.\d+)?$/.test(retryHeader)
          ? Number(retryHeader)
          : retryHeader && Number.isFinite(Date.parse(retryHeader))
            ? Math.max(0, (Date.parse(retryHeader) - Date.now()) / 1000)
            : undefined;
      const metadata =
        code === 'traffic_settlement_confirmation_required'
          ? envelope.meta
          : retrySeconds !== undefined &&
              (result.response.status === 429 || result.response.status === 503)
            ? { retryAfterSeconds: retrySeconds }
            : undefined;
      throw new CliError(
        code,
        ambiguousDelete
          ? `${detail} Outcome requires reconciliation; recovery idempotency key: ${id}`
          : detail,
        exitFor(result.response.status, code),
        envelope.meta?.correlationId,
        metadata,
        result.response.status,
      );
    } catch (error) {
      if (deadline && Date.now() >= deadline)
        throw new CliError('wait_timeout', 'Status request timed out');
      if (error instanceof CliError) {
        if (ambiguousBefore) {
          const ambiguous = new CliError(
            'request_ambiguous',
            `An earlier write attempt may have committed; recovery idempotency key: ${id}`,
            1,
            error.correlationId,
            error.extra,
            error.status,
          ) as CliError & { ambiguousBefore?: boolean };
          ambiguous.ambiguousBefore = true;
          throw ambiguous;
        }
        throw error;
      }
      if (method !== 'GET') ambiguousBefore = true;
      if (attempt < 2) {
        await new Promise((r) =>
          setTimeout(
            r,
            deadline
              ? Math.min(250 * (attempt + 1), Math.max(0, deadline - Date.now()))
              : 250 * (attempt + 1),
          ),
        );
        if (deadline && Date.now() >= deadline)
          throw new CliError('wait_timeout', 'Status request timed out');
        continue;
      }
      throw new CliError(
        'request_ambiguous',
        `Request outcome unknown${id ? `; recovery idempotency key: ${id}` : ''}`,
        1,
      );
    }
  }
}
async function prompt(label: string, secret = false): Promise<string> {
  if (!process.stdin.isTTY || !process.stderr.isTTY) fail('Interactive terminal required');
  if (!secret) {
    const rl = createInterface({ input: process.stdin, output: process.stderr });
    try {
      return (await rl.question(label)).trim();
    } finally {
      rl.close();
    }
  }
  // Disable terminal echo while reading the one-time secret.
  process.stdin.setRawMode(true);
  process.stderr.write(label);
  return await new Promise<string>((resolve, reject) => {
    let value = '';
    const onData = (chunk: Buffer) => {
      for (const c of chunk.toString()) {
        if (c === '\u0003') {
          cleanup();
          reject(new Error('Interrupted'));
          return;
        }
        if (c === '\r' || c === '\n') {
          cleanup();
          resolve(value);
          return;
        }
        if (c === '\u007f') value = value.slice(0, -1);
        else value += c;
      }
    };
    const cleanup = () => {
      process.stdin.off('data', onData);
      process.stdin.pause();
      process.stdin.setRawMode(false);
      process.stderr.write('\n');
    };
    process.stdin.on('data', onData);
    process.stdin.resume();
  });
}
async function confirm(text: string, yes: boolean, expected?: string) {
  if (yes) return;
  if (!process.stdin.isTTY || !process.stderr.isTTY) {
    fail('Confirmation required; use --yes in non-interactive mode');
  }
  const answer = await prompt(
    expected ? `${text} Type ${expected} to confirm: ` : `${text} [y/N] `,
  );
  if (expected ? answer !== expected : !/^y(es)?$/i.test(answer))
    throw new CliError('approval_refused', 'Confirmation refused', 2);
}
function printTable(rows: Obj[]) {
  const cols = [...new Set(rows.flatMap((r) => Object.keys(r)))];
  const cell = (v: unknown) => (v == null ? '-' : String(v));
  const widths = cols.map((c) => Math.max(c.length, ...rows.map((r) => cell(r[c]).length)));
  const line = (vals: string[]) =>
    vals
      .map((v, i) => v.padEnd(widths[i]))
      .join('  ')
      .trimEnd();
  console.log(line(cols.map((c) => c.toUpperCase())));
  for (const r of rows) console.log(line(cols.map((c) => cell(r[c]))));
}
function output(data: any, json: boolean, servers = false) {
  if (json) {
    console.log(JSON.stringify(redactMcp(data ?? null)));
    return;
  }
  data = redactMcp(data);
  const rows = data?.data ?? data;
  if (Array.isArray(rows)) {
    if (!rows.length) {
      console.log('(none)');
      return;
    }
    printTable(
      rows.map((row: any) =>
        servers
          ? {
              id: row.id,
              name: row.spec?.hostname,
              status: row.status?.phase,
              location: row.spec?.canonicalLocationCode,
              plan: row.spec?.planProviderId,
              IPv4: row.status?.ips?.find(primaryIPv4)?.address,
              created:
                typeof row.createdAt === 'number'
                  ? new Date(row.createdAt).toISOString().slice(0, 16).replace('T', ' ')
                  : row.createdAt,
            }
          : Object.fromEntries(
              Object.entries(row).filter(([, v]) => v === null || typeof v !== 'object'),
            ),
      ),
    );
    if (data?.meta?.nextCursor != null) console.log(`Next cursor: ${data.meta.nextCursor}`);
  } else console.log(JSON.stringify(rows, null, 2));
}
const options = {
  auto: { type: 'boolean' },
  'max-attempts': { type: 'string' },
  requirements: { type: 'string' },
  sort: { type: 'string' },
  help: { type: 'boolean', short: 'h' },
  version: { type: 'boolean', short: 'V' },
  output: { type: 'string', short: 'o' },
  json: { type: 'boolean' },
  'min-cpu': { type: 'string' },
  'min-ram': { type: 'string' },
  debug: { type: 'boolean' },
  location: { type: 'string' },
  plan: { type: 'string' },
  image: { type: 'string' },
  provider: { type: 'string' },
  name: { type: 'string' },
  hostname: { type: 'string' },
  'no-ssh-key': { type: 'boolean' },
  'approve-quote': { type: 'string' },
  replay: { type: 'boolean' },
  user: { type: 'string' },
  identity: { type: 'string', short: 'i' },
  print: { type: 'boolean' },
  'print-command': { type: 'boolean' },
  'ssh-key': { type: 'string', multiple: true },
  'public-key-file': { type: 'string' },
  'dry-run': { type: 'boolean' },
  wait: { type: 'boolean' },
  yes: { type: 'boolean' },
  bypass: { type: 'boolean' },
  'allow-agent-confirm': { type: 'boolean' },
  'allow-write': { type: 'boolean' },
  timeout: { type: 'string' },
  cursor: { type: 'string' },
  page: { type: 'string' },
  limit: { type: 'string' },
  username: { type: 'string' },
  'idempotency-key': { type: 'string' },
  'confirm-traffic-settlement': { type: 'string' },
  'ttl-seconds': { type: 'string' },
  'include-deleted': { type: 'boolean' },
  deleted: { type: 'boolean' },
  'task-id': { type: 'string' },
  action: { type: 'string' },
  'expected-version': { type: 'string' },
} as const;
const help = `monovps — manage Linux servers
Usage: monovps <command> [options]
Commands: login, logout, whoami, providers, locations, plans, images, quote, servers, ssh-keys, wallet, usage, mcp, version, help
Use monovps help <command> for command options. Common: -o table|json, --json, --debug, -h, -V.
Browse providers, locations, plans and images without login. Sign up at https://dash.monovps.com/signup and add funds at https://dash.monovps.com/wallet.
Read keys can inspect and quote; manage keys dispatch writes. Stopped servers continue to incur charges.
`;
const commandHelp: Record<string, string> = {
  'placements search':
    'placements search --requirements <JSON> [--sort price|performance|balanced] [--json] — rank eligible placements for your account',
  login: 'login — prompt for dashboard Key ID and secret',
  logout: 'logout — remove local credentials (does not revoke the key)',
  whoami: 'whoami',
  providers: 'providers [--json] [--cursor <cursor>] [--limit <n>] — no login needed',
  locations:
    'locations [--provider <key>] [--json] [--cursor <cursor>] [--limit <n>] — no login needed',
  plans:
    'plans [--provider <key>] [--location <code>] [--min-cpu <n>] [--min-ram <MB>] [--json] [--cursor <cursor>] [--limit <n>] — no login needed',
  images: 'images [--provider <key>] [--json] [--cursor <cursor>] [--limit <n>] — no login needed',
  quote:
    'quote --provider <key> --plan <id> --location <code> --image <code> [--idempotency-key <uuid-v4>]',
  'servers list': 'servers list [--cursor <cursor>] [--limit <n>]',
  'servers get': 'servers get <id> [--include-deleted]',
  'servers create':
    'servers create (--provider <key> --plan <id> --location <code> --image <code> | --auto --requirements <json> [--sort price|performance|balanced] [--max-attempts 1|2|3]) --hostname <hostname> (--ssh-key <id> ... | --no-ssh-key) [--dry-run] [--yes --approve-quote <fingerprint>] [--wait --timeout <seconds>] [--idempotency-key <uuid-v4>] [--replay]',
  'servers delete':
    'servers delete <id> [--yes] [--confirm-traffic-settlement <micros>] [--wait --timeout <seconds>] [--idempotency-key <uuid-v4>] [--replay] — settlement is an estimate; the final reading may change the charge',
  'servers start':
    'servers start <id> [--yes] [--wait --timeout <seconds>] [--idempotency-key <uuid-v4>]',
  'servers stop':
    'servers stop <id> [--yes] [--wait --timeout <seconds>] [--idempotency-key <uuid-v4>] — stopped servers continue to incur charges',
  'servers reboot':
    'servers reboot <id> [--yes] [--wait --timeout <seconds>] [--idempotency-key <uuid-v4>]',
  'servers wait':
    'servers wait <id> [--deleted | --task-id <id> --action <start|stop|reboot> [--expected-version <n>]] [--timeout <seconds>] [--user <user>|--username <user>]',
  'servers ssh':
    'servers ssh <id> [--user <user>|--username <user>] [-i|--identity <path>] [--print|--print-command]',
  'ssh-keys list': 'ssh-keys list',
  'ssh-keys add':
    'ssh-keys add --name <name> --public-key-file <path> [--yes] [--idempotency-key <uuid-v4>]',
  'ssh-keys delete': 'ssh-keys delete <id> [--yes] [--idempotency-key <uuid-v4>]',
  wallet: 'wallet [transactions|top-up]',
  'wallet transactions': 'wallet transactions [--page <n>] [--limit <n>]',
  'wallet top-up': 'wallet top-up',
  usage: 'usage [--page <n>] [--limit <n>]',
  mcp: 'mcp [--allow-write] [--allow-agent-confirm] [--bypass] — stdio; bypass enables unattended paid writes',
  version: 'version',
};
function showHelp(parts: string[], json = false) {
  const key = parts.join(' ');
  const text = commandHelp[key]
    ? `Usage: monovps ${commandHelp[key]}\nCommon options: -o json, --debug, --help`
    : help;
  console.log(json ? JSON.stringify({ help: text }) : text);
}
function required(v: string | undefined, name: string): string {
  return v || fail(`Missing ${name}`);
}
function encode(id: string) {
  return encodeURIComponent(id);
}
async function operation(
  resourceId: string,
  taskId: string,
  action: string,
  expectedVersion?: number,
  deadline?: number,
) {
  if (!taskId.startsWith('noop:') && expectedVersion === undefined)
    fail('expectedVersion is required for workflow operations');
  return request(
    'GET',
    `/v1/resources/${encode(resourceId)}/operations/${encode(taskId)}`,
    {
      action,
      ...(expectedVersion === undefined ? {} : { expectedVersion }),
    },
    undefined,
    undefined,
    undefined,
    deadline,
  );
}
function shellQuote(value: string) {
  return /^[a-zA-Z0-9_@./:-]+$/.test(value) ? value : `'${value.replace(/'/g, "'\\''")}'`;
}
function primaryIPv4(ip: Obj) {
  return ip.isPrimary && isIP(String(ip.address ?? ip.ip ?? '')) === 4;
}
async function waitFor(handle: Obj, action: string, seconds: number, trustedNoop = false) {
  const id = handle.resourceId,
    task = handle.taskId;
  if (!Number.isFinite(seconds) || seconds <= 0)
    fail('Timeout must be a positive number of seconds');
  if (!id) throw new CliError('wait_failed', `Missing resource ID: ${JSON.stringify(handle)}`);
  if (
    trustedNoop &&
    action !== 'create' &&
    action !== 'delete' &&
    String(task ?? '').startsWith('noop:')
  )
    return;
  const deadline = Date.now() + seconds * 1000;
  const quotedId = shellQuote(String(id));
  const resume =
    action === 'delete'
      ? `monovps servers wait ${quotedId} --deleted`
      : action === 'create'
        ? `monovps servers wait ${quotedId}`
        : task && (handle.expectedVersion !== undefined || String(task).startsWith('noop:'))
          ? `monovps servers wait ${quotedId} --task-id ${shellQuote(String(task))} --action ${shellQuote(action)}${handle.expectedVersion === undefined ? '' : ` --expected-version ${shellQuote(String(handle.expectedVersion))}`}`
          : `monovps servers get ${quotedId}`;
  let timeoutCause: CliError | undefined;
  let delay = 500;
  while (Date.now() < deadline) {
    let retryAfterMs = 0;
    try {
      const result =
        action === 'create' || action === 'delete' || !task
          ? await request(
              'GET',
              `/v1/resources/${encode(id)}`,
              action === 'delete' ? { includeDeleted: true } : undefined,
              undefined,
              undefined,
              undefined,
              deadline,
            )
          : await operation(id, task, action, handle.expectedVersion, deadline);
      const phase =
        action === 'delete'
          ? result.data?.phase
          : action === 'create' || !task
            ? result.data?.status?.phase
            : result.data?.phase;
      if (
        action === 'create'
          ? ['ready', 'running', 'active'].includes(phase) &&
            (result.data?.status?.ips ?? []).some(primaryIPv4)
          : action !== 'delete' && !!task && phase === 'completed'
      )
        return result;
      if (['failed', 'error', 'unknown'].includes(phase))
        throw new CliError('wait_failed', `Operation ${phase}`, 1, undefined, {
          receipt: handle,
          resume,
        });
      if (action === 'delete' && result.data?.providerConfirmedAt != null) return result;
    } catch (e) {
      if (e instanceof CliError && e.code === 'wait_timeout') {
        if (e.status !== undefined || !timeoutCause) timeoutCause = e;
        break;
      }
      if (e instanceof CliError && e.code === 'wait_failed') throw e;
      if (e instanceof CliError && e.exit === 3) {
        e.extra = {
          ...(typeof e.extra === 'object' && e.extra ? e.extra : {}),
          receipt: handle,
          resume,
        };
        throw e;
      }
      if (e instanceof CliError && e.exit === 4)
        throw new CliError(
          'wait_failed',
          'Operation status unavailable',
          1,
          e.correlationId,
          { receipt: handle, resume },
          e.status,
        );
      if (e instanceof CliError && e.status === 503) {
        timeoutCause = e;
        const retryAfter = (e.extra as Obj | undefined)?.retryAfterSeconds;
        if (typeof retryAfter === 'number' && Number.isFinite(retryAfter) && retryAfter > 0)
          retryAfterMs = retryAfter * 1000;
      }
      if (!(e instanceof CliError) || e.status !== 503)
        throw new CliError(
          'wait_failed',
          `Could not read operation status: ${JSON.stringify(handle)}`,
          1,
          e instanceof CliError ? e.correlationId : undefined,
          {
            receipt: handle,
            resume,
            ...(e instanceof CliError && e.extra && typeof e.extra === 'object' ? e.extra : {}),
          },
          e instanceof CliError ? e.status : undefined,
        );
    }
    await new Promise((r) =>
      setTimeout(r, Math.min(Math.max(delay, retryAfterMs), Math.max(0, deadline - Date.now()))),
    );
    delay = Math.min(delay * 2, 5000);
  }
  throw new CliError(
    'wait_timeout',
    `Operation continues; ${timeoutCause?.message ?? 'timed out waiting'}. Resume with ${resume}`,
    1,
    timeoutCause?.correlationId,
    {
      receipt: handle,
      resume,
      ...(timeoutCause?.extra && typeof timeoutCause.extra === 'object' ? timeoutCause.extra : {}),
    },
    timeoutCause?.status,
  );
}
const billingModeArgument = {
  type: 'string',
  enum: ['hourly', 'per_minute', 'per_second'],
};

function verifyQuotedBillingMode(quote: Obj, requested: string | undefined) {
  const price = quote.data?.billingModePrice;
  if (
    (requested !== undefined && (price?.mode ?? 'hourly') !== requested) ||
    (price && (!Number.isSafeInteger(price.amountMicros) || price.amountMicros <= 0))
  )
    throw new CliError(
      'billing_mode_unavailable',
      'The placement did not return a price for the requested billing mode',
      2,
    );
  return quote;
}

async function quotePlacement(p: Obj, quoteKey?: string) {
  // The quote endpoint resolves city aliases and certifies the exact native placement.
  return request(
    'POST',
    '/v1/resources/commercial-quote',
    undefined,
    { action: 'create', ...p },
    quoteKey,
  );
}

async function quoteAutomatic(spec: Obj, requirements: Obj, sort = 'price', maxAttempts = 3) {
  if (!requirements || typeof requirements !== 'object' || Array.isArray(requirements))
    fail('Automatic placement requires a requirements object');
  if (!['price', 'performance', 'balanced'].includes(sort)) fail('Invalid placement sort');
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 3)
    fail('Maximum attempts must be between 1 and 3');
  const search = await request(
    'POST',
    '/v1/placements/search',
    undefined,
    { requirements, sort },
    randomUUID(),
  );
  const candidates = search.candidates.slice(0, maxAttempts) as Obj[];
  if (!candidates.length)
    throw new CliError(
      'placement_unavailable',
      'No eligible placement satisfies the requirements',
      4,
      undefined,
      search.excluded,
    );
  const quotes: Obj[] = [];
  for (const c of candidates) {
    const quote = await quotePlacement({
      providerKey: c.providerKey,
      planProviderId: c.planProviderId,
      canonicalLocationCode: c.canonicalLocationCode,
      canonicalImageCode: c.canonicalImageCode,
      providerLocationId: c.providerLocationId,
    });
    const { quotedAt: _quotedAt, ...data } = quote.data;
    quotes.push(data);
  }
  const placement = {
    mode: 'auto',
    requirements,
    sort,
    fallback: {
      maxAttempts,
      acceptedCandidates: candidates.slice(1).map((c, i) => ({
        providerKey: c.providerKey,
        planProviderId: c.planProviderId,
        providerLocationId: c.providerLocationId,
        canonicalImageCode: c.canonicalImageCode,
        commercialAcceptance: quotes[i + 1]!.commercialAcceptance,
      })),
    },
  };
  const approval = await createApproval(spec);
  const q = { data: { ...quotes[0], fallbackQuotes: quotes.slice(1) } };
  const quoteFingerprint = await fingerprint(placement, q, approval);
  return {
    placement,
    q,
    approval,
    quoteFingerprint,
    summary: quotes
      .map(
        (quote, i) =>
          `Attempt ${i + 1}: ${quoteSummary({ ...candidates[i], ...spec }, quote, approval)}`,
      )
      .join('\n\n'),
    body: {
      kind: 'compute.instance',
      spec,
      placement,
      terms: quotes[0]!.terms,
      commercialAcceptance: quotes[0]!.commercialAcceptance,
    },
  };
}
function assertAutomaticReplay(
  pending: Intent,
  spec: Obj,
  requirements: Obj,
  sort: string,
  maxAttempts: number,
) {
  if (
    !isDeepStrictEqual(pending.body?.spec, spec) ||
    !isDeepStrictEqual(pending.body?.placement?.requirements, requirements) ||
    pending.body?.placement?.sort !== sort ||
    pending.body?.placement?.fallback?.maxAttempts !== maxAttempts
  )
    fail('Pending key belongs to a different automatic placement intent');
}

function redactMcp(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactMcp);
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key,
        /secret|password|token|credential|user.?data/i.test(key) ? '[REDACTED]' : redactMcp(item),
      ]),
    );
  return value;
}
const pendingDir = join(configDir, 'pending');
type Intent = {
  method: 'POST' | 'DELETE';
  path: string;
  query?: Obj;
  body?: Obj;
  key: string;
  origin: string;
  keyId: string;
  originalImage?: string;
};
async function loadIntent(key: string): Promise<Intent | undefined> {
  if (!/^[0-9a-f-]{36}$/i.test(key)) fail('Invalid idempotency key');
  try {
    const file = join(pendingDir, `${key}.json`);
    const fd = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    let intent: Intent;
    try {
      const st = await fd.stat();
      if (!st.isFile() || st.mode & 0o077 || (process.getuid && st.uid !== process.getuid()))
        throw new CliError('auth', 'Unsafe pending intent file', 3);
      intent = JSON.parse(await fd.readFile('utf8')) as Intent;
    } finally {
      await fd.close();
    }
    if (
      intent.key !== key ||
      intent.origin !== baseUrl() ||
      intent.keyId !== (await credentials()).keyId
    )
      throw new CliError('auth', 'Pending intent belongs to a different account or origin', 3);
    return intent;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw e;
  }
}
async function dispatchIntent(
  method: 'POST' | 'DELETE',
  path: string,
  query: Obj | undefined,
  body: Obj | undefined,
  key: string,
  originalImage?: string,
) {
  const existing = await loadIntent(key);
  const intent: Intent = existing ?? {
    method,
    path,
    query,
    body,
    key,
    origin: baseUrl(),
    keyId: (await credentials()).keyId,
    ...(originalImage === undefined ? {} : { originalImage }),
  };
  if (
    existing &&
    (existing.method !== method ||
      existing.path !== path ||
      !isDeepStrictEqual(existing.query ?? null, query ?? null) ||
      !isDeepStrictEqual(existing.body ?? null, body ?? null))
  )
    fail('Pending key belongs to a different intent');
  await mkdir(pendingDir, { recursive: true, mode: 0o700 });
  await chmod(pendingDir, 0o700);
  checkCancelled();
  if (!existing) {
    const temporary = join(pendingDir, `.intent-${randomUUID()}`);
    try {
      await writeFile(temporary, JSON.stringify(intent), { mode: 0o600, flag: 'wx' });
      const { link } = await import('node:fs/promises');
      try {
        await link(temporary, join(pendingDir, `${key}.json`));
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
        throw new CliError('request_in_progress', 'A pending intent already exists for this key');
      }
    } finally {
      await unlink(temporary).catch(() => {});
    }
  }
  if (debug) console.error(`Pending ${intent.method} intent; recovery idempotency key: ${key}`);
  try {
    const result = await request(intent.method, intent.path, intent.query, intent.body, key);
    await unlink(join(pendingDir, `${key}.json`)).catch((e) => {
      if (e.code !== 'ENOENT') throw e;
    });
    return result ?? { status: 'accepted', resourceId: intent.path.split('/')[3], replayed: true };
  } catch (e) {
    if (
      e instanceof CliError &&
      !existing &&
      !(e as CliError & { ambiguousBefore?: boolean }).ambiguousBefore &&
      (e.status !== 429 ||
        (intent.method === 'POST' &&
          intent.path === '/v1/resources' &&
          e.code === 'quota_exceeded')) &&
      ([
        'legal_version_changed',
        'commercial_terms_mismatch',
        'traffic_settlement_confirmation_required',
      ].includes(e.code) ||
        ((e.status ?? 0) >= 400 &&
          (e.status ?? 0) < 500 &&
          e.status !== 409 &&
          e.code !== 'request_in_progress') ||
        (e.status === 409 &&
          e.code !== 'request_in_progress' &&
          !e.message.includes('Outcome requires reconciliation')))
    )
      await unlink(join(pendingDir, `${key}.json`)).catch((e) => {
        if (e.code !== 'ENOENT') throw e;
      });
    if (e instanceof CliError && (await loadIntent(key))) {
      e.message += `; recovery idempotency key: ${key}`;
      e.extra = {
        ...(typeof e.extra === 'object' && e.extra ? e.extra : {}),
        receipt: {
          status: 'outcome_unknown',
          action: method === 'DELETE' ? 'terminate' : 'provision',
          ...(method === 'DELETE' ? { resourceId: decodeURIComponent(path.split('/')[3]) } : {}),
          idempotencyKey: key,
        },
        ...(method === 'DELETE'
          ? {
              replay: {
                id: decodeURIComponent(path.split('/')[3]),
                idempotency_key: key,
                replay: true,
                ...(intent.query?.confirmTrafficSettlementMicros === undefined
                  ? {}
                  : {
                      approved_settlement_micros: Number(
                        intent.query.confirmTrafficSettlementMicros,
                      ),
                    }),
              },
            }
          : {}),
      };
    }
    throw e;
  }
}
async function fingerprint(p: Obj, q: Obj, approval: Obj = {}) {
  // Hash the complete quote and placement, so new fields also require renewed assent.
  const canonical = (v: any): any =>
    Array.isArray(v)
      ? v.map(canonical)
      : v && typeof v === 'object'
        ? Object.fromEntries(
            Object.keys(v)
              .sort()
              .map((k) => [k, canonical(v[k])]),
          )
        : v;
  const { quotedAt: _quotedAt, ...terms } = q.data;
  return createHash('sha256')
    .update(
      JSON.stringify(
        canonical({
          placement: p,
          quote: terms,
          approval,
          authority: { origin: baseUrl(), keyId: (await credentials()).keyId },
        }),
      ),
    )
    .digest('hex');
}

async function rejectSecret(value: unknown) {
  const secret = (await credentials()).secret.trim().toLowerCase();
  const contains = (v: unknown): boolean =>
    typeof v === 'string'
      ? !!secret && v.toLowerCase().includes(secret)
      : Array.isArray(v)
        ? v.some(contains)
        : !!v && typeof v === 'object'
          ? Object.values(v).some(contains)
          : false;
  if (contains(value)) fail('Credential value is not allowed in a field');
}
async function createApproval(spec: Obj) {
  const secret = (await credentials()).secret;
  const safe = (v: unknown) =>
    typeof v === 'string' && secret ? v.split(secret).join('[REDACTED]') : v;
  const ids: string[] = spec.sshKeyIds ?? [];
  let keys: Obj[] = [];
  if (ids.length) {
    const response = await request('GET', '/v1/ssh-keys');
    keys = ids.map((id) => {
      const key = response.data?.find((row: Obj) => row.id === id);
      if (!key) throw new CliError('ssh_key_not_found', 'Selected SSH key not found');
      return { id, name: safe(key.name), fingerprint: key.fingerprint };
    });
  }
  return {
    hostname: spec.hostname,
    expiry: spec.ttlSeconds
      ? `Automatically deleted after ${spec.ttlSeconds} seconds`
      : 'no automatic deletion',
    sshKeys: keys,
  };
}
function quoteSummary(spec: Obj, q: Obj, approval?: Obj) {
  const usd = (micros: number) => `USD ${(micros / 1_000_000).toFixed(6)}`;
  const traffic = q.traffic ?? {};
  const bytes = Number(traffic.includedBytes);
  const units = [
    [1e12, 'TB'],
    [1e9, 'GB'],
    [1e6, 'MB'],
    [1e3, 'KB'],
    [1, 'bytes'],
  ] as const;
  const unit = units.find(([size]) => bytes >= size) ?? units[4];
  const included =
    traffic.includedBytes == null || !Number.isFinite(bytes)
      ? 'unspecified'
      : `${Number((bytes / unit[0]).toFixed(3))} ${unit[1]}`;
  const overage =
    traffic.overage && Number(traffic.overage.unitBytes) > 0
      ? `${usd((Number(traffic.overage.customerMicros) * 1e9) / Number(traffic.overage.unitBytes))}/GB`
      : 'not specified';
  const trafficDetails: string[] = [];
  const label = (value: string) =>
    value
      .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
      .replace(/[_-]+/g, ' ')
      .replace(/\bcap\b/gi, 'maximum')
      .toLowerCase();
  const visit = (value: unknown, path: string[]) => {
    if (Array.isArray(value)) {
      if (value.every((item) => item === null || typeof item !== 'object'))
        trafficDetails.push(
          `Traffic ${path.join(' ')}: ${value.map((item) => (item == null ? 'not specified' : String(item))).join(', ') || 'none'}`,
        );
      else value.forEach((item, index) => visit(item, [...path, String(index + 1)]));
    } else if (value && typeof value === 'object') {
      for (const [key, item] of Object.entries(value)) visit(item, [...path, label(key)]);
    } else
      trafficDetails.push(
        `Traffic ${path.join(' ')}: ${value == null ? 'not specified' : String(value)}`,
      );
  };
  for (const [key, value] of Object.entries(traffic)) {
    if (key === 'includedBytes') continue;
    if (key === 'overage') {
      if (value && typeof value === 'object')
        for (const [name, item] of Object.entries(value))
          if (!['customerMicros', 'unitBytes'].includes(name))
            visit(item, ['overage', label(name)]);
    } else visit(value, [label(key)]);
  }
  if (!('type' in traffic) && !('trafficType' in traffic))
    trafficDetails.push('Traffic type: not supplied by quote');
  if ('proration' in traffic)
    trafficDetails.push(
      `Traffic accrual (proration): ${traffic.proration == null ? 'not specified' : String(traffic.proration)}`,
    );
  else if (!('accrual' in traffic)) trafficDetails.push('Traffic accrual: not supplied by quote');
  if (!('policyOptions' in traffic) && !('policy' in traffic))
    trafficDetails.push('Traffic policy: not supplied by quote');
  return [
    `${spec.hostname ? `Server: ${spec.hostname};` : 'Placement:'} provider ${spec.providerKey}, plan ${spec.planProviderId}, location ${spec.canonicalLocationCode}, image ${spec.canonicalImageCode}`,
    q.billingModePrice
      ? `Price: ${usd(q.billingModePrice.amountMicros)} for one ${q.billingModePrice.intervalSeconds === 1 ? 'second' : 'minute'}`
      : `Price: ${usd(q.unitPriceMicros)} / hour${q.monthlyCapMicros == null ? '' : `; monthly compute pricing up to ${usd(q.monthlyCapMicros)} (traffic extra)`}`,
    ...(q.billingModePrice
      ? [
          `Usage is calculated at ${usd(q.unitPriceMicros)} per hour, rounded cumulatively over the server lifetime and collected hourly.`,
        ]
      : []),
    ...(q.monthlyCapMicros != null
      ? [
          `You never pay more than the monthly price of ${usd(q.monthlyCapMicros)} for this server's compute in each UTC calendar month. Traffic is extra.`,
        ]
      : []),
    ...(q.billingModePrice?.minimumChargeMicros > 0
      ? [`Minimum compute charge: ${usd(q.billingModePrice.minimumChargeMicros)}`]
      : []),
    ...(!q.billingModePrice && q.minimumBilledHours > 1
      ? [
          `Minimum compute charge ${usd(q.minimumChargeMicros)} for ${q.minimumBilledHours} hours, including early deletion`,
        ]
      : []),
    ...(!q.billingModePrice && q.monthlyCapMicros == null
      ? [
          `Estimated 730-hour month: USD ${((q.unitPriceMicros * 730) / 1_000_000).toFixed(2)} (estimate, excluding traffic)`,
        ]
      : []),
    `Traffic: ${included} included per month; overage ${overage}`,
    ...trafficDetails,
    ...(approval
      ? [
          `Expiry: ${approval.expiry}`,
          `SSH keys: ${approval.sshKeys.map((k: Obj) => `${k.name} (${k.fingerprint})`).join(', ') || 'none'}`,
        ]
      : []),
    `Provider AUP: ${q.providerAup?.url ?? 'unspecified'}; reseller terms: ${q.terms?.version ?? 'unspecified'}`,
  ].join('\n');
}
function sshArguments(user: string, ip: string, identity?: string) {
  if (!/^[a-z_][a-z0-9_-]*[$]?$/i.test(user)) fail('Invalid SSH user');
  if (isIP(ip) !== 4) throw new CliError('no_address', 'No primary IPv4 address available');
  return [...(identity ? ['-i', identity] : []), `${user}@${ip}`];
}
function sshCommand(args: string[]) {
  return ['ssh', ...args].map(shellQuote).join(' ');
}
function printCreateResult(receipt: Obj, ready: Obj | undefined, json: boolean, hostname?: string) {
  if (!ready || json) {
    output(ready ? { status: 'ready', receipt, resource: ready.data } : receipt, json);
    return;
  }
  const ip = ready.data?.status?.ips?.find(primaryIPv4);
  const address = String(ip?.address ?? ip?.ip ?? '');
  console.log(
    `Ready: ${ready.data?.spec?.hostname ?? hostname ?? ''} ${receipt.resourceId} ${address}`,
  );
  console.log(
    `Task: ${receipt.taskId ?? 'unavailable'}  Idempotency key: ${receipt.idempotencyKey ?? 'unavailable'}`,
  );
  if (ip) console.error(sshCommand(sshArguments('root', address)));
}
function printDeleteResult(receipt: Obj, gone: Obj | undefined, json: boolean) {
  if (!gone || json) {
    output(
      gone ? { status: 'provider_confirmed_gone', receipt, resource: gone.data } : receipt,
      json,
    );
    return;
  }
  console.log(
    `Deleted: ${receipt.resourceId} (provider confirmed ${new Date(gone.data.providerConfirmedAt).toISOString()})`,
  );
  console.log(
    `Task: ${receipt.taskId ?? 'unavailable'}  Idempotency key: ${receipt.idempotencyKey ?? 'unavailable'}`,
  );
}
async function resolveImage(image: string) {
  const matches: Obj[] = [];
  let cursor: number | undefined;
  do {
    const page = await request(
      'GET',
      '/v1/catalog/images',
      cursor === undefined ? undefined : { cursor },
    );
    matches.push(...(page.data ?? []));
    cursor = page.meta?.nextCursor ?? undefined;
  } while (cursor !== undefined);
  const exact = matches.find((row) => row.canonicalCode === image);
  if (exact) return exact.canonicalCode;
  const candidates = matches
    .filter((row) => `${row.distribution}-${row.version}`.toLowerCase() === image.toLowerCase())
    .map((row) => row.canonicalCode)
    .sort();
  if (candidates.length === 1) return candidates[0];
  throw new CliError(
    candidates.length ? 'image_ambiguous' : 'image_not_found',
    `Image ${image} ${candidates.length ? 'is ambiguous' : 'was not found'}; candidates: ${(candidates.length ? candidates : matches.map((row) => row.canonicalCode).sort()).join(', ') || '(none)'}`,
    2,
    undefined,
    { candidates: candidates.length ? candidates : matches.map((row) => row.canonicalCode).sort() },
  );
}
async function createFromQuote(
  spec: Obj,
  q: Obj,
  key: string = randomUUID(),
  originalImage?: string,
) {
  const result = await dispatchIntent(
    'POST',
    '/v1/resources',
    undefined,
    {
      kind: 'compute.instance',
      ...(q.data.billingModePrice && q.data.billingModePrice.mode !== 'hourly'
        ? { billing_mode: q.data.billingModePrice.mode }
        : {}),
      spec,
      terms: { version: q.data.terms.version, digest: q.data.terms.digest },
      commercialAcceptance: q.data.commercialAcceptance,
    },
    key,
    originalImage,
  );
  return { ...result, idempotencyKey: key };
}
function settlementSummary(settlement: Obj) {
  const e = settlement.estimate;
  return `Settlement: ${settlement.settlementMicros} USD micros${e ? `; overage now: ${e.overageNowMicros} USD micros; keep cost: ${e.keepCostMicros} USD micros for ${e.keepHours} hours; chosen: ${e.chosenMicros} USD micros; rule: ${e.rule}; earned allowance: ${e.earnedAllowanceBytes} bytes; counted: ${e.countedBytes} bytes; already charged: ${e.alreadyChargedMicros} USD micros` : ''}.`;
}
async function deleteWithSettlement(
  id: string,
  approved: number | undefined,
  bypass: boolean,
  key: string = randomUUID(),
): Promise<Obj> {
  const path = `/v1/resources/${encode(id)}`;
  const pending = await loadIntent(key);
  const query =
    approved === undefined ? pending?.query : { confirmTrafficSettlementMicros: String(approved) };
  try {
    return await dispatchIntent('DELETE', path, query, undefined, key);
  } catch (e) {
    if (pending && e instanceof CliError && e.status === 404) {
      const tombstone = await request('GET', path, { includeDeleted: true });
      if (tombstone.data?.id === id && typeof tombstone.data.deletionAcceptedAt === 'number') {
        await unlink(join(pendingDir, `${key}.json`)).catch((error) => {
          if (error.code !== 'ENOENT') throw error;
        });
        return tombstone;
      }
      throw e;
    }
    if (
      !(e instanceof CliError) ||
      e.status === 429 ||
      e.code !== 'traffic_settlement_confirmation_required'
    )
      throw e;
    const estimate = (e.extra as Obj | undefined)?.settlementMicros;
    if (!Number.isSafeInteger(estimate) || estimate < 0) throw e;
    if (bypass && !pending) {
      console.error(
        `Traffic settlement estimate: ${settlementSummary(e.extra as Obj)} Final charge uses the final reading.`,
      );
      const dispatchKey = randomUUID();
      try {
        return {
          ...(await deleteWithSettlement(id, estimate, false, dispatchKey)),
          idempotency_key: dispatchKey,
        };
      } catch (error) {
        if (error instanceof CliError)
          (error as CliError & { recoveryKey: string }).recoveryKey = dispatchKey;
        throw error;
      }
    }
    return {
      status: 'approval_required',
      settlement: e.extra,
      message: `Approve the new traffic settlement estimate: ${settlementSummary(e.extra as Obj)} The final charge uses the final reading. Use a new idempotency key.`,
    };
  }
}
async function mcp(allowWrite: boolean, bypass: boolean, allowAgentConfirm: boolean) {
  const server = new Server({ name: 'monovps', version }, { capabilities: { tools: {} } });
  const str = { type: 'string', minLength: 1 },
    num = { type: 'number', minimum: 0 },
    integer = { type: 'integer', minimum: 0 };
  const page = { cursor: str, limit: { type: 'integer', minimum: 1, maximum: 100 } };
  const placement = { provider: str, plan: str, location: str, image: str };
  const idempotency = { idempotency_key: { type: 'string', format: 'uuid' } };
  type Tool = {
    description: string;
    properties?: Obj;
    required?: string[];
    write?: boolean;
    destructive?: boolean;
    openWorld?: boolean;
  };
  const tools: Record<string, Tool> = {
    search_placements: {
      description:
        'Rank eligible compute placements by price, performance, or price per performance. Returns normalized specs, geography, benchmark provenance, and exclusion reasons. Obtain commercial quotes before creating.',
      properties: {
        requirements: {
          type: 'object',
          properties: {
            imageFamily: str,
            minVcpus: integer,
            minMemoryMiB: integer,
            minDiskGiB: integer,
            diskType: { type: 'string', enum: ['nvme', 'ssd', 'hdd', 'unknown'] },
            cpuTiers: {
              type: 'array',
              items: {
                type: 'string',
                enum: ['shared', 'dedicated', 'general', 'burstable', 'unknown'],
              },
            },
            architecture: { type: 'string', enum: ['x86_64', 'arm64'] },
            regions: { type: 'array', items: str },
            maxHourlyPriceMicros: integer,
            ipv4Required: { type: 'boolean' },
            providerAllow: { type: 'array', items: str },
            providerDeny: { type: 'array', items: str },
          },
          required: ['imageFamily'],
          additionalProperties: false,
        },
        sort: { type: 'string', enum: ['price', 'performance', 'balanced'] },
      },
      required: ['requirements'],
    },
    find_servers: {
      description: 'Find available server placements and indicative hourly USD prices.',
      properties: {
        location: str,
        min_ram_gb: num,
        min_vcpu: num,
        image: str,
        max_hourly_usd: num,
      },
    },
    get_quote: {
      description:
        'Get a fresh commercial quote (read key supported). Show the user compute pricing, traffic terms and the provider AUP link.',
      properties: { ...placement, billing_mode: billingModeArgument },
      required: Object.keys(placement),
    },
    list_servers: { description: 'List servers', properties: page },
    get_server: {
      description: 'Get a server, or its termination status with include_deleted.',
      properties: { id: str, include_deleted: { type: 'boolean' } },
      required: ['id'],
    },
    get_operation: {
      description: 'Get an operation using its acceptance tuple',
      properties: {
        resourceId: str,
        taskId: str,
        action: {
          type: 'string',
          enum: ['provision', 'start', 'stop', 'reboot', 'terminate', 'suspend', 'unsuspend'],
        },
        expectedVersion: integer,
      },
      required: ['resourceId', 'taskId', 'action'],
    },
    list_ssh_keys: { description: 'List SSH keys' },
    get_wallet: { description: 'Get wallet' },
    get_usage: {
      description: 'Get billing usage',
      properties: { page: { type: 'integer', minimum: 1 }, limit: page.limit },
    },
    list_wallet_transactions: {
      description: 'List wallet transactions',
      properties: { page: { type: 'integer', minimum: 1 }, limit: page.limit },
    },
    ...(allowWrite
      ? {
          create_server: {
            write: true,
            openWorld: true,
            description:
              'Create a paid server using human form approval, explicitly enabled agent confirmation, or unattended bypass.',
            properties: {
              ...placement,
              auto: { type: 'boolean' },
              requirements: { type: 'object' },
              sort: { type: 'string', enum: ['price', 'performance', 'balanced'] },
              max_attempts: { type: 'integer', minimum: 1, maximum: 3 },
              hostname: str,
              billing_mode: billingModeArgument,
              ssh_key_ids: { type: 'array', items: str },
              ...(allowAgentConfirm
                ? {
                    approved_hourly_price_micros: {
                      ...integer,
                      description:
                        'Agent-confirmed quoted hourly price; this does not prove human approval.',
                    },
                    approved_price_micros: {
                      ...integer,
                      description: 'Agent-confirmed price in micros for the chosen billing mode.',
                    },
                    approved_quote_fingerprint: {
                      ...str,
                      description:
                        'Agent-confirmed fingerprint; this does not prove human approval.',
                    },
                  }
                : {}),
              no_ssh_key: { type: 'boolean' },
              replay: { type: 'boolean' },
              ...idempotency,
            },
            required: ['hostname'],
          },
          delete_server: {
            write: true,
            destructive: true,
            openWorld: true,
            description:
              'Request termination using human form approval, explicitly enabled agent confirmation, or unattended bypass.',
            properties: {
              id: str,
              replay: { type: 'boolean' },
              ...(allowAgentConfirm
                ? {
                    confirm_hostname: {
                      ...str,
                      description: 'Agent-confirmed hostname; this does not prove human approval.',
                    },
                  }
                : {}),
              approved_settlement_micros: integer,
              ...idempotency,
            },
            required: ['id'],
          },
          server_action: {
            write: true,
            destructive: true,
            openWorld: true,
            description: 'Start, stop or reboot a server.',
            properties: {
              id: str,
              action: { type: 'string', enum: ['start', 'stop', 'reboot'] },
              ...(allowAgentConfirm
                ? {
                    agent_confirmed: {
                      type: 'boolean',
                      description: 'Agent confirmation is not human approval.',
                    },
                  }
                : {}),
              ...idempotency,
            },
            required: ['id', 'action'],
          },
          add_ssh_key: {
            write: true,
            description: 'Add an SSH public key.',
            properties: {
              name: str,
              public_key: str,
              ...(allowAgentConfirm
                ? {
                    agent_confirmed: {
                      type: 'boolean',
                      description: 'Agent confirmation is not human approval.',
                    },
                  }
                : {}),
              ...idempotency,
            },
            required: ['name', 'public_key'],
          },
          delete_ssh_key: {
            write: true,
            destructive: true,
            description: 'Delete an SSH key and request provider cleanup.',
            properties: {
              id: str,
              ...(allowAgentConfirm
                ? {
                    agent_confirmed: {
                      type: 'boolean',
                      description: 'Agent confirmation is not human approval.',
                    },
                  }
                : {}),
              ...idempotency,
            },
            required: ['id'],
          },
        }
      : {}),
  };
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: Object.entries(tools).map(([name, t]) => ({
      name,
      title: name
        .split('_')
        .map((x) => x[0].toUpperCase() + x.slice(1))
        .join(' '),
      description: t.description,
      inputSchema: {
        type: 'object' as const,
        properties: t.properties ?? {},
        required: t.required ?? [],
        additionalProperties: false,
      },
      annotations: {
        readOnlyHint: !t.write,
        destructiveHint: !!t.destructive,
        openWorldHint: true,
        idempotentHint: !t.write,
      },
    })),
  }));
  async function elicit(message: string) {
    checkCancelled();
    const secret = (await credentials()).secret;
    message = message.split(secret).join('[REDACTED]');
    const reply = await server.elicitInput({
      mode: 'form',
      message,
      requestedSchema: { type: 'object', properties: {} },
    });
    checkCancelled();
    return reply.action;
  }
  function refused(action: 'decline' | 'cancel') {
    return {
      status: action === 'decline' ? 'declined' : 'cancelled',
      message: `You ${action === 'decline' ? 'declined' : 'cancelled'} this in the approval prompt. Nothing was created/changed. Do not retry unless the user asks.`,
    };
  }
  async function allPages(path: string) {
    const rows: Obj[] = [];
    let cursor: number | undefined;
    do {
      const result = await request('GET', path, {
        limit: 200,
        ...(cursor === undefined ? {} : { cursor }),
      });
      rows.push(...result.data);
      cursor = result.meta?.nextCursor ?? undefined;
    } while (cursor !== undefined);
    return rows;
  }
  server.setRequestHandler(CallToolRequestSchema, async ({ params }, extra) =>
    context.run({ signal: extra.signal }, async () => {
      const t = tools[params.name];
      if (!t) throw new Error('Unknown tool');
      const a = (params.arguments ?? {}) as Obj;
      let key: string | undefined;
      try {
        if (params.name === 'create_server' && a.ttl_seconds !== undefined && !a.replay)
          throw new CliError(
            'ttl_unavailable',
            'Automatic deletion is unavailable for new servers until settlement is supported',
            2,
          );
        const formCapability = server.getClientCapabilities()?.elicitation;
        const canElicit =
          !!formCapability && (!('url' in formCapability) || 'form' in formCapability);
        if (t.write && !canElicit && !allowAgentConfirm && !bypass)
          throw new CliError(
            'elicitation_unavailable',
            'This client cannot ask the human for approval. Use a form-capable client, or explicitly start MCP with --allow-agent-confirm or --bypass.',
            2,
          );
        await rejectSecret(a);
        for (const name of t.required ?? [])
          if (a[name] === undefined || a[name] === null || a[name] === '') fail(`Missing ${name}`);
        for (const [name, value] of Object.entries(a)) {
          const schema =
            t.properties?.[name] ??
            (params.name === 'create_server' && name === 'ttl_seconds' && a.replay
              ? { type: 'integer', minimum: 60, maximum: 604800 }
              : undefined);
          if (!schema) fail(`Unknown argument ${name}`);
          if (schema.type === 'string' && (typeof value !== 'string' || !value))
            fail(`Invalid ${name}`);
          if (
            (schema.type === 'number' || schema.type === 'integer') &&
            (typeof value !== 'number' ||
              !Number.isFinite(value) ||
              value < (schema.minimum ?? 0) ||
              (schema.maximum !== undefined && value > schema.maximum) ||
              (schema.type === 'integer' && !Number.isSafeInteger(value)))
          )
            fail(`Invalid ${name}`);
          if (
            schema.type === 'array' &&
            (!Array.isArray(value) || value.some((x) => typeof x !== 'string' || !x))
          )
            fail(`Invalid ${name}`);
          if (
            schema.type === 'object' &&
            (typeof value !== 'object' || value === null || Array.isArray(value))
          )
            fail(`Invalid ${name}`);
          if (schema.type === 'boolean' && typeof value !== 'boolean') fail(`Invalid ${name}`);
          if (schema.enum && !schema.enum.includes(value)) fail(`Invalid ${name}`);
        }
        if (t.write) {
          key = a.idempotency_key ?? randomUUID();
          if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(key!))
            fail('Idempotency key must be a UUID');
        }
        const p = () => ({
          providerKey: a.provider,
          planProviderId: a.plan,
          canonicalLocationCode: a.location,
          canonicalImageCode: a.image,
        });
        let result: any;
        const gated = ['server_action', 'add_ssh_key', 'delete_ssh_key'].includes(params.name);
        const gateApproval =
          gated && !bypass
            ? canElicit
              ? await elicit(`Approve ${params.name}: ${JSON.stringify(redactMcp(a))}`)
              : allowAgentConfirm && a.agent_confirmed === true
                ? 'accept'
                : undefined
            : 'accept';
        if (gateApproval !== 'accept')
          result = gateApproval
            ? refused(gateApproval)
            : {
                status: 'approval_required',
                message:
                  'Agent confirmation requires agent_confirmed: true; it is not human approval.',
              };
        else
          switch (params.name) {
            case 'find_servers': {
              const [plans, images, locations] = await Promise.all([
                allPages('/v1/catalog/plans'),
                allPages('/v1/catalog/images'),
                allPages('/v1/catalog/locations'),
              ]);
              const matches = (value: unknown, needle: string) =>
                String(value ?? '')
                  .toLowerCase()
                  .includes(needle.toLowerCase());
              result = plans.flatMap((plan) =>
                (plan.locations ?? [])
                  .filter(
                    (loc: Obj) =>
                      loc.available &&
                      typeof loc.usdHourlyPriceMicros === 'number' &&
                      (!a.location ||
                        [
                          loc.canonicalCode,
                          loc.city,
                          loc.regionCode,
                          loc.countryCode,
                          locations.find((x) => x.canonicalCode === loc.canonicalCode)?.name,
                        ].some((x) => matches(x, a.location))) &&
                      (!a.min_ram_gb || plan.memoryMb >= a.min_ram_gb * 1024) &&
                      (!a.min_vcpu || plan.cpuCores >= a.min_vcpu) &&
                      true,
                  )
                  .flatMap((loc: Obj) => {
                    const options = (loc.canonicalImageCodes ?? [])
                      .map(
                        (code: string) =>
                          images.find((img) => img.canonicalCode === code) ?? {
                            canonicalCode: code,
                          },
                      )
                      .filter(
                        (img: Obj) =>
                          !a.image ||
                          matches(img.canonicalCode, a.image) ||
                          matches(img.name, a.image) ||
                          `${img.distribution}-${img.version}`.toLowerCase() ===
                            a.image.toLowerCase(),
                      );
                    return options.length
                      ? [
                          {
                            provider: plan.providerKey,
                            plan: {
                              id: plan.planId,
                              name: plan.name,
                              cpuCores: plan.cpuCores,
                              memoryMb: plan.memoryMb,
                              storageGb: plan.storageGb,
                            },
                            location: {
                              ...loc,
                              name: locations.find((x) => x.canonicalCode === loc.canonicalCode)
                                ?.name,
                            },
                            images: options,
                            hourlyPriceMicros: loc.usdHourlyPriceMicros,
                            ...(Array.isArray(loc.billingModes)
                              ? { billingModes: loc.billingModes }
                              : {}),
                            ...(loc.minimumBilledHours > 1
                              ? {
                                  minimumBilledHours: loc.minimumBilledHours,
                                  minimumChargeMicros: loc.minimumChargeMicros,
                                }
                              : {}),
                            monthlyCapMicros: loc.usdMonthlyCapMicros ?? null,
                            trafficOverage: loc.trafficOverage ?? null,
                            currency: 'USD',
                          },
                        ]
                      : [];
                  }),
              );
              result = result
                .map((row: Obj) => ({
                  ...row,
                  priceProvenance: 'indicative',
                  priceNote:
                    'Indicative location price; get_quote gives the exact price and terms. The max hourly filter uses the location price.',
                }))
                .filter(
                  (row: Obj) =>
                    a.max_hourly_usd === undefined ||
                    (typeof row.hourlyPriceMicros === 'number' &&
                      row.hourlyPriceMicros <= a.max_hourly_usd * 1_000_000),
                );
              break;
            }
            case 'search_placements':
              result = await request(
                'POST',
                '/v1/placements/search',
                undefined,
                { requirements: a.requirements, sort: a.sort ?? 'price' },
                randomUUID(),
              );
              break;
            case 'get_quote':
              result = verifyQuotedBillingMode(
                await quotePlacement({
                  ...p(),
                  ...(a.billing_mode ? { billing_mode: a.billing_mode } : {}),
                }),
                a.billing_mode,
              );
              break;
            case 'list_servers':
              result = await request('GET', '/v1/resources', a);
              break;
            case 'get_server':
              result = await request(
                'GET',
                `/v1/resources/${encode(a.id)}`,
                a.include_deleted ? { includeDeleted: true } : undefined,
              );
              break;
            case 'get_operation':
              result = await operation(a.resourceId, a.taskId, a.action, a.expectedVersion);
              break;
            case 'list_ssh_keys':
              result = await request('GET', '/v1/ssh-keys');
              break;
            case 'get_wallet':
              result = await request('GET', '/v1/billing/wallet');
              break;
            case 'get_usage':
              result = await request('GET', '/v1/billing/usage', a);
              break;
            case 'list_wallet_transactions':
              result = await request('GET', '/v1/billing/wallet/transactions', a);
              break;
            case 'create_server': {
              const pending = await loadIntent(key!);
              const mode = a.billing_mode ?? (a.replay ? pending?.body?.billing_mode : undefined);
              const quotedPlacement = {
                ...p(),
                ...(mode && mode !== 'hourly' ? { billing_mode: mode } : {}),
              };
              const getQuote = async () =>
                verifyQuotedBillingMode(await quotePlacement(quotedPlacement), mode);
              if (!pending && a.ttl_seconds !== undefined)
                throw new CliError(
                  'ttl_unavailable',
                  'Automatic deletion is unavailable for new servers until settlement is supported',
                  2,
                );
              const ttl =
                a.ttl_seconds ?? (pending && a.replay ? pending.body?.spec?.ttlSeconds : undefined);
              if (a.auto) {
                if (Object.keys(placement).some((k) => a[k] !== undefined))
                  fail('Automatic and exact placement cannot be combined');
                const spec = {
                  hostname: a.hostname,
                  ...(a.ssh_key_ids?.length ? { sshKeyIds: a.ssh_key_ids } : {}),
                };
                if (!a.ssh_key_ids?.length && !a.no_ssh_key)
                  fail('Supply ssh_key_ids or explicitly set no_ssh_key');
                if (a.ssh_key_ids?.length && a.no_ssh_key)
                  fail('no_ssh_key conflicts with ssh_key_ids');
                if (pending && !a.replay) fail('Pending intent exists; set replay to retry it');
                if (a.replay && !pending) fail('No pending intent for this key');
                if (pending) {
                  assertAutomaticReplay(
                    pending,
                    spec,
                    a.requirements,
                    a.sort ?? 'price',
                    a.max_attempts ?? 3,
                  );
                  result = await dispatchIntent(
                    'POST',
                    '/v1/resources',
                    pending.query,
                    pending.body,
                    key!,
                  );
                  break;
                }
                const quoted = await quoteAutomatic(
                  spec,
                  a.requirements,
                  a.sort ?? 'price',
                  a.max_attempts ?? 3,
                );
                const accepted = bypass
                  ? 'accept'
                  : canElicit
                    ? await elicit(
                        `Approve automatic placement for ${a.hostname}:\n${quoted.summary}`,
                      )
                    : allowAgentConfirm &&
                        a.approved_quote_fingerprint === quoted.quoteFingerprint &&
                        ((quoted.q.data as Obj).billingModePrice
                          ? a.approved_price_micros ===
                            (quoted.q.data as Obj).billingModePrice.amountMicros
                          : a.approved_hourly_price_micros ===
                            (quoted.q.data as Obj).unitPriceMicros)
                      ? 'accept'
                      : undefined;
                if (accepted !== 'accept')
                  result = accepted
                    ? refused(accepted)
                    : {
                        status: 'approval_required',
                        quote: quoted.q.data,
                        quote_fingerprint: quoted.quoteFingerprint,
                        approval: quoted.approval,
                        message: quoted.summary,
                      };
                else {
                  const fresh = await quoteAutomatic(
                    spec,
                    a.requirements,
                    a.sort ?? 'price',
                    a.max_attempts ?? 3,
                  );
                  if (fresh.quoteFingerprint !== quoted.quoteFingerprint)
                    result = {
                      status: 'approval_required',
                      quote: fresh.q.data,
                      quote_fingerprint: fresh.quoteFingerprint,
                      message: fresh.summary,
                    };
                  else
                    result = await dispatchIntent(
                      'POST',
                      '/v1/resources',
                      undefined,
                      fresh.body,
                      key!,
                    );
                }
                break;
              }
              for (const name of Object.keys(placement))
                if (typeof a[name] !== 'string' || !a[name]) fail(`Missing ${name}`);
              const spec = {
                ...p(),
                hostname: a.hostname,
                ...(a.ssh_key_ids?.length ? { sshKeyIds: a.ssh_key_ids } : {}),
                ...(ttl === undefined ? {} : { ttlSeconds: ttl }),
              };
              if (!a.ssh_key_ids?.length && !a.no_ssh_key)
                fail('Supply ssh_key_ids or explicitly set no_ssh_key');
              if (a.ssh_key_ids?.length && a.no_ssh_key)
                fail('no_ssh_key conflicts with ssh_key_ids');
              if (pending && !a.replay) fail('Pending intent exists; set replay to retry it');
              if (a.replay && !pending) fail('No pending intent for this key');
              if (pending) {
                if (
                  !isDeepStrictEqual(pending.body?.spec, spec) ||
                  (pending.body?.billing_mode ?? 'hourly') !== (mode ?? 'hourly')
                )
                  fail('Pending key belongs to a different intent');
                result = await dispatchIntent(
                  'POST',
                  '/v1/resources',
                  pending.query,
                  pending.body,
                  key!,
                );
                break;
              }
              const approval = await createApproval(spec);
              const q = await getQuote();
              if (!Number.isSafeInteger(q.data?.unitPriceMicros) || q.data.unitPriceMicros < 0)
                throw new CliError('invalid_quote', 'Quote has no valid hourly price');
              const quoteFingerprint = await fingerprint(quotedPlacement, q, approval);
              const accepted = bypass
                ? 'accept'
                : canElicit
                  ? await elicit(
                      `Approve paid server ${a.hostname}:\n${quoteSummary(spec, q.data, approval)}`,
                    )
                  : allowAgentConfirm &&
                      (q.data.billingModePrice
                        ? a.approved_price_micros === q.data.billingModePrice.amountMicros
                        : a.approved_hourly_price_micros === q.data.unitPriceMicros) &&
                      a.approved_quote_fingerprint === quoteFingerprint
                    ? 'accept'
                    : undefined;
              if (accepted !== 'accept')
                result = accepted
                  ? refused(accepted)
                  : {
                      status: 'approval_required',
                      quote: q.data,
                      quote_fingerprint: quoteFingerprint,
                      message: canElicit
                        ? `Human approval is required for these complete terms: ${JSON.stringify(approval)}`
                        : `Agent confirmation is required for these complete terms; it is not human approval: ${JSON.stringify(approval)}`,
                      approval,
                    };
              else {
                try {
                  const fresh = await getQuote();
                  const freshApproval = await createApproval(spec);
                  if (
                    (await fingerprint(quotedPlacement, fresh, freshApproval)) !== quoteFingerprint
                  ) {
                    result = {
                      status: 'approval_required',
                      quote: fresh.data,
                      quote_fingerprint: await fingerprint(quotedPlacement, fresh, freshApproval),
                      approval: freshApproval,
                      message: `Terms changed; approve the new quote: ${JSON.stringify(freshApproval)}`,
                    };
                    break;
                  }
                  result = await createFromQuote(spec, fresh, key, a.image);
                } catch (e) {
                  if (
                    !(e instanceof CliError) ||
                    e.status === 429 ||
                    !['legal_version_changed', 'commercial_terms_mismatch'].includes(e.code)
                  )
                    throw e;
                  const fresh = await getQuote();
                  const freshApproval = await createApproval(spec);
                  result = {
                    status: 'approval_required',
                    quote: fresh.data,
                    quote_fingerprint: await fingerprint(quotedPlacement, fresh, freshApproval),
                    approval: freshApproval,
                    message: `Terms changed; approve the new quote and use a new key: ${JSON.stringify(freshApproval)}`,
                  };
                }
              }
              break;
            }
            case 'delete_server': {
              const pendingDelete = await loadIntent(key!);
              if (pendingDelete && !a.replay) fail('Pending intent exists; set replay to retry it');
              if (a.replay && !pendingDelete) fail('No pending intent for this key');
              if (pendingDelete) {
                if (
                  (a.approved_settlement_micros === undefined
                    ? undefined
                    : String(a.approved_settlement_micros)) !==
                  pendingDelete.query?.confirmTrafficSettlementMicros
                )
                  fail('Pending key belongs to a different intent');
                result = await deleteWithSettlement(
                  a.id,
                  a.approved_settlement_micros,
                  false,
                  key!,
                );
                break;
              }
              const existing = await request('GET', `/v1/resources/${encode(a.id)}`);
              const hostname = existing.data?.spec?.hostname;
              if (!hostname)
                throw new CliError('hostname_unavailable', 'Server hostname unavailable');
              const accepted = bypass
                ? 'accept'
                : canElicit
                  ? await elicit(`Approve termination of server ${hostname} (${a.id}).`)
                  : allowAgentConfirm && a.confirm_hostname === hostname
                    ? 'accept'
                    : undefined;
              if (accepted !== 'accept')
                result = accepted
                  ? refused(accepted)
                  : {
                      status: 'approval_required',
                      hostname,
                      message: canElicit
                        ? 'Human approval is required before termination.'
                        : 'Agent confirmation of the hostname is required; it is not human approval.',
                    };
              else {
                result = await deleteWithSettlement(
                  a.id,
                  canElicit ? undefined : a.approved_settlement_micros,
                  bypass,
                  key,
                );
                if (canElicit && result.status === 'approval_required') {
                  const decision = await elicit(
                    `Approve traffic settlement for ${hostname}: ${settlementSummary(result.settlement)} The final charge uses the final reading.`,
                  );
                  if (decision === 'accept') {
                    key = randomUUID();
                    result = await deleteWithSettlement(
                      a.id,
                      result.settlement.settlementMicros,
                      false,
                      key,
                    );
                  } else result = refused(decision);
                }
                if (
                  !canElicit &&
                  allowAgentConfirm &&
                  !bypass &&
                  result.status === 'approval_required'
                )
                  result.message = `Agent confirmation of the revised traffic settlement is required; it is not human approval. ${settlementSummary(result.settlement)}`;
              }
              break;
            }
            case 'server_action':
              result = (await request(
                'POST',
                `/v1/resources/${encode(a.id)}/actions`,
                undefined,
                { type: a.action },
                key,
              )) ?? { status: 'accepted', resourceId: a.id, action: a.action, replayed: true };
              break;
            case 'add_ssh_key':
              result = await request(
                'POST',
                '/v1/ssh-keys',
                undefined,
                { name: a.name, publicKey: a.public_key },
                key,
              );
              break;
            case 'delete_ssh_key':
              result = await request(
                'DELETE',
                `/v1/ssh-keys/${encode(a.id)}`,
                undefined,
                undefined,
                key,
              );
              break;
          }
        const secret = (await credentials()).secret;
        const safe = JSON.stringify(
          redactMcp(
            t.write && !['declined', 'cancelled'].includes(result?.status)
              ? { ...result, idempotency_key: result?.idempotency_key ?? key }
              : result,
          ),
        )
          .split(secret)
          .join('[REDACTED]');
        const structured = JSON.parse(safe);
        return {
          content: [{ type: 'text', text: safe }],
          structuredContent: Array.isArray(structured) ? { data: structured } : structured,
        };
      } catch (e) {
        const err = e as CliError;
        const secret = (await credentials().catch(() => ({ secret: '' }))).secret;
        let text = JSON.stringify({
          error: {
            code: err.code ?? 'error',
            message: err instanceof CliError ? err.message : 'Unexpected error',
            status: err.status ?? null,
            correlationId: err.correlationId ?? null,
            ...(err.extra ? { meta: redactMcp(err.extra) } : {}),
          },
          ...((err as CliError & { recoveryKey?: string }).recoveryKey || key
            ? { idempotency_key: (err as CliError & { recoveryKey?: string }).recoveryKey ?? key }
            : {}),
        });
        if (secret) text = text.split(secret).join('[REDACTED]');
        return {
          isError: true,
          content: [{ type: 'text', text }],
          structuredContent: JSON.parse(text),
        };
      }
    }),
  );
  await server.connect(new StdioServerTransport());
}
let outputMode = false;
let mcpMode = false;
async function main() {
  outputMode = process.argv
    .slice(2)
    .some(
      (arg, i, a) =>
        arg === '--json' ||
        arg === '-ojson' ||
        arg === '--output=json' ||
        ((arg === '-o' || arg === '--output') && a[i + 1] === 'json'),
    );
  try {
    mcpMode =
      parseArgs({ args: process.argv.slice(2), options, allowPositionals: true, strict: false })
        .positionals[0] === 'mcp';
  } catch {
    /* The strict parser below reports the syntax error. */
  }
  const parsed = (() => {
    try {
      return parseArgs({
        args: process.argv.slice(2),
        options,
        allowPositionals: true,
        strict: true,
      });
    } catch (e) {
      return fail((e as Error).message);
    }
  })();
  const v = parsed.values,
    args = parsed.positionals,
    [noun, verb, arg] = args;
  debug = !!v.debug;
  if (v.output && v.output !== 'json' && v.output !== 'table') fail('Output must be json or table');
  const json = !!v.json || v.output === 'json';
  outputMode = json;
  mcpMode = noun === 'mcp';
  if (v.wait && (!Number.isFinite(Number(v.timeout ?? 600)) || Number(v.timeout ?? 600) <= 0))
    fail('Timeout must be a positive number of seconds');
  if (v.version) {
    if (args.length || Object.keys(v).some((k) => !['version', 'output', 'json'].includes(k)))
      fail('--version does not accept command arguments');
    if (json) console.log(JSON.stringify({ version }));
    else console.log(`monovps ${version}`);
    return;
  }
  if (!noun || noun === 'help' || v.help) {
    showHelp(noun === 'help' ? args.slice(1) : args, json);
    return;
  }
  const common = ['help', 'output', 'json', 'debug'];
  const pageFlags = ['cursor', 'limit'];
  const placeFlags = ['provider', 'plan', 'location', 'image'];
  const writeFlags = ['yes', 'idempotency-key'];
  const rules: Record<string, [number, string[]]> = {
    login: [1, []],
    logout: [1, []],
    whoami: [1, []],
    'placements search': [2, ['requirements', 'sort']],
    version: [1, []],
    providers: [1, pageFlags],
    locations: [1, [...pageFlags, 'provider']],
    plans: [1, [...pageFlags, 'provider', 'location', 'min-cpu', 'min-ram']],
    images: [1, [...pageFlags, 'provider']],
    quote: [1, [...placeFlags, 'idempotency-key']],
    usage: [1, ['page', 'limit']],
    wallet: [1, []],
    'wallet transactions': [2, ['page', 'limit']],
    'wallet top-up': [2, []],
    mcp: [1, ['allow-write', 'bypass', 'allow-agent-confirm']],
    'servers list': [2, pageFlags],
    'servers get': [3, ['include-deleted']],
    'servers wait': [
      3,
      ['timeout', 'user', 'username', 'deleted', 'task-id', 'action', 'expected-version'],
    ],
    'servers ssh': [3, ['user', 'username', 'identity', 'print', 'print-command']],
    'servers create': [
      2,
      [
        ...placeFlags,
        ...writeFlags,
        'auto',
        'requirements',
        'sort',
        'max-attempts',
        'hostname',
        'ssh-key',
        'no-ssh-key',
        'dry-run',
        'wait',
        'timeout',
        'ttl-seconds',
        'approve-quote',
        'replay',
      ],
    ],
    'servers delete': [
      3,
      [...writeFlags, 'confirm-traffic-settlement', 'wait', 'timeout', 'replay'],
    ],
    'servers start': [3, [...writeFlags, 'wait', 'timeout']],
    'servers stop': [3, [...writeFlags, 'wait', 'timeout']],
    'servers reboot': [3, [...writeFlags, 'wait', 'timeout']],
    'ssh-keys list': [2, []],
    'ssh-keys add': [2, [...writeFlags, 'name', 'public-key-file']],
    'ssh-keys delete': [3, writeFlags],
  };
  const command =
    ['servers', 'ssh-keys', 'placements'].includes(noun) || (noun === 'wallet' && verb)
      ? `${noun} ${verb ?? ''}`
      : noun;
  const rule = rules[command];
  if (!rule) fail('Unknown command');
  if (args.length !== rule[0]) fail('Incorrect number of arguments');
  for (const flag of Object.keys(v))
    if (![...common, ...rule[1]].includes(flag)) fail(`--${flag} is not valid for ${command}`);
  if (v.timeout && !v.wait && command !== 'servers wait') fail('--timeout requires --wait');
  if (v.user && v.username) fail('Use only one of --user and --username');
  if (v.replay && !v['idempotency-key']) fail('--replay requires --idempotency-key');
  if (noun === 'version') {
    if (json) console.log(JSON.stringify({ version }));
    else console.log(`monovps ${version}`);
    return;
  }
  if (noun === 'mcp') {
    if (args.length !== 1) fail('Unexpected MCP arguments');
    if (v.bypass && !v['allow-write']) fail('--bypass requires --allow-write');
    if (v['allow-agent-confirm'] && !v['allow-write'])
      fail('--allow-agent-confirm requires --allow-write');
    if (v['allow-agent-confirm'])
      console.error(
        'Agent confirmation proves the agent saw the terms, not that a human approved.',
      );
    if (v.bypass)
      console.error(
        'Agents can create and delete paid servers and accept traffic settlements without asking you. Keys do not restrict charges. Charges can continue after your wallet reaches zero.',
      );
    await mcp(!!v['allow-write'], !!v.bypass, !!v['allow-agent-confirm']);
    return;
  }
  if (v['allow-write']) fail('--allow-write is only valid for mcp');
  if (noun === 'login') {
    const keyId = await prompt('Key ID: '),
      secret = await prompt('Secret: ', true);
    if (!keyId || !secret) fail('Key ID and secret are required');
    await request('GET', '/v1/catalog/locations', undefined, undefined, undefined, {
      keyId,
      secret,
    });
    await mkdir(configDir, { recursive: true, mode: 0o700 });
    await chmod(configDir, 0o700);
    const temporary = join(configDir, `.credentials-${randomUUID()}`);
    try {
      await writeFile(temporary, JSON.stringify({ keyId, secret, origin: baseUrl() }) + '\n', {
        mode: 0o600,
        flag: 'wx',
      });
      await rename(temporary, credentialsPath);
    } finally {
      await unlink(temporary).catch(() => {});
    }
    output({ status: 'logged_in' }, json);
    return;
  }
  if (noun === 'logout') {
    try {
      await unlink(credentialsPath);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    }
    output({ status: 'logged_out' }, json);
    return;
  }
  const pagination = {
    ...(v.cursor ? { cursor: v.cursor } : {}),
    ...(v.limit ? { limit: v.limit } : {}),
  };
  if (['providers', 'locations', 'plans', 'images'].includes(noun)) {
    for (const flag of ['min-cpu', 'min-ram'] as const) {
      if (
        v[flag] !== undefined &&
        (!/^[1-9]\d*$/.test(v[flag]) || !Number.isSafeInteger(Number(v[flag])))
      )
        fail(`--${flag} must be a positive integer${flag === 'min-ram' ? ' in MB' : ''}`);
    }
    const catalog = await publicCatalog(noun, {
      ...pagination,
      ...(v.provider ? { provider: v.provider } : {}),
      ...(v.location ? { location: v.location } : {}),
      ...(v['min-cpu'] ? { min_cpu: v['min-cpu'] } : {}),
      ...(v['min-ram'] ? { min_memory_mb: v['min-ram'] } : {}),
    });
    if (noun === 'plans' && !json) {
      const data = (catalog.data ?? []).flatMap((plan: Obj) =>
        (plan.locations ?? []).map((loc: Obj) => ({
          provider: plan.providerKey,
          plan: plan.planId,
          name: plan.name,
          cpu: plan.cpuCores,
          ramMb: plan.memoryMb,
          diskGb: plan.storageGb,
          location: loc.canonicalCode ?? loc.regionCode,
          availability: loc.available ? 'available' : 'unavailable',
          ...(loc.minimumBilledHours > 1
            ? {
                minimumBilledHours: loc.minimumBilledHours,
                minimumChargeMicros: loc.minimumChargeMicros,
              }
            : {}),
          hourlyUsd:
            loc.usdHourlyPriceMicros == null
              ? 'unknown'
              : (loc.usdHourlyPriceMicros / 1e6).toFixed(6),
          monthlyEstimateUsd:
            loc.usdMonthlyEstimateMicros == null
              ? 'unknown'
              : (loc.usdMonthlyEstimateMicros / 1e6).toFixed(2),
          cpuSingle:
            loc.benchmarks?.find((b: Obj) => !b.stale && b.cpuMethod === 'sysbench-events/s')
              ?.metrics?.cpu_single?.median ?? null,
          read4kIops:
            loc.benchmarks?.find((b: Obj) => !b.stale)?.metrics?.disk_read_iops?.median ?? null,
          write4kIops:
            loc.benchmarks?.find((b: Obj) => !b.stale)?.metrics?.disk_write_iops?.median ?? null,
          stealBusyPercent:
            loc.benchmarks?.find((b: Obj) => !b.stale)?.metrics?.steal_busy?.median ?? null,
          trafficBytes: loc.includedTrafficBytes ?? 'unknown',
          trafficDirection: plan.trafficTerms?.counted ?? 'unknown',
          trafficProration: plan.trafficTerms?.proration ?? 'unknown',
          trafficPooled: plan.trafficTerms?.pooled ?? 'unknown',
          overage: loc.trafficOverage
            ? `$${Number(loc.trafficOverage.customerMicros) / 1e6} / ${loc.trafficOverage.unitBytes} bytes`
            : 'unknown',
        })),
      );
      output({ ...catalog, data }, false);
      console.error(
        'Monthly estimate: 730 hours, subject to the plan’s monthly compute price. Confirm current terms before creating.',
      );
    } else output(catalog, json);
    console.error(
      'Sign up: https://dash.monovps.com/signup · Add funds: https://dash.monovps.com/wallet',
    );
    return;
  }
  await rejectSecret([args.slice(1), Object.values(v)]);
  if (noun === 'placements' && verb === 'search') {
    let requirements: unknown;
    try {
      requirements = JSON.parse(required(v.requirements, '--requirements'));
    } catch {
      fail('--requirements must be a JSON object');
    }
    if (!requirements || typeof requirements !== 'object' || Array.isArray(requirements))
      fail('--requirements must be a JSON object');
    if (v.sort && !['price', 'performance', 'balanced'].includes(v.sort)) fail('Invalid --sort');
    output(
      await request(
        'POST',
        '/v1/placements/search',
        undefined,
        { requirements, sort: v.sort ?? 'price' },
        randomUUID(),
      ),
      json,
    );
    return;
  }
  if (noun === 'whoami') {
    const c = await credentials();
    const wallet = await request('GET', '/v1/billing/wallet');
    output({ keyId: c.keyId, ...(wallet ? { wallet: wallet.data } : {}) }, json);
    return;
  }
  const billingPagination = {
    ...(v.page ? { page: v.page } : {}),
    ...(v.limit ? { limit: v.limit } : {}),
  };
  if (noun === 'usage') {
    output(await request('GET', '/v1/billing/usage', billingPagination), json);
    return;
  }
  if (noun === 'wallet') {
    if (verb === 'transactions') {
      output(await request('GET', '/v1/billing/wallet/transactions', billingPagination), json);
      return;
    }
    if (verb === 'top-up') {
      output({ url: 'https://dash.monovps.com/wallet' }, json);
      return;
    }
    if (verb) fail('Unknown wallet command');
    output(await request('GET', '/v1/billing/wallet'), json);
    return;
  }
  const key = v['idempotency-key'];
  if (key && !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(key))
    fail('Idempotency key must be a UUID v4');
  const placement = async (saved?: Intent) => {
    const image = required(v.image, '--image');
    let canonicalImageCode: string;
    if (saved) {
      const canonical = saved.body?.spec?.canonicalImageCode;
      if (typeof canonical !== 'string' || (image !== canonical && image !== saved.originalImage))
        fail('Pending key belongs to a different intent');
      canonicalImageCode = canonical;
    } else canonicalImageCode = await resolveImage(image);
    return {
      providerKey: required(v.provider, '--provider'),
      planProviderId: required(v.plan, '--plan'),
      canonicalLocationCode: required(v.location, '--location'),
      canonicalImageCode,
    };
  };
  if (noun === 'quote') {
    const selectedPlacement = await placement();
    const quote = await quotePlacement(selectedPlacement, key);
    if (json) output(quote, true);
    else console.log(quoteSummary(selectedPlacement, quote.data));
    return;
  }
  if (noun === 'servers') {
    if (verb === 'list') {
      output(await request('GET', '/v1/resources', pagination), json, true);
      return;
    }
    if (verb === 'get') {
      output(
        await request(
          'GET',
          `/v1/resources/${encode(required(arg, 'server ID'))}`,
          v['include-deleted'] ? { includeDeleted: true } : undefined,
        ),
        json,
      );
      return;
    }
    if (verb === 'wait') {
      const id = required(arg, 'server ID');
      if (v['task-id'] || v.action || v['expected-version']) {
        if (
          v.deleted ||
          !v['task-id'] ||
          !v.action ||
          !['start', 'stop', 'reboot'].includes(v.action) ||
          (!v['expected-version'] && !v['task-id'].startsWith('noop:')) ||
          (v['expected-version'] !== undefined &&
            (!/^\d+$/.test(v['expected-version']) ||
              !Number.isSafeInteger(Number(v['expected-version']))))
        )
          fail(
            'Operation wait requires --task-id, --action start|stop|reboot and --expected-version for non-noop tasks',
          );
      }
      if (!/^[a-z_][a-z0-9_-]*[$]?$/i.test(v.user || v.username || 'root'))
        fail('Invalid SSH user');
      const ready = await waitFor(
        {
          resourceId: id,
          ...(v['task-id']
            ? {
                taskId: v['task-id'],
                action: v.action,
                ...(v['expected-version'] === undefined
                  ? {}
                  : { expectedVersion: Number(v['expected-version']) }),
              }
            : {}),
        },
        v.deleted ? 'delete' : v.action || 'create',
        Number(v.timeout ?? 600),
      );
      output(ready, json);
      const ip = ready?.data?.status?.ips?.find(primaryIPv4);
      if (ip)
        console.error(
          sshCommand(sshArguments(v.user || v.username || 'root', String(ip.address ?? ip.ip))),
        );
      return;
    }
    if (verb === 'ssh') {
      const result = await request('GET', `/v1/resources/${encode(required(arg, 'server ID'))}`);
      const ip = (result.data?.status?.ips ?? []).find(primaryIPv4);
      if (!ip) throw new CliError('no_address', 'No primary IPv4 address available');
      const sshArgs = sshArguments(
        v.user || v.username || 'root',
        String(ip.address ?? ip.ip),
        v.identity,
      );
      if (v.print || v['print-command']) {
        const command = sshCommand(sshArgs);
        if (json) console.log(JSON.stringify({ command }));
        else console.log(command);
      } else {
        if (json) fail('-o json requires --print for SSH');
        const status = await new Promise<number>((resolve, reject) => {
          const env = Object.fromEntries(
            Object.entries(process.env).filter(([name]) => !/^MONOVPS_/i.test(name)),
          );
          const child = spawn('ssh', sshArgs, { stdio: 'inherit', env });
          child.on('error', reject);
          child.on('exit', (code, signal) => resolve(code ?? (signal ? 128 : 1)));
        });
        process.exitCode = status;
      }
      return;
    }
    if (verb === 'create') {
      const saved = key && !v['dry-run'] ? await loadIntent(key) : undefined;
      if (saved && !v.replay) fail('Pending intent exists; use --replay to retry it');
      if (v.replay && !saved) fail('No pending intent for this key');
      if (!saved && v['ttl-seconds'] !== undefined)
        throw new CliError(
          'ttl_unavailable',
          'Automatic deletion is unavailable for new servers until settlement is supported',
          2,
        );
      const ttl =
        v['ttl-seconds'] === undefined ? saved?.body?.spec?.ttlSeconds : Number(v['ttl-seconds']);
      if (v.auto) {
        if (placeFlags.some((flag) => v[flag as keyof typeof v] !== undefined))
          fail('Automatic and exact placement cannot be combined');
        let requirements: Obj;
        try {
          requirements = JSON.parse(required(v.requirements, '--requirements'));
        } catch {
          return fail('--requirements must be a JSON object');
        }
        const spec = {
          hostname: required(v.hostname, '--hostname'),
          ...(v['ssh-key']?.length ? { sshKeyIds: v['ssh-key'] } : {}),
        };
        if (!v['ssh-key']?.length && !v['no-ssh-key'])
          fail('Supply --ssh-key or explicitly opt out with --no-ssh-key');
        if (v['ssh-key']?.length && v['no-ssh-key']) fail('--no-ssh-key conflicts with --ssh-key');
        const maxAttempts = Number(v['max-attempts'] ?? 3),
          sort = v.sort ?? 'price';
        if (saved) {
          assertAutomaticReplay(saved, spec, requirements, sort, maxAttempts);
          const receipt = {
            ...(await dispatchIntent('POST', '/v1/resources', saved.query, saved.body, key!)),
            idempotencyKey: key,
          };
          const ready = v.wait
            ? await waitFor(receipt, 'create', Number(v.timeout ?? 600))
            : undefined;
          printCreateResult(receipt, ready, json, spec.hostname);
          return;
        }
        if (v.wait && v['dry-run']) fail('--wait cannot be combined with --dry-run');
        const quoted = await quoteAutomatic(spec, requirements, sort, maxAttempts);
        if (v['dry-run']) {
          if (json)
            output(
              { ...quoted.q, quoteFingerprint: quoted.quoteFingerprint, approval: quoted.approval },
              true,
            );
          else
            console.log(
              `${quoted.summary}\nApprove with: --yes --approve-quote ${quoted.quoteFingerprint}`,
            );
          return;
        }
        console.error(quoted.summary);
        if (v.yes && v['approve-quote'] !== quoted.quoteFingerprint)
          fail(
            'Unattended create requires --approve-quote matching the fresh --dry-run fingerprint',
          );
        await confirm(
          'Accept the quoted rates, traffic terms and policies for automatic placement?',
          !!v.yes,
        );
        const fresh = await quoteAutomatic(spec, requirements, sort, maxAttempts);
        if (fresh.quoteFingerprint !== quoted.quoteFingerprint)
          fail('Terms or ranked placements changed; obtain a new quote');
        const requestKey = key ?? randomUUID();
        const receipt = {
          ...(await dispatchIntent('POST', '/v1/resources', undefined, fresh.body, requestKey)),
          idempotencyKey: requestKey,
        };
        const ready = v.wait
          ? await waitFor(receipt, 'create', Number(v.timeout ?? 600))
          : undefined;
        printCreateResult(receipt, ready, json, spec.hostname);
        return;
      }
      const spec = {
        ...(await placement(saved)),
        hostname: required(v.hostname, '--hostname'),
        ...(ttl === undefined ? {} : { ttlSeconds: ttl }),
        ...(v['ssh-key']?.length ? { sshKeyIds: v['ssh-key'] } : {}),
      };
      if (v.wait && v['dry-run']) fail('--wait cannot be combined with --dry-run');
      if (
        v['ttl-seconds'] &&
        (!Number.isSafeInteger(Number(v['ttl-seconds'])) ||
          Number(v['ttl-seconds']) < 60 ||
          Number(v['ttl-seconds']) > 604800)
      )
        fail('Invalid TTL');
      if (!v['ssh-key']?.length && !v['no-ssh-key'])
        fail('Supply --ssh-key or explicitly opt out with --no-ssh-key');
      if (v['ssh-key']?.length && v['no-ssh-key']) fail('--no-ssh-key conflicts with --ssh-key');
      if (saved) {
        if (!isDeepStrictEqual(saved.body?.spec, spec))
          fail('Pending key belongs to a different intent');
        const result = await dispatchIntent('POST', '/v1/resources', saved.query, saved.body, key!);
        const receipt = { ...result, idempotencyKey: key };
        const ready = v.wait
          ? await waitFor(receipt, 'create', Number(v.timeout ?? 600))
          : undefined;
        printCreateResult(receipt, ready, json, spec.hostname);
        return;
      }
      let attempts = 0;
      const selectedPlacement = {
        providerKey: spec.providerKey,
        planProviderId: spec.planProviderId,
        canonicalLocationCode: spec.canonicalLocationCode,
        canonicalImageCode: spec.canonicalImageCode,
      };
      while (true) {
        const q = await quotePlacement(selectedPlacement);
        if (!Number.isSafeInteger(q.data?.unitPriceMicros) || q.data.unitPriceMicros < 0)
          throw new CliError('invalid_quote', 'Quote has no valid hourly price');
        const approval = await createApproval(spec);
        const quoteFingerprint = await fingerprint(selectedPlacement, q, approval);
        if (v['dry-run']) {
          if (json) output({ ...q, quoteFingerprint, approval }, true);
          else
            console.log(
              `${quoteSummary(spec, q.data, approval)}\nApprove with: --yes --approve-quote ${quoteFingerprint}`,
            );
          return;
        }
        if (debug || json) console.error(JSON.stringify({ approval, quote: q.data }, null, 2));
        else console.error(quoteSummary(spec, q.data, approval));
        if (v.yes && v['approve-quote'] !== quoteFingerprint)
          fail(
            'Unattended create requires --approve-quote matching the fresh --dry-run fingerprint',
          );
        await confirm(
          'Accept the quoted rate, traffic terms and policies and create this server?',
          (!!v.yes || !!v.bypass) && attempts === 0,
        );
        try {
          const fresh = await quotePlacement(selectedPlacement);
          if (
            (await fingerprint(selectedPlacement, fresh, await createApproval(spec))) !==
            (await fingerprint(selectedPlacement, q, approval))
          )
            throw new CliError('commercial_terms_mismatch', 'Terms changed');
          const result = await createFromQuote(spec, fresh, attempts ? undefined : key, v.image);
          const receipt = { ...result, idempotencyKey: result.idempotencyKey };
          const ready = v.wait
            ? await waitFor(receipt, 'create', Number(v.timeout ?? 600))
            : undefined;
          printCreateResult(receipt, ready, json, spec.hostname);
          return;
        } catch (e) {
          if (
            !(e instanceof CliError) ||
            e.status === 429 ||
            !['legal_version_changed', 'commercial_terms_mismatch'].includes(e.code) ||
            ++attempts > 2
          )
            throw e;
          if (!process.stdin.isTTY || !process.stderr.isTTY)
            fail('Terms changed; rerun and accept the new quote');
          console.error('Terms changed; obtaining a new quote.');
        }
      }
    }
    if (verb === 'delete') {
      const id = required(arg, 'server ID');
      const saved = key ? await loadIntent(key) : undefined;
      if (saved && !v.replay) fail('Pending intent exists; use --replay to retry it');
      if (v.replay && !saved) fail('No pending intent for this key');
      if (saved) {
        const amount = v['confirm-traffic-settlement'];
        if ((amount ?? undefined) !== (saved.query?.confirmTrafficSettlementMicros ?? undefined))
          fail('Pending key belongs to a different intent');
        const replay = await deleteWithSettlement(
          id,
          amount === undefined ? undefined : Number(amount),
          false,
          key,
        );
        if (replay.status === 'approval_required')
          throw new CliError(
            'traffic_settlement_confirmation_required',
            `Traffic settlement requires approval; estimate: ${settlementSummary(replay.settlement)}`,
            2,
            undefined,
            replay.settlement,
          );
        const receipt = { ...replay, resourceId: replay.resourceId ?? id, idempotencyKey: key };
        const gone = v.wait
          ? await waitFor(receipt, 'delete', Number(v.timeout ?? 600))
          : undefined;
        printDeleteResult(receipt, gone, json);
        return;
      }
      const existing = await request('GET', `/v1/resources/${encode(id)}`);
      await confirm(
        'Terminate server?',
        !!v.yes || !!v.bypass,
        existing.data?.spec?.hostname ?? id,
      );
      const amount = v['confirm-traffic-settlement'];
      if (amount && !/^(0|[1-9]\d*)$/.test(amount)) fail('Settlement must be integer USD micros');
      const dispatchKey = key ?? randomUUID();
      const result = await deleteWithSettlement(
        id,
        amount === undefined ? undefined : Number(amount),
        false,
        dispatchKey,
      );
      if (result.status === 'approval_required')
        throw new CliError(
          'traffic_settlement_confirmation_required',
          `Traffic settlement requires approval; estimate: ${settlementSummary(result.settlement)}. Rerun with --confirm-traffic-settlement <exact micros>`,
          2,
          undefined,
          result.settlement,
        );
      const receipt = {
        ...result,
        resourceId: result.resourceId ?? id,
        idempotencyKey: result.idempotency_key ?? dispatchKey,
      };
      const gone = v.wait ? await waitFor(receipt, 'delete', Number(v.timeout ?? 600)) : undefined;
      printDeleteResult(receipt, gone, json);
      return;
    }
    if (verb === 'start' || verb === 'stop' || verb === 'reboot') {
      const id = required(arg, 'server ID');
      await confirm(`${verb} ${id}?`, !!v.yes || !!v.bypass);
      const actionKey = key ?? randomUUID();
      const result = await request(
        'POST',
        `/v1/resources/${encode(id)}/actions`,
        undefined,
        { type: verb },
        actionKey,
      );
      const receipt = {
        ...(result ?? { status: 'accepted', resourceId: id, action: verb, replayed: true }),
        idempotencyKey: actionKey,
      };
      const completed = v.wait
        ? await waitFor(receipt, verb, Number(v.timeout ?? 600), true)
        : undefined;
      output(
        completed ? { status: 'completed', receipt, operation: completed.data } : receipt,
        json,
      );
      return;
    }
    fail('Unknown servers command');
  }
  if (noun === 'ssh-keys') {
    if (verb === 'list') {
      output(await request('GET', '/v1/ssh-keys'), json);
      return;
    }
    if (verb === 'add') {
      const name = required(v.name, '--name'),
        file = required(v['public-key-file'], '--public-key-file');
      const publicKey = await readFile(file, 'utf8');
      await rejectSecret(publicKey);
      await confirm(`Add SSH key ${name}?`, !!v.yes || !!v.bypass);
      output(await request('POST', '/v1/ssh-keys', undefined, { name, publicKey }, key), json);
      return;
    }
    if (verb === 'delete') {
      const id = required(arg, 'SSH key ID');
      await confirm(`Delete SSH key ${id}?`, !!v.yes || !!v.bypass);
      const result = await request(
        'DELETE',
        `/v1/ssh-keys/${encode(id)}`,
        undefined,
        undefined,
        key,
      );
      if (!json) console.log('SSH key cleanup accepted');
      output(result, json);
      return;
    }
    fail('Unknown ssh-keys command');
  }
  fail('Unknown command');
}
context
  .run({}, () => main())
  .catch((error: unknown) => {
    const e = error instanceof CliError ? error : new CliError('error', 'Unexpected error');
    if (outputMode && !mcpMode)
      console.log(
        JSON.stringify({
          error: {
            code: e.code,
            message: e.message,
            correlationId: e.correlationId ?? null,
            status: e.status ?? null,
            ...(e.extra ? { meta: e.extra } : {}),
          },
        }),
      );
    else {
      console.error(`${e.code}: ${e.message}${e.correlationId ? ` (${e.correlationId})` : ''}`);
      const meta = (e.extra && typeof e.extra === 'object' ? e.extra : {}) as Obj;
      const r = meta.receipt as Obj | undefined;
      if (r && typeof r === 'object') {
        const parts = [
          r.status && `status ${r.status}`,
          r.action && `action ${r.action}`,
          r.resourceId && `resource ${r.resourceId}`,
          r.taskId && `task ${r.taskId}`,
          r.idempotencyKey && `idempotency key ${r.idempotencyKey}`,
        ].filter(Boolean);
        if (parts.length) console.error(`Receipt: ${parts.join('; ')}`);
      }
      if (typeof meta.resume === 'string') console.error(`Resume with: ${meta.resume}`);
    }
    process.exitCode = e.exit;
  });
