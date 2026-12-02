import { beforeAll, beforeEach, afterAll, describe, expect, it, vi } from 'vitest';
import { execFileSync, spawnSync, spawn } from 'node:child_process';
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
  statSync,
  mkdirSync,
  chmodSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { version } from './package.json';

vi.setConfig({ testTimeout: 30000, hookTimeout: 30000 });

const dir = mkdtempSync(join(tmpdir(), 'monovps-test-'));
const preload = join(dir, 'mock.mjs');
const calls = join(dir, 'calls');
beforeAll(() => {
  execFileSync('pnpm', ['build'], { stdio: 'pipe' });
  writeFileSync(
    preload,
    `import {appendFileSync, existsSync, readFileSync, writeFileSync} from 'node:fs';
  import os from 'node:os'; import {syncBuiltinESMExports} from 'node:module';
  if (process.env.TEST_CONFIG_HOME) { os.homedir = () => process.env.TEST_CONFIG_HOME; syncBuiltinESMExports(); }
  let count = 0;
  if (process.env.SCENARIO === 'cancel-signing') {
    const sign = crypto.subtle.sign.bind(crypto.subtle); let signatures = 0;
    crypto.subtle.sign = async (...args) => { if (++signatures === 3) { writeFileSync(process.env.TEST_CONFIG_HOME + '/signing', 'waiting'); await new Promise(r => setTimeout(r, 700)); } return sign(...args); };
  }
  globalThis.fetch = async request => {
    const body = await request.clone().text();
    appendFileSync(process.env.CALLS, JSON.stringify({method:request.method,url:request.url,headers:Object.fromEntries(request.headers),redirect:request.redirect,body,at:Date.now()})+'\\n');
    const path = new URL(request.url).pathname.replace('/v1/public/catalog/', '/v1/catalog/');
    if (process.env.SCENARIO==='benchmark-columns' && path==='/v1/catalog/plans') return Response.json({data:[{providerKey:'p',planId:'plan',name:'Benchmarked',locations:[{canonicalCode:'loc',regionCode:'regional-label',available:true,usdHourlyPriceMicros:1000,benchmarks:[{providerKey:'p',planId:'plan',region:'native-region',stale:false,cpuMethod:'sysbench-events/s',metrics:{cpu_single:{median:1234},disk_read_iops:{median:23456},disk_write_iops:{median:21000},steal_busy:{median:1.25}}}]}]}],meta:{nextCursor:null}});
    if (path === '/v1/placements/search') return Response.json({candidates:[{providerKey:'p',planProviderId:'plan',canonicalLocationCode:'loc',providerLocationId:'native-loc',canonicalImageCode:'img'}],excluded:[]});
    let status = 200, result = {data:[]};
    if (process.env.SCENARIO === 'committed-lost' && path === '/v1/resources' && request.method === 'POST') {
      const marker = process.env.TEST_CONFIG_HOME + '/committed';
      const intent = JSON.stringify({key:request.headers.get('idempotency-key'),body});
      if (!existsSync(marker)) writeFileSync(marker, intent);
      else if (readFileSync(marker, 'utf8') !== intent) throw new Error('idempotency conflict');
      throw new Error('reply lost after commit');
    }
    if (process.env.SCENARIO === 'committed-replay' && path === '/v1/resources' && request.method === 'POST') {
      const marker = process.env.TEST_CONFIG_HOME + '/committed';
      if (!existsSync(marker) || readFileSync(marker, 'utf8') !== JSON.stringify({key:request.headers.get('idempotency-key'),body})) throw new Error('idempotency conflict');
      return Response.json({status:'accepted',resourceId:'r',taskId:'noop:r:provision',action:'provision'}, {status:202});
    }
    if (['alias-lost','alias-added'].includes(process.env.SCENARIO) && path === '/v1/catalog/images') return Response.json({data:[{canonicalCode:'ubuntu-24.04-x64',distribution:'ubuntu',version:'24.04'}, ...(process.env.SCENARIO === 'alias-added' ? [{canonicalCode:'ubuntu-24.04-arm64',distribution:'ubuntu',version:'24.04'}] : [])],meta:{nextCursor:null}});
    if (process.env.SCENARIO === 'alias-lost' && path === '/v1/catalog/plans') return Response.json({data:[{providerKey:'p',planId:'plan',locations:[{canonicalCode:'loc',available:true,canonicalImageCodes:['ubuntu-24.04-x64']}]}],meta:{nextCursor:null}});
    if (process.env.SCENARIO === 'alias-lost' && path === '/v1/resources' && request.method === 'POST') throw new Error('lost committed reply');
    if (process.env.SCENARIO === 'noop-action' && path === '/v1/resources/r/actions' && request.method === 'POST') return Response.json({status:'accepted',resourceId:'r',taskId:'noop:r:stop',action:'stop'}, {status:202});
    if (process.env.SCENARIO === 'noop-success' && path.includes('/operations/')) return Response.json({data:{phase:'completed'}});
    if (process.env.SCENARIO === 'retry-503' && request.method === 'GET') return Response.json({errors:[{code:'maintenance',detail:'later'}]}, {status:503,headers:{'retry-after':'1'}});
    if (process.env.SCENARIO === 'gone' && path === '/v1/resources/r' && request.method === 'DELETE') return Response.json({status:'accepted',resourceId:'r',taskId:'term:t',action:'terminate'}, {status:202});
    if (process.env.SCENARIO === 'throttled-create' && ((path === '/v1/resources' && request.method === 'POST') || (path === '/v1/resources/r' && request.method === 'DELETE'))) return Response.json({errors:[{code:'rate_limited',detail:'slow'}]}, {status:429});
    if (process.env.SCENARIO === 'terms-once' && path === '/v1/resources' && request.method === 'POST' && count++ === 0) return Response.json({errors:[{code:'commercial_terms_mismatch'}]}, {status:422});
    if (process.env.SCENARIO === 'lost-then-terms' && path === '/v1/resources' && request.method === 'POST') { if (count++ === 0) throw new Error('lost committed response'); return Response.json({errors:[{code:'commercial_terms_mismatch',detail:'changed'}]}, {status:422}); }
    if (process.env.SCENARIO === 'lost-then-auth' && path === '/v1/resources' && request.method === 'POST') { if (count++ === 0) throw new Error('lost committed response'); return Response.json({errors:[{code:'scope_denied',detail:'revoked'}]}, {status:403}); }
    if (process.env.SCENARIO === 'missing404') return Response.json({errors:[{code:'not_found',detail:'missing'}]}, {status:404});
    if (process.env.SCENARIO === 'auth401') return Response.json({errors:[{code:'unauthorized',detail:'revoked'}]}, {status:401});
    if (process.env.SCENARIO === 'accepted-then-auth' && path === '/v1/resources/r' && request.method === 'GET') return Response.json({errors:[{code:'unauthorized',detail:'revoked'}]}, {status:401});
    if (process.env.SCENARIO === 'failed-tombstone' && path === '/v1/resources/r' && request.method === 'GET') return Response.json({data:{id:'r',phase:'failed',deletionAcceptedAt:1,providerConfirmedAt:null}});
    if (process.env.SCENARIO === 'retry-hint' && request.method === 'GET' && count++ === 0) return Response.json({errors:[{code:'rate_limited',detail:'slow'}]}, {status:429,headers:{'retry-after':'0.05'}});
    if (process.env.SCENARIO === 'long-rate' && request.method === 'GET') return Response.json({errors:[{code:'rate_limited',detail:'slow'}],meta:{correlationId:'rate-corr'}}, {status:429,headers:{'retry-after':'10'}});
    if (process.env.SCENARIO === 'maintenance' && request.method === 'GET') return Response.json({errors:[{code:'maintenance',detail:'later'}],meta:{correlationId:'maintenance-corr'}}, {status:503,headers:{'retry-after':'300'}});
    if (process.env.SCENARIO === 'regional' && path === '/v1/catalog/images') return Response.json({data:[{canonicalCode:'ubuntu-24.04-x64',distribution:'Ubuntu',version:'24.04'}],meta:{nextCursor:null}});
    if (process.env.SCENARIO === 'regional' && path === '/v1/catalog/plans') return Response.json({data:[{providerKey:'p',planId:'plan',usdHourlyPriceMicros:100,locations:[{canonicalCode:'cheap',available:true,usdHourlyPriceMicros:1000,usdMonthlyCapMicros:5000,trafficOverage:{customerMicros:'12',unitBytes:'1000'},canonicalImageCodes:['ubuntu-24.04-x64']},{canonicalCode:'expensive',available:true,usdHourlyPriceMicros:3000,minimumBilledHours:24,minimumChargeMicros:72000,usdMonthlyCapMicros:null,trafficOverage:null,canonicalImageCodes:['ubuntu-24.04-x64']},{canonicalCode:'unpriced',available:true,usdHourlyPriceMicros:null,canonicalImageCodes:['ubuntu-24.04-x64']}]}],meta:{nextCursor:null}});
    if (process.env.SCENARIO === 'images-ambiguous' && path === '/v1/catalog/images') return Response.json({data:[{canonicalCode:'ubuntu-24.04-a',distribution:'ubuntu',version:'24.04'},{canonicalCode:'ubuntu-24.04-b',distribution:'ubuntu',version:'24.04'}],meta:{nextCursor:null}});
    if (process.env.SCENARIO === 'traffic-details' && path === '/v1/resources/commercial-quote') return Response.json({data:{unitPriceMicros:1000,monthlyCapMicros:600000,terms:{version:'v',digest:'c'.repeat(64)},commercialAcceptance:{accepted:true},traffic:{type:'B',includedBytes:'1000000000000',overage:{customerMicros:'2157',unitBytes:'1000000000'},proration:'hourly',policyOptions:['pay','suspend'],accrual:{interval:'hourly',earnedBytes:'1000'}},providerAup:{url:'https://example.com/aup'}}});
    if (process.env.SCENARIO === 'traffic-real' && path === '/v1/resources/commercial-quote') return Response.json({data:{unitPriceMicros:18082,monthlyCapMicros:null,terms:{version:'v',digest:'c'.repeat(64)},commercialAcceptance:{accepted:true},traffic:{includedBytes:'1000000000000',overage:{customerMicros:'2157',unitBytes:'1000000000'}},providerAup:{url:'https://example.com/aup'}}});
    if (process.env.SCENARIO === 'images-alias' && path === '/v1/catalog/images') return Response.json({data:[{canonicalCode:'ubuntu-24.04-x64',distribution:'ubuntu',version:'24.04'},{canonicalCode:'debian-12-x64',distribution:'debian',version:'12'}],meta:{nextCursor:null}});
    if (process.env.SCENARIO === 'images-alias' && path === '/v1/catalog/plans') return Response.json({data:[{providerKey:'p',planId:'plan',locations:[{canonicalCode:'loc',available:true,canonicalImageCodes:['ubuntu-24.04-x64']}]}],meta:{nextCursor:null}});
    if (process.env.SCENARIO === 'redirect') return new Response(null, {status:307,headers:{location:'https://other.example/'}});
    if (process.env.SCENARIO === 'rate-read' && request.method === 'GET' && count++ === 0) return Response.json({errors:[{code:'rate_limited'}]}, {status:429,headers:{'retry-after':'0'}});
    if (process.env.SCENARIO === 'list-row' && path === '/v1/resources') return Response.json({data:[{id:'r',spec:{hostname:'host',canonicalLocationCode:'loc',planProviderId:'plan'},status:{phase:'running',ips:[{isPrimary:true,address:'1.2.3.4'}]},createdAt:123}],meta:{nextCursor:null}});
    if (process.env.SCENARIO === 'gone' && path === '/v1/resources/r' && request.method === 'GET' && new URL(request.url).searchParams.has('includeDeleted')) return Response.json({data:{id:'r',deletionAcceptedAt:1,providerConfirmedAt:2}});

    if (path === '/v1/resources/commercial-quote' && process.env.SCENARIO === 'mode-unavailable')
      return Response.json({errors:[{code:'billing_mode_unavailable',detail:'This placement does not offer the mode'}]}, {status:422});
    if (path === '/v1/resources/commercial-quote' && ['mode-per-minute', 'auto-native'].includes(process.env.SCENARIO)) {
      if (process.env.SCENARIO === 'mode-per-minute' && JSON.parse(body).billing_mode !== 'per_minute') throw new Error('Missing requested billing mode');
      return Response.json({data:{unitPriceMicros:1000,billingModePrice:{mode:'per_minute',amountMicros:17,intervalSeconds:60},terms:{version:'v',digest:'c'.repeat(64)},commercialAcceptance:{accepted:true}}});
    }
    if (process.env.SCENARIO === 'create-quota' && path === '/v1/resources' && request.method === 'POST') return Response.json({errors:[{code:'quota_exceeded',detail:'quota'}]}, {status:429});
    if (process.env.SCENARIO === 'create-funds' && path === '/v1/resources' && request.method === 'POST') return Response.json({errors:[{code:'wallet_balance_insufficient',detail:'insufficient'}]}, {status:402});
    if (process.env.SCENARIO === 'bypass-lost' && path === '/v1/resources/r' && request.method === 'DELETE') {
      if (new URL(request.url).searchParams.has('confirmTrafficSettlementMicros')) throw new Error('lost confirmed delete');
      return Response.json({errors:[{code:'traffic_settlement_confirmation_required',detail:'confirm'}],meta:{settlementMicros:123}},{status:409});
    }
    if (process.env.SCENARIO === 'bodyless-settlement' && path === '/v1/resources/r' && request.method === 'DELETE') {
      if (new URL(request.url).searchParams.has('confirmTrafficSettlementMicros')) return new Response(null,{status:409});
      return Response.json({errors:[{code:'traffic_settlement_confirmation_required',detail:'confirm'}],meta:{settlementMicros:123}},{status:409});
    }
    if (process.env.SCENARIO === 'tombstone' && path === '/v1/resources/r') {
      if (request.method === 'DELETE') return Response.json({errors:[{code:'not_found'}]},{status:404});
      return Response.json({data:{id:'r',phase:'terminated',deletionAcceptedAt:1,providerConfirmedAt:2}});
    }
    if (process.env.SCENARIO === 'lost-delete' && path === '/v1/resources/r' && request.method === 'DELETE') throw new Error('lost');
    if (process.env.SCENARIO === 'empty-delete' && path === '/v1/resources/r' && request.method === 'DELETE') return new Response(null, {status: 202});
    if (process.env.SCENARIO === 'empty-key' && path === '/v1/ssh-keys/k' && request.method === 'DELETE') return new Response(null, {status: 202});
    if (process.env.SCENARIO === 'settlement-change' && path === '/v1/resources/r' && request.method === 'DELETE') return Response.json({errors:[{code:'traffic_settlement_confirmation_required',detail:'changed'}],meta:{settlementMicros:124}}, {status:409});
    if (process.env.SCENARIO === 'empty202' && path === '/v1/resources/r/actions') return new Response(null, {status: 202});
    if (process.env.SCENARIO === 'lost' && path === '/v1/resources' && request.method === 'POST') throw new Error('lost');
    if (process.env.SCENARIO === 'fast-failure' && path.includes('/operations/')) throw new Error('transport failed');
    if (process.env.SCENARIO === 'no-primary-v4' && path === '/v1/resources/r' && request.method === 'GET') return Response.json({data:{status:{phase:'running',ips:[{address:'2001:db8::1',isPrimary:true},{address:'1.2.3.4',isPrimary:false}]}}});
    if (process.env.SCENARIO === 'slow' && path.includes('/operations/')) await new Promise(r => setTimeout(r, 300));
    if (process.env.SCENARIO === 'retry' && count++ === 0) { status=409; result={errors:[{code:'request_in_progress',detail:'pending'}]}; }
    else if (process.env.SCENARIO === 'funds') { status=402; result={errors:[{code:'wallet_balance_insufficient',message:'low funds'}],meta:{correlationId:'corr'}}; }
    else if (process.env.SCENARIO === 'topup') { status=402; result={errors:[{code:'wallet_topup_required',detail:'fund wallet'}]}; }
    else if (process.env.SCENARIO === 'quota') { status=409; result={errors:[{code:'tenant_quota_exceeded',detail:'quota'}]}; }
    else if (process.env.SCENARIO === 'rate') { status=429; result={errors:[{code:'rate_limit_exceeded',detail:'slow down'}]}; }
    else if (process.env.SCENARIO === 'scope') { status=403; result={errors:[{code:'scope_denied',detail:'denied'}]}; }
    else if (path === '/v1/catalog/plans' && process.env.SCENARIO === 'later' && !new URL(request.url).searchParams.get('cursor')) result={data:[],meta:{nextCursor:1}};
    else if (path === '/v1/ssh-keys') result={data:[{id:'key-one',name:'Laptop',fingerprint:'SHA256:one'},{id:'key-two',name:'Desktop',fingerprint:'SHA256:two'}]};
    else if (path === '/v1/catalog/plans') result={data:[{providerKey:'p',planId:'plan',name:'Small',cpuCores:2,memoryMb:4096,usdHourlyPriceMicros:9999,locations:[{canonicalCode:'loc',city:'Berlin',available:true,usdHourlyPriceMicros:1000,usdMonthlyCapMicros:600000,trafficOverage:{customerMicros:'12',unitBytes:'1000'},canonicalImageCodes:['img']}]} ],meta:{nextCursor:null}};
    else if (path === '/v1/catalog/images') result={data:[{canonicalCode:'img',name:'Linux'}],meta:{nextCursor:null}};
    else if (path === '/v1/resources/commercial-quote') result={data:{unitPriceMicros:1000,monthlyCapMicros:process.env.SCENARIO === 'monthly-price-change' ? 800000 : 600000,terms:{version:'v',digest:'c'.repeat(64)},commercialAcceptance:{accepted:true,termsVersionId:'tariff-v1',termsDigest:'a'.repeat(64),billabilityPolicyId:'policy-v1',billabilityPolicyDigest:'b'.repeat(64)},traffic:{includedBytes:'1000000',overage:{customerMicros:'12',unitBytes:'1000'}},providerAup:{provider:'p',url:'https://example.com/aup'}}};
    else if (path === '/v1/resources' && request.method === 'POST' && process.env.SCENARIO === 'terms') {status=422;result={errors:[{code:'commercial_terms_mismatch',detail:'changed'}]};}
    else if (path === '/v1/resources' && request.method === 'POST') {status=202; result={status:'accepted',resourceId:'r',taskId:process.env.SCENARIO === 'readiness' ? 'workflow' : 'noop:r:provision',action:'provision'};}
    else if (path === '/v1/resources/r/actions') {status=202;result={status:'accepted',resourceId:'r',taskId:'t',action:'start',expectedVersion:2};}
    else if (path === '/v1/resources/r/operations/t') result={data:{phase:process.env.SCENARIO === 'timeout' ? 'running' : 'completed'}};
    else if (path === '/v1/resources/r' && request.method === 'GET') result={data:{spec:{hostname:'host',userData:'private-cloud-init',note:'the active secret is secret'},status:{phase:'running',ips:[{address:'1.2.3.4',version:4,isPrimary:true}]}}};
    else if (path === '/v1/resources/r' && request.method === 'DELETE' && process.env.SCENARIO === 'settlement') { if (new URL(request.url).searchParams.get('confirmTrafficSettlementMicros') === '123') {status=202;result={status:'accepted',resourceId:'r',taskId:'t',action:'terminate'};} else {status=409;result={errors:[{code:'traffic_settlement_confirmation_required',detail:'confirm'}],meta:{settlementMicros:123,estimate:{countedBytes:'1000',earnedAllowanceBytes:'500',overageNowMicros:200,keepCostMicros:150,keepHours:4,chosenMicros:150,rule:'keep_cost',alreadyChargedMicros:27}}};} }
    return Response.json(result,{status});
  };`,
  );
});
beforeEach(() =>
  rmSync(join(dir, '.config', 'monovps', 'pending'), { recursive: true, force: true }),
);
afterAll(() => rmSync(dir, { recursive: true, force: true }));
function run(args: string[], scenario = '', overrides: NodeJS.ProcessEnv = {}) {
  writeFileSync(calls, '');
  const result = spawnSync(
    process.execPath,
    ['--import', preload, resolve('dist/monovps.mjs'), ...args],
    {
      encoding: 'utf8',
      env: {
        ...process.env,
        MONOVPS_API_KEY_ID: 'key',
        MONOVPS_API_SECRET: 'secret',
        CALLS: calls,
        TEST_CONFIG_HOME: dir,
        SCENARIO: scenario,
        ...overrides,
      },
    },
  );
  return {
    ...result,
    requests: readFileSync(calls, 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line)),
  };
}
const placement = ['--provider', 'p', '--plan', 'plan', '--location', 'loc', '--image', 'img'];
function approvedCreate(args: string[]): string[] {
  const quoteArgs: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (['--yes', '--wait', '--replay'].includes(args[i])) continue;
    if (['--timeout', '--idempotency-key', '--approve-quote'].includes(args[i])) {
      i++;
      continue;
    }
    quoteArgs.push(args[i]);
  }
  const quote = run([...quoteArgs, '--dry-run', '-o', 'json']);
  if (quote.status !== 0) throw new Error(quote.stderr);
  return [...args, '--approve-quote', JSON.parse(quote.stdout).quoteFingerprint];
}

describe('CLI requests', () => {
  it('browses without signing and preserves JSON envelopes', () => {
    const r = run(['locations', '-o', 'json']);
    expect(r.status).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual({ data: [] });
    expect(r.requests[0].headers['x-signature']).toBeUndefined();
    expect(r.requests[0].headers['x-tenant-id']).toBeUndefined();
    expect(r.requests[0].url).toContain('/v1/public/catalog/locations');
  });
  it('dry-run sends only a quote POST', () => {
    const r = run([
      'servers',
      'create',
      ...placement,
      '--hostname',
      'host',
      '--no-ssh-key',
      '--dry-run',
      '-o',
      'json',
    ]);
    expect(r.status).toBe(0);
    expect(
      r.requests.filter((x) => x.method !== 'GET').map((x) => new URL(x.url).pathname),
    ).toEqual(['/v1/resources/commercial-quote']);
  });
  it('refuses noninteractive create without assent', () => {
    const r = run(['servers', 'create', ...placement, '--hostname', 'host', '--no-ssh-key']);
    expect(r.status).toBe(2);
    expect(
      r.requests.some((x) => x.method === 'POST' && new URL(x.url).pathname === '/v1/resources'),
    ).toBe(false);
  });
  it('retries with stable idempotency and fresh signatures', () => {
    const r = run(['ssh-keys', 'delete', 'key-id', '--yes'], 'retry');
    expect(r.status).toBe(0);
    expect(r.requests).toHaveLength(2);
    expect(r.requests[0].headers['idempotency-key']).toBe(r.requests[1].headers['idempotency-key']);
    expect(r.requests[0].headers['x-signature']).not.toBe(r.requests[1].headers['x-signature']);
  });
  it('requires explicit settlement amount', () => {
    const r = run(['servers', 'delete', 'r', '--yes', '-o', 'json'], 'settlement');
    expect(r.status).toBe(2);
    expect(JSON.parse(r.stdout).error.meta.settlementMicros).toBe(123);
  });
  it('dispatches settlement only when the supplied amount matches the estimate', () => {
    const mismatch = run(
      ['servers', 'delete', 'r', '--yes', '--confirm-traffic-settlement', '124'],
      'settlement',
    );
    expect(mismatch.status).toBe(2);
    expect(mismatch.requests.filter((x) => x.method === 'DELETE')).toHaveLength(1);
    const match = run(
      ['servers', 'delete', 'r', '--yes', '--confirm-traffic-settlement', '123'],
      'settlement',
    );
    expect(match.status).toBe(0);
    expect(match.requests.filter((x) => x.method === 'DELETE')).toHaveLength(1);
    expect(
      new URL(match.requests.at(-1).url).searchParams.get('confirmTrafficSettlementMicros'),
    ).toBe('123');
  });
  it('handles message and detail error envelopes', () => {
    const r = run(['wallet', '-o', 'json'], 'funds');
    expect(r.status).toBe(5);
    expect(JSON.parse(r.stdout).error).toMatchObject({
      message: 'low funds',
      correlationId: 'corr',
    });
    expect(run(['wallet'], 'scope').status).toBe(3);
  });
  it('prints primary IPv4 and never fetches passwords', () => {
    const r = run(['servers', 'ssh', 'r', '--print']);
    expect(r.status).toBe(0);
    expect(r.stdout.trim()).toBe('ssh root@1.2.3.4');
    expect(r.requests).toHaveLength(1);
  });
  it('waits for resource phase after create even without an expected version', () => {
    const r = run(
      approvedCreate([
        'servers',
        'create',
        ...placement,
        '--hostname',
        'host',
        '--no-ssh-key',
        '--yes',
        '--wait',
      ]),
      'readiness',
    );
    expect(r.status).toBe(0);
    expect(r.requests.at(-1).url).toContain('/v1/resources/r');
    expect(r.requests.at(-1).method).toBe('GET');
    const create = r.requests.find(
      (x) => x.method === 'POST' && new URL(x.url).pathname === '/v1/resources',
    );
    expect(JSON.parse(create.body)).toMatchObject({
      kind: 'compute.instance',
      spec: { hostname: 'host', providerKey: 'p' },
      terms: { version: 'v', digest: 'c'.repeat(64) },
      commercialAcceptance: {
        accepted: true,
        termsVersionId: 'tariff-v1',
        termsDigest: 'a'.repeat(64),
        billabilityPolicyId: 'policy-v1',
        billabilityPolicyDigest: 'b'.repeat(64),
      },
    });
  });
  it('adds an SSH key using its public file', () => {
    const file = join(dir, 'test.pub');
    writeFileSync(file, 'ssh-ed25519 example');
    const r = run(['ssh-keys', 'add', '--name', 'laptop', '--public-key-file', file, '--yes']);
    expect(r.status).toBe(0);
    expect(JSON.parse(r.requests[0].body)).toEqual({
      name: 'laptop',
      publicKey: 'ssh-ed25519 example',
    });
  });
  it('handles noop create wait', () => {
    expect(
      run(
        approvedCreate([
          'servers',
          'create',
          ...placement,
          '--hostname',
          'host',
          '--no-ssh-key',
          '--yes',
          '--wait',
        ]),
      ).status,
    ).toBe(0);
  });
});

describe('command coverage', () => {
  it.each([
    [['plans', '--location', 'loc'], 'GET', '/v1/public/catalog/plans'],
    [['images'], 'GET', '/v1/public/catalog/images'],
    [['servers', 'list'], 'GET', '/v1/resources'],
    [['servers', 'get', 'r'], 'GET', '/v1/resources/r'],
    [['ssh-keys', 'list'], 'GET', '/v1/ssh-keys'],
    [['wallet'], 'GET', '/v1/billing/wallet'],
    [['ssh-keys', 'delete', 'id', '--yes'], 'DELETE', '/v1/ssh-keys/id'],
    [['servers', 'start', 'r', '--yes'], 'POST', '/v1/resources/r/actions'],
    [['servers', 'stop', 'r', '--yes'], 'POST', '/v1/resources/r/actions'],
    [['servers', 'reboot', 'r', '--yes'], 'POST', '/v1/resources/r/actions'],
  ])('sends %s', (args, method, path) => {
    const r = run(args);
    expect(r.status).toBe(0);
    const req = r.requests.at(-1);
    expect(req.method).toBe(method);
    expect(new URL(req.url).pathname).toBe(path);
    expect(!!req.headers['x-signature']).toBe(!path.startsWith('/v1/public/catalog/'));
    if (method !== 'GET') expect(req.headers['idempotency-key']).toBeTruthy();
  });
  it('polls with the full operation tuple and reports timeout', () => {
    const r = run(['servers', 'start', 'r', '--yes', '--wait']);
    expect(r.status).toBe(0);
    const url = new URL(r.requests.at(-1).url);
    expect(url.searchParams.get('action')).toBe('start');
    expect(url.searchParams.get('expectedVersion')).toBe('2');
    expect(
      run(['servers', 'start', 'r', '--yes', '--wait', '--timeout', '0.01'], 'timeout').status,
    ).toBe(1);
  });
  it('maps quota, funding and rate limits separately', () => {
    expect(run(['wallet'], 'quota').status).toBe(5);
    expect(run(['wallet'], 'topup').status).toBe(5);
    expect(run(['wallet'], 'rate').status).toBe(1);
  });
  it('exposes only read tools over MCP and rejects write flags', () => {
    const input =
      [
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2025-03-26',
            capabilities: {},
            clientInfo: { name: 'test', version: '1' },
          },
        },
        { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
      ]
        .map((value) => JSON.stringify(value))
        .join('\n') + '\n';
    const r = spawnSync(process.execPath, [resolve('dist/monovps.mjs'), 'mcp'], {
      input,
      encoding: 'utf8',
    });
    expect(r.status).toBe(0);
    const result = JSON.parse(r.stdout.trim().split('\n')[1]);
    expect(result.result.tools.map((x: { name: string }) => x.name).sort()).toEqual(
      [
        'find_servers',
        'search_placements',
        'get_quote',
        'list_servers',
        'get_server',
        'list_ssh_keys',
        'get_wallet',
        'get_usage',
        'list_wallet_transactions',
        'get_operation',
      ].sort(),
    );
    expect(run(['mcp', '--bypass']).status).toBe(2);
  });
  it('redacts user data in MCP resource results', () => {
    const input =
      [
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2025-03-26',
            capabilities: {},
            clientInfo: { name: 'test', version: '1' },
          },
        },
        {
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'get_server', arguments: { id: 'r' } },
        },
      ]
        .map((value) => JSON.stringify(value))
        .join('\n') + '\n';
    const r = spawnSync(
      process.execPath,
      ['--import', preload, resolve('dist/monovps.mjs'), 'mcp'],
      {
        input,
        encoding: 'utf8',
        env: {
          ...process.env,
          CALLS: calls,
          MONOVPS_API_KEY_ID: 'key',
          MONOVPS_API_SECRET: 'secret',
        },
      },
    );
    expect(r.status).toBe(0);
    expect(r.stdout).not.toContain('private-cloud-init');
    expect(r.stdout).toContain('[REDACTED]');
  });
  it('does not emit the secret in debug output', () => {
    const r = run(['wallet', '--debug']);
    expect(r.stdout + r.stderr).not.toContain('secret');
  });
});

function mcpCall(
  name: string,
  args: object = {},
  flags: string[] = ['--allow-write'],
  scenario = '',
  capabilities: object = {},
) {
  writeFileSync(calls, '');
  const input =
    [
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities,
          clientInfo: { name: 'test', version: '1' },
        },
      },
      {
        jsonrpc: '2.0',
        id: 2,
        method: name === 'tools/list' ? name : 'tools/call',
        params: name === 'tools/list' ? {} : { name, arguments: args },
      },
    ]
      .map((x) => JSON.stringify(x))
      .join('\n') + '\n';
  const r = spawnSync(
    process.execPath,
    ['--import', preload, resolve('dist/monovps.mjs'), 'mcp', ...flags],
    {
      input,
      encoding: 'utf8',
      env: {
        ...process.env,
        CALLS: calls,
        TEST_CONFIG_HOME: dir,
        SCENARIO: scenario,
        MONOVPS_API_KEY_ID: 'key',
        MONOVPS_API_SECRET: 'secret',
      },
    },
  );
  const response = JSON.parse(r.stdout.trim().split('\n')[1]).result;
  return {
    result: response.content ? JSON.parse(response.content[0].text) : response,
    requests: readFileSync(calls, 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((x) => JSON.parse(x)),
    stderr: r.stderr,
  };
}
const mcpPlacement = {
  provider: 'p',
  plan: 'plan',
  location: 'loc',
  image: 'img',
  hostname: 'host',
  no_ssh_key: true,
};
const uuid = '12345678-1234-4234-8234-123456789abc';
describe('MCP writes and discovery', () => {
  it('lists gated writes and annotations', () => {
    const tools = mcpCall('tools/list').result.tools;
    expect(tools.map((x: any) => x.name)).toContain('create_server');
    expect(tools.find((x: any) => x.name === 'delete_server').annotations.destructiveHint).toBe(
      true,
    );
    expect(tools.find((x: any) => x.name === 'create_server').annotations).toMatchObject({
      destructiveHint: false,
      openWorldHint: true,
    });
  });
  it('refuses no-form writes even when an agent echoes approval arguments', () => {
    const first = mcpCall('create_server', mcpPlacement);
    expect(first.result.error.code).toBe('elicitation_unavailable');
    const echoed = mcpCall('create_server', {
      ...mcpPlacement,
      approved_hourly_price_micros: 1000,
      approved_quote_fingerprint: 'anything',
    });
    expect(echoed.result.error.code).toBe('elicitation_unavailable');
    expect(
      echoed.requests.filter(
        (x: any) => x.method === 'POST' && new URL(x.url).pathname === '/v1/resources',
      ),
    ).toHaveLength(0);
  });
  it('requires new approval after changed terms and bypasses price', () => {
    const rejected = mcpCall('create_server', mcpPlacement, ['--allow-write', '--bypass'], 'terms');
    expect(rejected.result.status).toBe('approval_required');
    expect(
      rejected.requests.filter(
        (x) => x.method === 'POST' && new URL(x.url).pathname === '/v1/resources',
      ),
    ).toHaveLength(1);
    const r = mcpCall('create_server', mcpPlacement, ['--allow-write', '--bypass']);
    expect(r.result.status).toBe('accepted');
    expect(r.stderr).toContain('Charges can continue after your wallet reaches zero.');
  });
  it('checks hostname and settlement before delete and bypasses both', () => {
    expect(mcpCall('delete_server', { id: 'r' }).result.error.code).toBe('elicitation_unavailable');
    const echoed = mcpCall(
      'delete_server',
      { id: 'r', confirm_hostname: 'host', approved_settlement_micros: 123 },
      ['--allow-write'],
      'settlement',
    );
    expect(echoed.result.error.code).toBe('elicitation_unavailable');
    expect(echoed.requests.filter((x) => x.method === 'DELETE')).toHaveLength(0);
    expect(
      mcpCall('delete_server', { id: 'r' }, ['--allow-write', '--bypass'], 'settlement').result
        .status,
    ).toBe('accepted');
    expect(run(['servers', 'delete', 'r', '--bypass'], 'settlement').status).toBe(2);
  });
  it('reuses idempotency on retry', () => {
    const r = mcpCall(
      'delete_ssh_key',
      { id: 'k', idempotency_key: uuid },
      ['--allow-write', '--bypass'],
      'retry',
    );
    expect(r.requests).toHaveLength(2);
    expect(r.requests.every((x: any) => x.headers['idempotency-key'] === uuid)).toBe(true);
  });
  it('filters placements and redacts secrets', () => {
    expect(
      mcpCall('find_servers', {
        location: 'berlin',
        min_ram_gb: 4,
        min_vcpu: 2,
        image: 'linux',
        max_hourly_usd: 0.001,
      }).result,
    ).toHaveLength(1);
    expect(mcpCall('find_servers', { min_ram_gb: 8 }).result).toHaveLength(0);
    expect(JSON.stringify(mcpCall('get_server', { id: 'r' }).result)).not.toContain(
      'private-cloud-init',
    );
  });
});

it('login hides the secret and stores credentials with restrictive permissions', () => {
  const script = `import os, pty, select, subprocess, sys, time
master, slave = pty.openpty()
p = subprocess.Popen(sys.argv[1:], stdin=slave, stdout=slave, stderr=slave, close_fds=True)
os.close(slave)
out = b''
deadline = time.time() + 10
sent_key = sent_secret = False
while time.time() < deadline:
    if select.select([master], [], [], 0.1)[0]:
        try: out += os.read(master, 4096)
        except OSError: break
    if b'Key ID:' in out and not sent_key:
        os.write(master, b'key-id\\n'); sent_key = True
    if b'Secret:' in out and not sent_secret:
        os.write(master, b'test-private-secret\\n'); sent_secret = True
    if p.poll() is not None: break
p.wait(timeout=2)
sys.stdout.buffer.write(out)
sys.exit(p.returncode)
`;
  const r = spawnSync(
    'python3',
    ['-c', script, process.execPath, '--import', preload, resolve('dist/monovps.mjs'), 'login'],
    {
      encoding: 'utf8',
      env: {
        ...process.env,
        TEST_CONFIG_HOME: dir,
        CALLS: calls,
        MONOVPS_API_KEY_ID: '',
        MONOVPS_API_SECRET: '',
      },
    },
  );
  expect(r.status).toBe(0);
  expect(r.stdout).not.toContain('test-private-secret');
  const config = join(dir, '.config', 'monovps');
  expect(statSync(config).mode & 0o777).toBe(0o700);
  expect(statSync(join(config, 'credentials.json')).mode & 0o777).toBe(0o600);
});

it('requires and accepts terminal assent for paid creation', () => {
  const script = `import os, pty, select, subprocess, sys, time
master, slave = pty.openpty()
p = subprocess.Popen(sys.argv[1:], stdin=slave, stdout=slave, stderr=slave, close_fds=True)
os.close(slave)
out = b''
deadline = time.time() + 10
sent = False
while time.time() < deadline:
    if select.select([master], [], [], 0.1)[0]:
        try: out += os.read(master, 4096)
        except OSError: break
    if b'[y/N]' in out and not sent:
        os.write(master, b'y\\n'); sent = True
    if p.poll() is not None: break
p.wait(timeout=2)
sys.stdout.buffer.write(out)
sys.exit(p.returncode)
`;
  writeFileSync(calls, '');
  const r = spawnSync(
    'python3',
    [
      '-c',
      script,
      process.execPath,
      '--import',
      preload,
      resolve('dist/monovps.mjs'),
      'servers',
      'create',
      ...placement,
      '--hostname',
      'host',
      '--no-ssh-key',
    ],
    {
      encoding: 'utf8',
      env: {
        ...process.env,
        CALLS: calls,
        MONOVPS_API_KEY_ID: 'key',
        MONOVPS_API_SECRET: 'secret',
      },
    },
  );
  expect(r.status).toBe(0);
  expect(r.stdout).toContain('[y/N]');
  expect(readFileSync(calls, 'utf8')).toContain('/v1/resources');
});

it('replays the persisted create before quoting with the original body and key', () => {
  const args = [
    'servers',
    'create',
    ...placement,
    '--hostname',
    'host',
    '--no-ssh-key',
    '--yes',
    '--idempotency-key',
    uuid,
  ];
  const first = run(approvedCreate(args), 'lost');
  expect(first.status).toBe(1);
  expect(first.stderr).toContain(uuid);
  const original = first.requests.filter(
    (x) => x.method === 'POST' && new URL(x.url).pathname === '/v1/resources',
  );
  expect(original).toHaveLength(3);
  expect(new Set(original.map((x) => x.body)).size).toBe(1);
  const file = join(dir, '.config', 'monovps', 'pending', `${uuid}.json`);
  expect(statSync(file).mode & 0o777).toBe(0o600);
  const replay = run([...args, '--replay']);
  expect(replay.status).toBe(0);
  expect(replay.requests).toHaveLength(1);
  expect(replay.requests[0].body).toBe(original[0].body);
  expect(replay.requests[0].headers['idempotency-key']).toBe(uuid);
});

it('enforces a deadline on a slow status request', () => {
  const result = run(
    ['servers', 'start', 'r', '--yes', '--wait', '--timeout', '0.05', '-o', 'json'],
    'slow',
  );
  expect(result.status).toBe(1);
  expect(JSON.parse(result.stdout).error.code).toBe('wait_timeout');
  expect(JSON.parse(result.stdout).error.meta.receipt.taskId).toBe('t');
});

it('uses MCP elicitation for explicit approval and decline', async () => {
  for (const decision of ['accept', 'decline', 'cancel']) {
    writeFileSync(calls, '');
    const child = spawn(
      process.execPath,
      ['--import', preload, resolve('dist/monovps.mjs'), 'mcp', '--allow-write'],
      {
        env: {
          ...process.env,
          TEST_CONFIG_HOME: dir,
          CALLS: calls,
          MONOVPS_API_KEY_ID: 'key',
          MONOVPS_API_SECRET: 'secret',
        },
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    );
    const lines: any[] = [];
    let buffer = '';
    const done = new Promise<any>((resolveDone, reject) => {
      const timer = setTimeout(() => {
        child.kill();
        reject(new Error('MCP elicitation timeout'));
      }, 10000);
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => {
        buffer += chunk;
        while (buffer.includes('\n')) {
          const i = buffer.indexOf('\n');
          const line = JSON.parse(buffer.slice(0, i));
          buffer = buffer.slice(i + 1);
          lines.push(line);
          if (line.method === 'elicitation/create') {
            expect(line.params.message).toContain('host');
            expect(line.params.message).toContain('no automatic deletion');
            expect(line.params.message).toContain('Laptop');
            expect(line.params.message).toContain('SHA256:one');
            child.stdin.write(
              JSON.stringify({ jsonrpc: '2.0', id: line.id, result: { action: decision } }) + '\n',
            );
          }
          if (line.id === 2) {
            clearTimeout(timer);
            child.stdin.end();
            resolveDone(line.result);
          }
        }
      });
    });
    child.stdin.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-06-18',
          capabilities: { elicitation: {} },
          clientInfo: { name: 'test', version: '1' },
        },
      }) + '\n',
    );
    child.stdin.write(
      JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n',
    );
    child.stdin.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'create_server',
          arguments: {
            ...mcpPlacement,
            ssh_key_ids: ['key-one'],
            no_ssh_key: false,
          },
        },
      }) + '\n',
    );
    const result = await done;
    expect(JSON.parse(result.content[0].text).status).toBe(
      decision === 'accept' ? 'accepted' : decision === 'decline' ? 'declined' : 'cancelled',
    );
    expect(lines.some((x) => x.method === 'elicitation/create')).toBe(true);
    const requests = readFileSync(calls, 'utf8')
      .trim()
      .split('\n')
      .map((x) => JSON.parse(x));
    expect(
      requests.filter((x) => x.method === 'POST' && new URL(x.url).pathname === '/v1/resources'),
    ).toHaveLength(decision === 'accept' ? 1 : 0);
  }
});

it('requires renewed approval when the monthly price changes at the same hourly price', () => {
  const fingerprint = mcpCall('create_server', mcpPlacement, [
    '--allow-write',
    '--allow-agent-confirm',
  ]).result.quote_fingerprint;
  const changed = mcpCall(
    'create_server',
    {
      ...mcpPlacement,
      approved_hourly_price_micros: 1000,
      approved_quote_fingerprint: fingerprint,
    },
    ['--allow-write', '--allow-agent-confirm'],
    'monthly-price-change',
  );
  expect(changed.result.status).toBe('approval_required');
  expect(changed.result.quote.monthlyCapMicros).toBe(800000);
  expect(
    changed.requests.filter(
      (x) => x.method === 'POST' && new URL(x.url).pathname === '/v1/resources',
    ),
  ).toHaveLength(0);
});

it('discovers placements on later pages and removes the active secret', () => {
  const found = mcpCall('find_servers', {}, ['--allow-write'], 'later');
  expect(found.result).toHaveLength(1);
  expect(found.requests.some((x) => new URL(x.url).searchParams.get('cursor') === '1')).toBe(true);
  expect(JSON.stringify(mcpCall('get_server', { id: 'r' }).result)).not.toContain('secret');
});

it('reports acceptance on a bodyless action replay', () => {
  const result = run(['servers', 'start', 'r', '--yes', '-o', 'json'], 'empty202');
  expect(result.status).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject({ status: 'accepted', resourceId: 'r' });
});

it('replays a confirmed delete without a hostname lookup and accepts a bodyless receipt', () => {
  const args = [
    'servers',
    'delete',
    'r',
    '--yes',
    '--confirm-traffic-settlement',
    '123',
    '--idempotency-key',
    uuid,
  ];
  const first = run(args, 'lost-delete');
  expect(first.status).toBe(1);
  const sent = first.requests.filter((x) => x.method === 'DELETE');
  expect(sent).toHaveLength(3);
  const replay = run([...args, '--replay'], 'empty-delete');
  expect(replay.status).toBe(0);
  expect(replay.requests).toHaveLength(1);
  expect(replay.requests[0].url).toBe(sent[0].url);
  expect(replay.requests[0].headers['idempotency-key']).toBe(uuid);
});

it('returns the changed settlement amount after a confirmed dispatch is rejected', () => {
  const result = run(
    ['servers', 'delete', 'r', '--yes', '--confirm-traffic-settlement', '123', '-o', 'json'],
    'settlement-change',
  );
  expect(JSON.parse(result.stdout).error.meta.settlementMicros).toBe(124);
});

it('elicits deletion and settlement separately before dispatching', async () => {
  for (const [first, second] of [
    ['accept', 'accept'],
    ['decline', 'accept'],
    ['cancel', 'accept'],
    ['accept', 'decline'],
    ['accept', 'cancel'],
  ]) {
    writeFileSync(calls, '');
    const child = spawn(
      process.execPath,
      ['--import', preload, resolve('dist/monovps.mjs'), 'mcp', '--allow-write'],
      {
        env: {
          ...process.env,
          TEST_CONFIG_HOME: dir,
          CALLS: calls,
          SCENARIO: 'settlement',
          MONOVPS_API_KEY_ID: 'key',
          MONOVPS_API_SECRET: 'secret',
        },
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    );
    const prompts: string[] = [];
    let buffer = '';
    const done = new Promise<any>((resolveDone, reject) => {
      const timer = setTimeout(() => {
        child.kill();
        reject(new Error('MCP elicitation timeout'));
      }, 10000);
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => {
        buffer += chunk;
        while (buffer.includes('\n')) {
          const i = buffer.indexOf('\n');
          const line = JSON.parse(buffer.slice(0, i));
          buffer = buffer.slice(i + 1);
          if (line.method === 'elicitation/create') {
            prompts.push(line.params.message);
            child.stdin.write(
              JSON.stringify({
                jsonrpc: '2.0',
                id: line.id,
                result: { action: prompts.length === 1 ? first : second },
              }) + '\n',
            );
          }
          if (line.id === 2) {
            clearTimeout(timer);
            child.stdin.end();
            resolveDone(line.result);
          }
        }
      });
    });
    child.stdin.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-06-18',
          capabilities: { elicitation: {} },
          clientInfo: { name: 'test', version: '1' },
        },
      }) + '\n',
    );
    child.stdin.write(
      JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n',
    );
    child.stdin.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'delete_server', arguments: { id: 'r' } },
      }) + '\n',
    );
    const result = JSON.parse((await done).content[0].text);
    const refusal = first !== 'accept' ? first : second !== 'accept' ? second : undefined;
    expect(result.status).toBe(
      refusal ? (refusal === 'decline' ? 'declined' : 'cancelled') : 'accepted',
    );
    if (refusal) expect(result.message).toContain('Do not retry unless the user asks.');
    expect(prompts).toHaveLength(first === 'accept' ? 2 : 1);
    expect(prompts[0]).toContain('host');
    if (first === 'accept') {
      for (const text of [
        '123',
        'overage now: 200',
        'keep cost: 150',
        'chosen: 150',
        'rule: keep_cost',
        'earned allowance: 500',
      ])
        expect(prompts[1]).toContain(text);
    }
    const requests = readFileSync(calls, 'utf8')
      .trim()
      .split('\n')
      .map((x) => JSON.parse(x))
      .filter((x) => x.method === 'DELETE');
    expect(requests).toHaveLength(first !== 'accept' ? 0 : second !== 'accept' ? 1 : 2);
    if (!refusal) {
      expect(requests[0].headers['idempotency-key']).not.toBe(
        requests[1].headers['idempotency-key'],
      );
      expect(result.idempotency_key).toBe(requests[1].headers['idempotency-key']);
    }
  }
});

it('rejects empty environment credentials even if saved credentials exist', () => {
  const result = spawnSync(
    process.execPath,
    ['--import', preload, resolve('dist/monovps.mjs'), 'wallet'],
    {
      encoding: 'utf8',
      env: {
        ...process.env,
        TEST_CONFIG_HOME: dir,
        CALLS: calls,
        MONOVPS_API_KEY_ID: '',
        MONOVPS_API_SECRET: '',
      },
    },
  );
  expect(result.status).toBe(3);
  expect(result.stderr).toContain('Both credential environment variables');
});

it('keeps JSON MCP startup errors off stdout', () => {
  const result = spawnSync(
    process.execPath,
    [resolve('dist/monovps.mjs'), 'mcp', '--bypass', '-o', 'json'],
    { encoding: 'utf8' },
  );
  expect(result.status).toBe(2);
  expect(result.stdout).toBe('');
  expect(result.stderr).toContain('--bypass requires --allow-write');
});

it('validates MCP list limits and operation actions locally', () => {
  const invalidLimit = mcpCall('list_servers', { limit: 0 });
  expect(invalidLimit.result.error.code).toBe('usage');
  expect(invalidLimit.requests).toHaveLength(0);
  const invalidAction = mcpCall('get_operation', {
    resourceId: 'r',
    taskId: 't',
    action: 'create',
  });
  expect(invalidAction.result.error.code).toBe('usage');
  expect(invalidAction.requests).toHaveLength(0);
});

it('omits user-controlled path segments from debug logs', () => {
  const result = run(['servers', 'get', 'secret', '--debug']);
  expect(result.stderr).not.toContain('secret');
});

it('rejects permissive and origin-mismatched stored credentials', () => {
  const home = mkdtempSync(join(dir, 'credentials-'));
  const directory = join(home, '.config', 'monovps');
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const file = join(directory, 'credentials.json');
  writeFileSync(
    file,
    JSON.stringify({ keyId: 'key', secret: 'secret', origin: 'https://api.monovps.com' }),
    { mode: 0o600 },
  );
  chmodSync(file, 0o644);
  const env: NodeJS.ProcessEnv = { ...process.env, TEST_CONFIG_HOME: home, CALLS: calls };
  delete env.MONOVPS_API_KEY_ID;
  delete env.MONOVPS_API_SECRET;
  const invoke = () =>
    spawnSync(process.execPath, ['--import', preload, resolve('dist/monovps.mjs'), 'wallet'], {
      encoding: 'utf8',
      env,
    });
  const unsafe = invoke();
  expect(unsafe.status).toBe(3);
  expect(unsafe.stderr).toContain('Unsafe credentials');
  chmodSync(file, 0o600);
  env.MONOVPS_API_URL = 'https://other.example';
  const wrongOrigin = invoke();
  expect(wrongOrigin.status).toBe(3);
  expect(wrongOrigin.stderr).toContain('different API origin');
});

it('requests the deleted-resource termination projection', () => {
  const cli = run(['servers', 'get', 'r', '--include-deleted']);
  expect(new URL(cli.requests[0].url).searchParams.get('includeDeleted')).toBe('true');
  const mcp = mcpCall('get_server', { id: 'r', include_deleted: true });
  expect(new URL(mcp.requests[0].url).searchParams.get('includeDeleted')).toBe('true');
});

it.each(['create-funds', 'create-quota'])(
  'clears a pending create on a definitive %s rejection',
  (scenario) => {
    const r = run(
      approvedCreate([
        'servers',
        'create',
        ...placement,
        '--hostname',
        'host',
        '--no-ssh-key',
        '--yes',
        '--idempotency-key',
        uuid,
      ]),
      scenario,
    );
    expect(r.status).toBe(5);
    expect(
      r.requests.filter((x) => x.method === 'POST' && new URL(x.url).pathname === '/v1/resources'),
    ).toHaveLength(1);
    expect(() => statSync(join(dir, '.config', 'monovps', 'pending', `${uuid}.json`))).toThrow();
  },
);

it('dry-run ignores an existing pending create', () => {
  const pending = join(dir, '.config', 'monovps', 'pending');
  mkdirSync(pending, { recursive: true, mode: 0o700 });
  const file = join(pending, `${uuid}.json`);
  writeFileSync(
    file,
    JSON.stringify({
      method: 'POST',
      path: '/v1/resources',
      body: {},
      key: uuid,
      origin: 'https://api.monovps.com',
      keyId: 'key',
    }),
    { mode: 0o600 },
  );
  const r = run([
    'servers',
    'create',
    ...placement,
    '--hostname',
    'host',
    '--no-ssh-key',
    '--dry-run',
    '--idempotency-key',
    uuid,
  ]);
  expect(r.status).toBe(0);
  expect(r.requests.filter((x) => x.method === 'POST').map((x) => new URL(x.url).pathname)).toEqual(
    ['/v1/resources/commercial-quote'],
  );
  expect(statSync(file).isFile()).toBe(true);
  rmSync(file);
});

it('refuses redirects and sends manual redirect mode', () => {
  const r = run(['wallet', '-o', 'json'], 'redirect');
  expect(r.status).not.toBe(0);
  expect(JSON.parse(r.stdout).error.code).toBe('redirect_refused');
  expect(r.requests).toHaveLength(1);
  expect(r.requests[0].redirect).toBe('manual');
});

it('discovery filters indicative prices without quotes', () => {
  const r = mcpCall('find_servers', { max_hourly_usd: 0.001 });
  expect(r.result[0].priceProvenance).toBe('indicative');
  expect(r.result[0].priceNote).toContain('get_quote');
  expect(r.requests.every((x) => x.method === 'GET')).toBe(true);
});

it('uses page pagination for billing history and usage', () => {
  for (const args of [['wallet', 'transactions'], ['usage']]) {
    const r = run([...args, '--page', '2']);
    expect(new URL(r.requests[0].url).searchParams.get('page')).toBe('2');
  }
  for (const tool of ['get_usage', 'list_wallet_transactions']) {
    const r = mcpCall(tool, { page: 2 });
    expect(new URL(r.requests[0].url).searchParams.get('page')).toBe('2');
  }
});

it('replays a committed create whose reply was lost without creating twice', () => {
  const marker = join(dir, 'committed');
  rmSync(marker, { force: true });
  const args = [
    'servers',
    'create',
    ...placement,
    '--hostname',
    'host',
    '--no-ssh-key',
    '--yes',
    '--idempotency-key',
    uuid,
  ];
  const first = run(approvedCreate(args), 'committed-lost');
  expect(first.status).toBe(1);
  expect(JSON.parse(readFileSync(marker, 'utf8')).key).toBe(uuid);
  const throttled = run([...args, '--replay'], 'throttled-create');
  expect(throttled.status).toBe(1);
  expect(throttled.stderr).toContain(uuid);
  expect(statSync(join(dir, '.config', 'monovps', 'pending', `${uuid}.json`)).isFile()).toBe(true);
  const replay = run([...args, '--replay'], 'committed-replay');
  expect(replay.status).toBe(0);
  expect(replay.requests).toHaveLength(1);
  expect(replay.requests[0].headers['idempotency-key']).toBe(uuid);
  expect(JSON.parse(readFileSync(marker, 'utf8')).key).toBe(uuid);
  rmSync(marker);
});

it.each(['cancel', 'account-switch'])(
  'refuses a write after MCP %s during approval',
  async (scenario) => {
    writeFileSync(calls, '');
    const config = join(dir, '.config', 'monovps');
    mkdirSync(config, { recursive: true, mode: 0o700 });
    const file = join(config, 'credentials.json');
    writeFileSync(
      file,
      JSON.stringify({ keyId: 'key', secret: 'secret', origin: 'https://api.monovps.com' }),
      { mode: 0o600 },
    );
    chmodSync(file, 0o600);
    const env: NodeJS.ProcessEnv = { ...process.env, TEST_CONFIG_HOME: dir, CALLS: calls };
    delete env.MONOVPS_API_KEY_ID;
    delete env.MONOVPS_API_SECRET;
    const child = spawn(
      process.execPath,
      ['--import', preload, resolve('dist/monovps.mjs'), 'mcp', '--allow-write'],
      { env, stdio: ['pipe', 'pipe', 'pipe'] },
    );
    let buffer = '';
    await new Promise<void>((resolveDone, reject) => {
      const timer = setTimeout(() => {
        child.kill();
        reject(new Error('MCP timeout'));
      }, 10000);
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => {
        buffer += chunk;
        while (buffer.includes('\n')) {
          const i = buffer.indexOf('\n');
          const line = JSON.parse(buffer.slice(0, i));
          buffer = buffer.slice(i + 1);
          if (line.method === 'elicitation/create') {
            if (scenario === 'cancel')
              child.stdin.write(
                JSON.stringify({
                  jsonrpc: '2.0',
                  method: 'notifications/cancelled',
                  params: { requestId: 2, reason: 'cancelled' },
                }) + '\n',
              );
            else
              writeFileSync(
                file,
                JSON.stringify({
                  keyId: 'other',
                  secret: 'other',
                  origin: 'https://api.monovps.com',
                }),
                { mode: 0o600 },
              );
            child.stdin.write(
              JSON.stringify({ jsonrpc: '2.0', id: line.id, result: { action: 'accept' } }) + '\n',
            );
            if (scenario === 'cancel')
              setTimeout(() => {
                clearTimeout(timer);
                child.stdin.end();
                resolveDone();
              }, 400);
          }
          if (line.id === 2 && scenario === 'account-switch') {
            expect(line.result.isError).toBe(true);
            clearTimeout(timer);
            child.stdin.end();
            resolveDone();
          }
        }
      });
      child.stdin.write(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2025-06-18',
            capabilities: { elicitation: {} },
            clientInfo: { name: 'test', version: '1' },
          },
        }) + '\n',
      );
      child.stdin.write(
        JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n',
      );
      child.stdin.write(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'create_server', arguments: mcpPlacement },
        }) + '\n',
      );
    });
    const requests = readFileSync(calls, 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    expect(
      requests.filter((x) => x.method === 'POST' && new URL(x.url).pathname === '/v1/resources'),
    ).toHaveLength(0);
    rmSync(file, { force: true });
  },
);

it('does not silently use a fresh key on an ambiguous bodyless replay', () => {
  const args = [
    'servers',
    'delete',
    'r',
    '--yes',
    '--confirm-traffic-settlement',
    '123',
    '--idempotency-key',
    uuid,
    '-o',
    'json',
  ];
  expect(run(args, 'lost-delete').status).toBe(1);
  const replay = run([...args, '--replay'], 'bodyless-settlement');
  expect(replay.status).not.toBe(0);
  expect(replay.requests.filter((x) => x.method === 'DELETE')).toHaveLength(1);
  rmSync(join(dir, '.config', 'monovps', 'pending', `${uuid}.json`), { force: true });
});

it('reconciles an expired delete receipt using the tombstone', () => {
  const args = ['servers', 'delete', 'r', '--yes', '--idempotency-key', uuid, '-o', 'json'];
  expect(run(args, 'lost-delete').status).toBe(1);
  const replay = run([...args, '--replay'], 'tombstone');
  expect(replay.status).toBe(0);
  expect(JSON.parse(replay.stdout).data.phase).toBe('terminated');
  expect(new URL(replay.requests[1].url).searchParams.get('includeDeleted')).toBe('true');
});

it('requires explicit opt-in for a URL-only client to use agent confirmation', () => {
  const denied = mcpCall('create_server', mcpPlacement, ['--allow-write'], '', {
    elicitation: { url: {} },
  });
  expect(denied.result.error.code).toBe('elicitation_unavailable');
  const flags = ['--allow-write', '--allow-agent-confirm'];
  const preview = mcpCall('create_server', mcpPlacement, flags, '', { elicitation: { url: {} } });
  expect(preview.result.status).toBe('approval_required');
  const accepted = mcpCall(
    'create_server',
    {
      ...mcpPlacement,
      approved_hourly_price_micros: 1000,
      approved_quote_fingerprint: preview.result.quote_fingerprint,
    },
    flags,
    '',
    { elicitation: { url: {} } },
  );
  expect(accepted.result.status).toBe('accepted');
});

it('caps fast retry delays and requires a primary IPv4 for SSH readiness', () => {
  const start = Date.now();
  const failed = run(
    ['servers', 'start', 'r', '--yes', '--wait', '--timeout', '0.05'],
    'fast-failure',
  );
  expect(failed.stderr).toContain('wait_timeout');
  expect(Date.now() - start).toBeLessThan(1500);
  const noAddress = run(['servers', 'wait', 'r', '--timeout', '0.05'], 'no-primary-v4');
  expect(noAddress.status).toBe(1);
  expect(noAddress.stderr).toContain('wait_timeout');
  expect(noAddress.stdout).not.toContain('ssh ');
});

it('polls a resource after a bodyless reboot receipt without asserting completion', () => {
  const result = run(
    ['servers', 'reboot', 'r', '--yes', '--wait', '--timeout', '0.05'],
    'empty202',
  );
  expect(result.status).toBe(1);
  expect(result.stderr).toContain('wait_timeout');
  expect(
    result.requests.some(
      (x) => x.method === 'GET' && new URL(x.url).pathname === '/v1/resources/r',
    ),
  ).toBe(true);
});

it('reports the confirmed bypass DELETE key after an ambiguous reply', () => {
  const r = mcpCall(
    'delete_server',
    { id: 'r', idempotency_key: uuid },
    ['--allow-write', '--bypass'],
    'bypass-lost',
  );
  const deletes = r.requests.filter((x) => x.method === 'DELETE');
  expect(deletes).toHaveLength(4);
  const confirmedKey = deletes[1].headers['idempotency-key'];
  expect(confirmedKey).not.toBe(uuid);
  expect(deletes.slice(1).every((x) => x.headers['idempotency-key'] === confirmedKey)).toBe(true);
  expect(r.result.idempotency_key).toBe(confirmedKey);
  rmSync(join(dir, '.config', 'monovps', 'pending', `${confirmedKey}.json`));
});

it('rejects the active secret in free text before requests', () => {
  const cli = run(['servers', 'create', ...placement, '--name', ' SeCrEt ', '--yes']);
  expect(cli.status).not.toBe(0);
  expect(cli.requests).toHaveLength(0);
  const mcp = mcpCall('create_server', { ...mcpPlacement, hostname: ' SeCrEt ' }, [
    '--allow-write',
    '--bypass',
  ]);
  expect(mcp.requests).toHaveLength(0);
  expect(mcp.result.error.code).toBe('usage');
  const embedded = run(['servers', 'create', ...placement, '--name', 'server-SECRET', '--yes']);
  expect(embedded.status).not.toBe(0);
  expect(embedded.requests).toHaveLength(0);
  const embeddedMcp = mcpCall('create_server', { ...mcpPlacement, hostname: 'server-secret' }, [
    '--allow-write',
    '--bypass',
  ]);
  expect(embeddedMcp.requests).toHaveLength(0);
});

it('includes SSH keys in approval and fingerprints changes', () => {
  const flags = ['--allow-write', '--allow-agent-confirm'];
  const args = { ...mcpPlacement, ssh_key_ids: ['key-one'], no_ssh_key: false };
  const first = mcpCall('create_server', args, flags);
  expect(first.result.message).toContain('Laptop');
  expect(first.result.message).toContain('SHA256:one');
  const next = mcpCall(
    'create_server',
    {
      ...args,
      ssh_key_ids: ['key-two'],
      approved_hourly_price_micros: 1000,
      approved_quote_fingerprint: first.result.quote_fingerprint,
    },
    flags,
  );
  expect(next.result.status).toBe('approval_required');
  expect(
    next.requests.filter(
      (x: any) => x.method === 'POST' && new URL(x.url).pathname === '/v1/resources',
    ),
  ).toHaveLength(0);
  const cli = run([
    'servers',
    'create',
    ...placement,
    '--hostname',
    'host',
    '--ssh-key',
    'key-one',
    '--yes',
  ]);
  expect(cli.stderr).toContain('Laptop');
  expect(cli.stderr).toContain('SHA256:one');
});

it('cancels at fetch boundary when signing is in progress', async () => {
  const marker = join(dir, 'signing');
  rmSync(marker, { force: true });
  writeFileSync(calls, '');
  const child = spawn(
    process.execPath,
    ['--import', preload, resolve('dist/monovps.mjs'), 'mcp', '--allow-write'],
    {
      env: {
        ...process.env,
        TEST_CONFIG_HOME: dir,
        CALLS: calls,
        SCENARIO: 'cancel-signing',
        MONOVPS_API_KEY_ID: 'key',
        MONOVPS_API_SECRET: 'secret',
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    },
  );
  let buffer = '';
  child.stdout.on('data', (chunk) => {
    buffer += chunk;
    while (buffer.includes('\n')) {
      const i = buffer.indexOf('\n');
      const line = JSON.parse(buffer.slice(0, i));
      buffer = buffer.slice(i + 1);
      if (line.method === 'elicitation/create')
        child.stdin.write(
          JSON.stringify({ jsonrpc: '2.0', id: line.id, result: { action: 'accept' } }) + '\n',
        );
    }
  });
  const send = (message: unknown) => child.stdin.write(JSON.stringify(message) + '\n');
  send({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: '2025-06-18',
      capabilities: { elicitation: {} },
      clientInfo: { name: 'test', version: '1' },
    },
  });
  send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  send({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'create_server', arguments: mcpPlacement },
  });
  try {
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      try {
        statSync(marker);
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 10));
      }
    }
    expect(statSync(marker).isFile()).toBe(true);
    send({
      jsonrpc: '2.0',
      method: 'notifications/cancelled',
      params: { requestId: 2, reason: 'cancel' },
    });
    await new Promise((r) => setTimeout(r, 1000));
    const requests = readFileSync(calls, 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    expect(
      requests.filter((r) => r.method === 'POST' && new URL(r.url).pathname === '/v1/resources'),
    ).toHaveLength(0);
  } finally {
    child.kill();
    rmSync(marker, { force: true });
  }
});

it('preserves a pending delete when replay is rate limited', () => {
  const args = ['servers', 'delete', 'r', '--yes', '--idempotency-key', uuid];
  expect(run(args, 'lost-delete').status).toBe(1);
  const file = join(dir, '.config', 'monovps', 'pending', `${uuid}.json`);
  const original = readFileSync(file, 'utf8');
  const throttled = run([...args, '--replay'], 'throttled-create');
  expect(throttled.status).toBe(1);
  expect(throttled.stderr).toContain(uuid);
  expect(readFileSync(file, 'utf8')).toBe(original);
  expect(run([...args, '--replay'], 'empty-delete').status).toBe(0);
});

it('rejects flags and extra arguments before any request', () => {
  for (const args of [
    ['servers', 'delete', 'r', '--location', 'loc'],
    ['servers', 'list', 'extra'],
    ['servers', 'create', ...placement, '--name', 'host'],
  ]) {
    const r = run(args);
    expect(r.status).toBe(2);
    expect(r.requests).toHaveLength(0);
  }
});
it('renders curated server columns and retries a throttled read', () => {
  const table = run(['servers', 'list'], 'list-row');
  for (const value of [
    'host',
    'running',
    'loc',
    'plan',
    '1.2.3.4',
    '1970-01-01 00:00',
    'NAME',
    'IPV4',
  ])
    expect(table.stdout).toContain(value);
  const read = run(['wallet'], 'rate-read');
  expect(read.status).toBe(0);
  expect(read.requests).toHaveLength(2);
});
it('launches ssh with argv and propagates the child status', () => {
  const path = join(dir, 'ssh');
  const recorded = join(dir, 'ssh-args');
  writeFileSync(path, `#!/bin/sh\nprintf '%s\\n' "$@" > '${recorded}'\nexit 7\n`, { mode: 0o700 });
  const old = process.env.PATH;
  try {
    process.env.PATH = `${dir}:${old}`;
    const result = run(['servers', 'ssh', 'r', '--user', 'ubuntu', '-i', '/tmp/a key']);
    expect(result.status).toBe(7);
    expect(readFileSync(recorded, 'utf8').trim().split('\n')).toEqual([
      '-i',
      '/tmp/a key',
      'ubuntu@1.2.3.4',
    ]);
  } finally {
    process.env.PATH = old;
    rmSync(path, { force: true });
  }
});
it('requires quote-bound unattended assent and hides pending diagnostics on success', () => {
  const args = [
    'servers',
    'create',
    ...placement,
    '--hostname',
    'host',
    '--ssh-key',
    'key-one',
    '--yes',
  ];
  expect(run(args).status).toBe(2);
  const result = run(approvedCreate(args));
  expect(result.status).toBe(0);
  expect(result.stderr).toContain('Laptop (SHA256:one)');
  expect(result.stderr).toContain('monthly compute pricing');
  expect(result.stderr).toContain('1 MB included per month');
  expect(result.stderr).toContain('USD 12.000000/GB');
  expect(result.stderr).toContain('https://example.com/aup');
  expect(result.stderr).toContain('reseller terms: v');
  expect(result.stderr).not.toContain('Pending POST');
  expect(result.stderr).not.toContain('commercialAcceptance');
});
it('waits for provider confirmation on deletion', () => {
  const result = run(['servers', 'delete', 'r', '--yes', '--wait', '-o', 'json'], 'gone');
  expect(result.status).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject({
    status: 'provider_confirmed_gone',
    resource: { providerConfirmedAt: 2 },
  });
});

it('rejects changed input when replaying a saved intent', () => {
  const args = [
    'servers',
    'create',
    ...placement,
    '--hostname',
    'host',
    '--no-ssh-key',
    '--yes',
    '--idempotency-key',
    uuid,
  ];
  expect(run(approvedCreate(args), 'lost').status).toBe(1);
  const changed = args.map((x) => (x === 'host' ? 'other-host' : x));
  const result = run([...changed, '--replay']);
  expect(result.status).toBe(2);
  expect(result.requests.filter((x) => x.method === 'POST')).toHaveLength(0);
  rmSync(join(dir, '.config', 'monovps', 'pending', `${uuid}.json`), { force: true });
});
it('prints SSH and version JSON as one value', () => {
  const printed = run(['servers', 'ssh', 'r', '--print', '-o', 'json']);
  expect(JSON.parse(printed.stdout).command).toBe('ssh root@1.2.3.4');
  expect(JSON.parse(run(['version', '-o', 'json']).stdout).version).toBe(version);
  expect(run(['servers', 'ssh', 'r', '-o', 'json']).status).toBe(2);
});

it('runs discovery, quote, approval, readiness, SSH and provider-confirmed deletion offline', () => {
  const found = mcpCall('find_servers', { location: 'Berlin' });
  expect(found.result[0].plan.id).toBe('plan');
  const quote = mcpCall('get_quote', {
    provider: 'p',
    plan: 'plan',
    location: 'loc',
    image: 'img',
  });
  expect(quote.result.data.unitPriceMicros).toBe(1000);
  const args = [
    'servers',
    'create',
    ...placement,
    '--hostname',
    'host',
    '--ssh-key',
    'key-one',
    '--yes',
    '--wait',
  ];
  const created = run([...approvedCreate(args), '-o', 'json']);
  const ready = JSON.parse(created.stdout);
  expect(ready.status).toBe('ready');
  expect(ready.receipt.resourceId).toBe('r');
  expect(run(['servers', 'ssh', ready.receipt.resourceId, '--print']).stdout).toContain(
    'root@1.2.3.4',
  );
  const deleted = run(
    ['servers', 'delete', ready.receipt.resourceId, '--yes', '--wait', '-o', 'json'],
    'gone',
  );
  expect(JSON.parse(deleted.stdout).status).toBe('provider_confirmed_gone');
});

it('returns JSON null for a bodyless successful key deletion', () => {
  const result = run(['ssh-keys', 'delete', 'k', '--yes', '-o', 'json'], 'empty-key');
  expect(result.status).toBe(0);
  expect(JSON.parse(result.stdout)).toBeNull();
});

it('returns a structured recovery receipt for an ambiguous paid write', () => {
  const args = [
    'servers',
    'create',
    ...placement,
    '--hostname',
    'host',
    '--no-ssh-key',
    '--yes',
    '--idempotency-key',
    uuid,
  ];
  const result = run([...approvedCreate(args), '-o', 'json'], 'lost');
  expect(result.status).toBe(1);
  expect(JSON.parse(result.stdout).error.meta.receipt).toMatchObject({
    status: 'outcome_unknown',
    action: 'provision',
    idempotencyKey: uuid,
  });
  rmSync(join(dir, '.config', 'monovps', 'pending', `${uuid}.json`), { force: true });
});

describe('create recovery and authorization', () => {
  it('retains an ambiguous create after a subsequent authorization failure', () => {
    const args = [
      'servers',
      'create',
      ...placement,
      '--hostname',
      'host',
      '--no-ssh-key',
      '--yes',
      '--idempotency-key',
      uuid,
    ];
    const r = run([...approvedCreate(args), '-o', 'json'], 'lost-then-auth');
    expect(r.status).not.toBe(0);
    expect(JSON.parse(r.stdout).error.meta.receipt.idempotencyKey).toBe(uuid);
    expect(statSync(join(dir, '.config', 'monovps', 'pending', `${uuid}.json`)).isFile()).toBe(
      true,
    );
    rmSync(join(dir, '.config', 'monovps', 'pending', `${uuid}.json`));
  });
  it('binds preview fingerprints to credential identity and origin', () => {
    const args = [
      'servers',
      'create',
      ...placement,
      '--hostname',
      'host',
      '--no-ssh-key',
      '--dry-run',
      '-o',
      'json',
    ];
    expect(
      JSON.parse(
        run(args, '', { MONOVPS_API_KEY_ID: 'other', MONOVPS_API_URL: 'https://other.example' })
          .stdout,
      ).quoteFingerprint,
    ).not.toBe(JSON.parse(run(args).stdout).quoteFingerprint);
  });
  it('requires form approval for power and SSH-key writes', () => {
    for (const [name, args] of [
      ['server_action', { id: 'r', action: 'stop' }],
      ['add_ssh_key', { name: 'laptop', public_key: 'ssh-ed25519 AAA' }],
      ['delete_ssh_key', { id: 'k' }],
    ] as const) {
      const r = mcpCall(name, args);
      expect(r.result.error.code).toBe('elicitation_unavailable');
      expect(r.requests.filter((x: any) => x.method !== 'GET')).toHaveLength(0);
    }
  });
  it('redacts cloud-init from shell get and readiness output', () => {
    for (const args of [
      ['servers', 'get', 'r', '-o', 'json'],
      ['servers', 'wait', 'r', '-o', 'json'],
    ]) {
      const r = run(args);
      expect(r.status).toBe(0);
      expect(r.stdout).not.toContain('private-cloud-init');
      expect(r.stdout).toContain('[REDACTED]');
    }
  });
  it('returns recovery arguments for an approved settlement and never changes a replay', () => {
    const first = mcpCall(
      'delete_server',
      { id: 'r', idempotency_key: uuid },
      ['--allow-write', '--bypass'],
      'bypass-lost',
    );
    expect(first.result.error.meta.replay.approved_settlement_micros).toBe(123);
    const recovery = first.result.error.meta.replay;
    const second = mcpCall(
      'delete_server',
      recovery,
      ['--allow-write', '--bypass'],
      'settlement-change',
    );
    expect(second.requests.filter((x: any) => x.method === 'DELETE')).toHaveLength(1);
    rmSync(join(dir, '.config', 'monovps', 'pending', `${recovery.idempotency_key}.json`), {
      force: true,
    });
  });
  it('emits JSON for compact output flags and reports revoked whoami credentials', () => {
    expect(
      JSON.parse(run(['servers', 'get', 'missing', '-ojson'], 'auth401').stdout).error.code,
    ).toBe('unauthorized');
    expect(
      JSON.parse(run(['servers', 'get', 'mcp', '-o', 'json'], 'auth401').stdout).error.code,
    ).toBe('unauthorized');
    expect(JSON.parse(run(['help', '-o', 'json']).stdout)).toBeTruthy();
    expect(run(['whoami', '-o', 'json'], 'auth401').status).toBe(3);
  });
  it('reports failed tombstones and resumes power operations with their tuple', () => {
    expect(
      JSON.parse(
        run(
          ['servers', 'wait', 'r', '--deleted', '--timeout', '2', '-o', 'json'],
          'failed-tombstone',
        ).stdout,
      ).error.code,
    ).toBe('wait_failed');
    const r = run(
      ['servers', 'stop', 'r', '--yes', '--wait', '--timeout', '0.05', '-o', 'json'],
      'timeout',
    );
    expect(JSON.parse(r.stdout).error.meta.resume).toContain('--task-id t');
  });
  it('prints a usable concise dry-run and human traffic units', () => {
    const r = run([
      'servers',
      'create',
      ...placement,
      '--hostname',
      'host',
      '--no-ssh-key',
      '--dry-run',
    ]);
    expect(r.stdout).toContain('Approve with: --yes --approve-quote ');
    expect(r.stdout).toContain('included per month');
    expect(r.stdout).not.toContain('commercialAcceptance');
  });
  it('shows the accepted create receipt in text output when the wait hits an auth error', () => {
    const args = [
      'servers',
      'create',
      ...placement,
      '--hostname',
      'host',
      '--no-ssh-key',
      '--yes',
      '--wait',
      '--idempotency-key',
      uuid,
    ];
    const r = run(approvedCreate(args), 'accepted-then-auth');
    expect(r.status).toBe(3);
    expect(r.stderr).toContain('Receipt:');
    expect(r.stderr).toContain('resource r');
    expect(r.stderr).toContain(`idempotency key ${uuid}`);
    expect(r.stderr).toContain('Resume with: monovps servers wait r');
  });
  it('prints concise ready and deleted results in table mode', () => {
    const args = [
      'servers',
      'create',
      ...placement,
      '--hostname',
      'host',
      '--no-ssh-key',
      '--yes',
      '--wait',
    ];
    expect(run(approvedCreate(args)).stdout).toContain('Ready: host r 1.2.3.4');
    expect(run(['servers', 'delete', 'r', '--yes', '--wait'], 'gone').stdout).toContain(
      'Deleted: r (provider confirmed 1970-01-01T00:00:00.002Z)',
    );
  });
  it.each(['global:US:new-york', 'us-east:US:new-york'])(
    'passes location %s to the quote API',
    (location) => {
      const args = placement.map((value) => (value === 'loc' ? location : value));
      const result = run(['quote', ...args, '-o', 'json']);
      expect(result.status).toBe(0);
      const quote = result.requests.find(
        (request) => new URL(request.url).pathname === '/v1/resources/commercial-quote',
      );
      expect(JSON.parse(quote!.body).canonicalLocationCode).toBe(location);
    },
  );

  it('resolves image aliases and rejects unknown images with candidates', () => {
    const args = [
      'quote',
      '--provider',
      'p',
      '--plan',
      'plan',
      '--location',
      'loc',
      '--image',
      'ubuntu-24.04',
      '-o',
      'json',
    ];
    const r = run(args, 'images-alias');
    expect(r.status).toBe(0);
    expect(
      JSON.parse(r.requests.find((x: any) => x.url.includes('commercial-quote')).body)
        .canonicalImageCode,
    ).toBe('ubuntu-24.04-x64');
    expect(
      JSON.parse(
        run(
          args.map((x) => (x === 'ubuntu-24.04' ? 'unknown-1' : x)),
          'images-alias',
        ).stdout,
      ).error.code,
    ).toBe('image_not_found');
  });
  it('honors nonzero retry hints and exposes hints beyond a wait deadline', () => {
    const retried = run(['wallet'], 'retry-hint');
    expect(retried.status).toBe(0);
    expect(retried.requests[1].at - retried.requests[0].at).toBeGreaterThanOrEqual(45);
    const err = JSON.parse(
      run(['servers', 'wait', 'r', '--timeout', '1', '-o', 'json'], 'maintenance').stdout,
    ).error;
    expect(err.status).toBe(503);
    expect(err.meta.retryAfterSeconds).toBe(300);
  });
});

it('returns the actual dispatch key after an interactive terms retry', () => {
  const script = `import os,pty,select,subprocess,sys,time
master,slave=pty.openpty()
p=subprocess.Popen(sys.argv[1:],stdin=slave,stdout=slave,stderr=slave,close_fds=True); os.close(slave)
out=b''; answered=0; deadline=time.time()+15
while time.time()<deadline:
 if select.select([master],[],[],0.1)[0]:
  try: out+=os.read(master,4096)
  except OSError: break
 while out.count(b'[y/N]')>answered: os.write(master,b'y\\n'); answered+=1
 if p.poll() is not None: break
p.wait(timeout=2); sys.stdout.buffer.write(out); sys.exit(p.returncode)`;
  writeFileSync(calls, '');
  const r = spawnSync(
    'python3',
    [
      '-c',
      script,
      process.execPath,
      '--import',
      preload,
      resolve('dist/monovps.mjs'),
      'servers',
      'create',
      ...placement,
      '--hostname',
      'host',
      '--no-ssh-key',
      '--idempotency-key',
      uuid,
      '-o',
      'json',
    ],
    {
      encoding: 'utf8',
      env: {
        ...process.env,
        CALLS: calls,
        TEST_CONFIG_HOME: dir,
        SCENARIO: 'terms-once',
        MONOVPS_API_KEY_ID: 'key',
        MONOVPS_API_SECRET: 'secret',
      },
    },
  );
  expect(r.status).toBe(0);
  const writes = readFileSync(calls, 'utf8')
    .trim()
    .split('\n')
    .map((x) => JSON.parse(x))
    .filter((x) => x.method === 'POST' && new URL(x.url).pathname === '/v1/resources');
  expect(writes).toHaveLength(2);
  expect(writes[1].headers['idempotency-key']).not.toBe(uuid);
  expect(r.stdout).toContain(`"idempotencyKey":"${writes[1].headers['idempotency-key']}"`);
});
it('replays structurally identical saved shell and MCP specs with TTL and SSH keys', () => {
  const pending = join(dir, '.config', 'monovps', 'pending');
  mkdirSync(pending, { recursive: true, mode: 0o700 });
  const spec = {
    providerKey: 'p',
    planProviderId: 'plan',
    canonicalLocationCode: 'loc',
    canonicalImageCode: 'img',
    hostname: 'host',
    ttlSeconds: 60,
    sshKeyIds: ['key-one'],
  };
  const body = {
    kind: 'compute.instance',
    spec,
    terms: { version: 'v', digest: 'c'.repeat(64) },
    commercialAcceptance: { accepted: true },
  };
  writeFileSync(
    join(pending, `${uuid}.json`),
    JSON.stringify({
      method: 'POST',
      path: '/v1/resources',
      body,
      key: uuid,
      origin: 'https://api.monovps.com',
      keyId: 'key',
      originalImage: 'img',
    }),
    { mode: 0o600 },
  );
  const replay = mcpCall(
    'create_server',
    {
      ...mcpPlacement,
      no_ssh_key: false,
      ssh_key_ids: ['key-one'],
      ttl_seconds: 60,
      idempotency_key: uuid,
      replay: true,
    },
    ['--allow-write', '--bypass'],
  );
  expect(replay.result.status).toBe('accepted');
  expect(JSON.parse(replay.requests[0].body)).toEqual(body);
});
it('validates SSH wait hints and strips MONOVPS variables from the SSH child', () => {
  const invalid = run(['servers', 'wait', 'r', '--user', 'bad;user', '-o', 'json']);
  expect(invalid.status).toBe(2);
  expect(JSON.parse(invalid.stdout).error.code).toBe('usage');
  const path = join(dir, 'ssh');
  const saved = join(dir, 'ssh-env');
  writeFileSync(path, `#!/bin/sh\nenv > '${saved}'\n`, { mode: 0o700 });
  const old = process.env.PATH;
  try {
    process.env.PATH = `${dir}:${old}`;
    expect(run(['servers', 'ssh', 'r']).status).toBe(0);
    expect(readFileSync(saved, 'utf8')).not.toContain('MONOVPS_');
  } finally {
    process.env.PATH = old;
    rmSync(path, { force: true });
  }
});

it('never treats changed terms as definitive after a lost paid write', () => {
  const args = [
    'servers',
    'create',
    ...placement,
    '--hostname',
    'host',
    '--no-ssh-key',
    '--yes',
    '--idempotency-key',
    uuid,
  ];
  const r = run([...approvedCreate(args), '-o', 'json'], 'lost-then-terms');
  expect(JSON.parse(r.stdout).error.code).toBe('request_ambiguous');
  expect(statSync(join(dir, '.config', 'monovps', 'pending', `${uuid}.json`)).isFile()).toBe(true);
  expect(
    r.requests.filter((x) => x.method === 'POST' && new URL(x.url).pathname === '/v1/resources'),
  ).toHaveLength(2);
  rmSync(join(dir, '.config', 'monovps', 'pending', `${uuid}.json`));
});

it('renders real traffic units and a single 730-hour estimate', () => {
  const args = [
    'servers',
    'create',
    ...placement,
    '--hostname',
    'host',
    '--no-ssh-key',
    '--dry-run',
  ];
  const r = run(args, 'traffic-real');
  expect(r.status).toBe(0);
  expect(r.stdout).toContain('1 TB included per month; overage USD 0.002157/GB');
  expect(r.stdout.match(/730-hour/g)).toHaveLength(1);
  expect(r.stdout).toContain('Estimated 730-hour month: USD 13.20');
});
it('rejects ambiguous image aliases with canonical candidates', () => {
  const r = run(
    [
      'quote',
      '--provider',
      'p',
      '--plan',
      'plan',
      '--location',
      'loc',
      '--image',
      'ubuntu-24.04',
      '-o',
      'json',
    ],
    'images-ambiguous',
  );
  const error = JSON.parse(r.stdout).error;
  expect(error.code).toBe('image_ambiguous');
  expect(error.meta.candidates).toEqual(['ubuntu-24.04-a', 'ubuntu-24.04-b']);
  expect(r.requests.filter((x) => x.method === 'POST')).toHaveLength(0);
});
it('resumes a timed-out power action using its operation tuple', () => {
  const timed = run(
    ['servers', 'stop', 'r', '--yes', '--wait', '--timeout', '0.05', '-o', 'json'],
    'timeout',
  );
  const receipt = JSON.parse(timed.stdout).error.meta.receipt;
  const r = run([
    'servers',
    'wait',
    'r',
    '--task-id',
    receipt.taskId,
    '--action',
    'stop',
    '--expected-version',
    String(receipt.expectedVersion),
    '-o',
    'json',
  ]);
  expect(r.status).toBe(0);
  expect(r.requests.at(-1).url).toContain('/operations/t');
  expect(new URL(r.requests.at(-1).url).searchParams.get('action')).toBe('stop');
});
it('rejects an unattended quote fingerprint from another credential', () => {
  const args = ['servers', 'create', ...placement, '--hostname', 'host', '--no-ssh-key'];
  const fingerprint = JSON.parse(run([...args, '--dry-run', '-o', 'json']).stdout).quoteFingerprint;
  const changed = run([...args, '--yes', '--approve-quote', fingerprint], '', {
    MONOVPS_API_KEY_ID: 'other',
  });
  expect(changed.status).toBe(2);
  expect(
    changed.requests.filter(
      (x) => x.method === 'POST' && new URL(x.url).pathname === '/v1/resources',
    ),
  ).toHaveLength(0);
});

it('reports an unavailable standalone retry budget without retrying early', () => {
  const r = run(['wallet', '-o', 'json'], 'long-rate');
  const error = JSON.parse(r.stdout).error;
  expect(r.status).toBe(1);
  expect(error.status).toBe(429);
  expect(error.correlationId).toBe('rate-corr');
  expect(error.meta.retryAfterSeconds).toBe(10);
  expect(r.requests).toHaveLength(1);
});

it('elicits approval for each power and SSH-key mutation', async () => {
  for (const [name, args] of [
    ['server_action', { id: 'r', action: 'stop' }],
    ['add_ssh_key', { name: 'laptop', public_key: 'ssh-ed25519 AAA' }],
    ['delete_ssh_key', { id: 'k' }],
  ] as const) {
    for (const decision of ['accept', 'decline', 'cancel']) {
      writeFileSync(calls, '');
      const child = spawn(
        process.execPath,
        ['--import', preload, resolve('dist/monovps.mjs'), 'mcp', '--allow-write'],
        {
          env: {
            ...process.env,
            TEST_CONFIG_HOME: dir,
            CALLS: calls,
            MONOVPS_API_KEY_ID: 'key',
            MONOVPS_API_SECRET: 'secret',
          },
          stdio: ['pipe', 'pipe', 'pipe'],
        },
      );
      let buffer = '';
      const response = new Promise<any>((resolveDone, reject) => {
        const timer = setTimeout(() => {
          child.kill();
          reject(new Error('MCP approval timeout'));
        }, 10000);
        child.stdout.setEncoding('utf8');
        child.stdout.on('data', (chunk) => {
          buffer += chunk;
          while (buffer.includes('\n')) {
            const i = buffer.indexOf('\n');
            const line = JSON.parse(buffer.slice(0, i));
            buffer = buffer.slice(i + 1);
            if (line.method === 'elicitation/create')
              child.stdin.write(
                JSON.stringify({ jsonrpc: '2.0', id: line.id, result: { action: decision } }) +
                  '\n',
              );
            if (line.id === 2) {
              clearTimeout(timer);
              child.stdin.end();
              resolveDone(line.result);
            }
          }
        });
      });
      const send = (value: object) => child.stdin.write(JSON.stringify(value) + '\n');
      send({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-06-18',
          capabilities: { elicitation: {} },
          clientInfo: { name: 'test', version: '1' },
        },
      });
      send({ jsonrpc: '2.0', method: 'notifications/initialized' });
      send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: args } });
      const result = await response;
      const writes = readFileSync(calls, 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line))
        .filter((x) => x.method !== 'GET');
      expect(writes).toHaveLength(decision === 'accept' ? 1 : 0);
      if (decision !== 'accept')
        expect(result.structuredContent).toEqual({
          status: decision === 'decline' ? 'declined' : 'cancelled',
          message: `You ${decision === 'decline' ? 'declined' : 'cancelled'} this in the approval prompt. Nothing was created/changed. Do not retry unless the user asks.`,
        });
    }
  }
});

it('reports candidates for an unknown image code without dispatching a quote', () => {
  const r = run([
    'quote',
    '--provider',
    'p',
    '--plan',
    'plan',
    '--location',
    'loc',
    '--image',
    'missing',
    '-o',
    'json',
  ]);
  const error = JSON.parse(r.stdout).error;
  expect(error.code).toBe('image_not_found');
  expect(error.meta.candidates).toEqual(['img']);
  expect(r.requests.every((x) => x.method === 'GET')).toBe(true);
});

it('returns exact replay arguments after form-approved settlement reply loss', async () => {
  writeFileSync(calls, '');
  const child = spawn(
    process.execPath,
    ['--import', preload, resolve('dist/monovps.mjs'), 'mcp', '--allow-write'],
    {
      env: {
        ...process.env,
        TEST_CONFIG_HOME: dir,
        CALLS: calls,
        SCENARIO: 'bypass-lost',
        MONOVPS_API_KEY_ID: 'key',
        MONOVPS_API_SECRET: 'secret',
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    },
  );
  const prompts: string[] = [];
  let buffer = '';
  const done = new Promise<any>((resolveDone, reject) => {
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error('MCP elicitation timeout'));
    }, 10000);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      buffer += chunk;
      while (buffer.includes('\n')) {
        const i = buffer.indexOf('\n');
        const line = JSON.parse(buffer.slice(0, i));
        buffer = buffer.slice(i + 1);
        if (line.method === 'elicitation/create') {
          prompts.push(line.params.message);
          child.stdin.write(
            JSON.stringify({ jsonrpc: '2.0', id: line.id, result: { action: 'accept' } }) + '\n',
          );
        }
        if (line.id === 2) {
          clearTimeout(timer);
          child.stdin.end();
          resolveDone(line.result);
        }
      }
    });
  });
  child.stdin.write(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-06-18',
        capabilities: { elicitation: {} },
        clientInfo: { name: 'test', version: '1' },
      },
    }) + '\n',
  );
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  child.stdin.write(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'delete_server', arguments: { id: 'r' } },
    }) + '\n',
  );
  const result = JSON.parse((await done).content[0].text);
  expect(prompts).toHaveLength(2);
  expect(result.error.code).toBe('request_ambiguous');
  expect(result.error.meta.replay).toMatchObject({
    id: 'r',
    replay: true,
    approved_settlement_micros: 123,
    idempotency_key: result.idempotency_key,
  });
  const replay = mcpCall(
    'delete_server',
    result.error.meta.replay,
    ['--allow-write', '--allow-agent-confirm'],
    'empty-delete',
  );
  expect(replay.result.status).toBe('accepted');
});

it('documents operation wait flags and the MCP approval boundary accurately', () => {
  const waitHelp = run(['help', 'servers', 'wait']).stdout;
  expect(waitHelp).toContain('--user');
  expect(waitHelp).toContain('--task-id');
  const createHelp = run(['help', 'servers', 'create']).stdout;
  expect(createHelp).toContain('[--idempotency-key <uuid-v4>] [--replay]');
  const tools = mcpCall('tools/list', {}, ['--allow-write', '--allow-agent-confirm']).result.tools;
  const create = tools.find((tool: any) => tool.name === 'create_server');
  const remove = tools.find((tool: any) => tool.name === 'delete_server');
  expect(create.description).toContain('agent confirmation');
  expect(create.inputSchema.properties.approved_quote_fingerprint.description).toContain(
    'does not prove human approval',
  );
  expect(remove.inputSchema.properties.confirm_hostname.description).toContain(
    'does not prove human approval',
  );
});

it('handles compact JSON errors without mistaking a server ID for MCP', () => {
  const r = run(['servers', 'get', 'mcp', '-ojson'], 'missing404');
  expect(r.status).toBe(4);
  expect(JSON.parse(r.stdout).error.code).toBe('not_found');
  const startup = run(['mcp', '--unknown', '-ojson']);
  expect(startup.status).toBe(2);
  expect(startup.stdout).toBe('');
});

describe('resource request and recovery behavior', () => {
  it('replays the original alias or canonical image without consulting a changed catalog', () => {
    const place = placement.map((x) => (x === 'img' ? 'ubuntu-24.04' : x));
    const args = [
      'servers',
      'create',
      ...place,
      '--hostname',
      'host',
      '--no-ssh-key',
      '--yes',
      '--idempotency-key',
      uuid,
    ];
    const preview = run(
      [
        'servers',
        'create',
        ...place,
        '--hostname',
        'host',
        '--no-ssh-key',
        '--dry-run',
        '-o',
        'json',
      ],
      'alias-lost',
    );
    const approved = [...args, '--approve-quote', JSON.parse(preview.stdout).quoteFingerprint];
    for (const image of ['ubuntu-24.04', 'ubuntu-24.04-x64']) {
      const lost = run(approved, 'alias-lost');
      expect(lost.status).toBe(1);
      const first = lost.requests.find(
        (x) => x.method === 'POST' && new URL(x.url).pathname === '/v1/resources',
      );
      const saved = JSON.parse(
        readFileSync(join(dir, '.config', 'monovps', 'pending', `${uuid}.json`), 'utf8'),
      );
      expect(saved.originalImage).toBe('ubuntu-24.04');
      const replay = run(
        [...args.map((x) => (x === 'ubuntu-24.04' ? image : x)), '--replay'],
        'alias-added',
      );
      expect(replay.status).toBe(0);
      expect(replay.requests).toHaveLength(1);
      expect(replay.requests[0].method).toBe('POST');
      expect(replay.requests[0].body).toBe(first.body);
      expect(replay.requests[0].headers['idempotency-key']).toBe(uuid);
    }
  });
  it('authenticates and verifies explicit noop waits without an expected version', () => {
    const args = [
      'servers',
      'wait',
      'r',
      '--task-id',
      'noop:r:stop',
      '--action',
      'stop',
      '-o',
      'json',
    ];
    const denied = run(args, 'auth401');
    expect(denied.status).toBe(3);
    expect(denied.requests).toHaveLength(1);
    expect(new URL(denied.requests[0].url).pathname).toContain('/operations/');
    const ok = run(args, 'noop-success');
    expect(ok.status).toBe(0);
    expect(JSON.parse(ok.stdout).data.phase).toBe('completed');
    expect(new URL(ok.requests[0].url).searchParams.has('expectedVersion')).toBe(false);
  });
  it('prints task and idempotency key after human completion summaries', () => {
    const args = [
      'servers',
      'create',
      ...placement,
      '--hostname',
      'host',
      '--no-ssh-key',
      '--yes',
      '--wait',
    ];
    const created = run(approvedCreate(args));
    expect(created.status).toBe(0);
    expect(created.stdout).toMatch(
      /Ready: host r 1\.2\.3\.4\nTask: noop:r:provision  Idempotency key: [0-9a-f-]{36}/,
    );
    const deleted = run(
      ['servers', 'delete', 'r', '--yes', '--wait', '--idempotency-key', uuid],
      'gone',
    );
    expect(deleted.status).toBe(0);
    expect(deleted.stdout).toContain(`Task: term:t  Idempotency key: ${uuid}`);
  });
  it('honors the last Retry-After when the inner 503 retry loop is exhausted', () => {
    const r = run(['servers', 'wait', 'r', '--timeout', '4.2', '-o', 'json'], 'retry-503');
    expect(r.status).toBe(1);
    expect(r.requests.length).toBeGreaterThanOrEqual(4);
    expect(r.requests[3].at - r.requests[2].at).toBeGreaterThanOrEqual(950);
  });
});

it('preserves the trusted mutation-receipt noop shortcut without applying it to explicit waits', () => {
  const own = run(['servers', 'stop', 'r', '--yes', '--wait', '-o', 'json'], 'noop-action');
  expect(own.status).toBe(0);
  expect(own.requests).toHaveLength(1);
  expect(own.requests[0].method).toBe('POST');
  const explicit = run(
    [
      'servers',
      'wait',
      'r',
      '--task-id',
      'noop:r:stop',
      '--action',
      'stop',
      '--expected-version',
      '0',
      '-o',
      'json',
    ],
    'auth401',
  );
  expect(explicit.status).toBe(3);
  expect(explicit.requests).toHaveLength(1);
});
it('replays legacy intents with their canonical image and rejects other image inputs locally', () => {
  const place = placement.map((x) => (x === 'img' ? 'ubuntu-24.04' : x));
  const args = [
    'servers',
    'create',
    ...place,
    '--hostname',
    'host',
    '--no-ssh-key',
    '--yes',
    '--idempotency-key',
    uuid,
  ];
  const quote = run(
    [
      'servers',
      'create',
      ...place,
      '--hostname',
      'host',
      '--no-ssh-key',
      '--dry-run',
      '-o',
      'json',
    ],
    'alias-lost',
  );
  expect(
    run([...args, '--approve-quote', JSON.parse(quote.stdout).quoteFingerprint], 'alias-lost')
      .status,
  ).toBe(1);
  const file = join(dir, '.config', 'monovps', 'pending', `${uuid}.json`);
  const intent = JSON.parse(readFileSync(file, 'utf8'));
  delete intent.originalImage;
  writeFileSync(file, JSON.stringify(intent));
  const rejected = run([...args, '--replay'], 'alias-added');
  expect(rejected.status).toBe(2);
  expect(rejected.requests).toHaveLength(0);
  const replay = run(
    [...args.map((x) => (x === 'ubuntu-24.04' ? 'ubuntu-24.04-x64' : x)), '--replay'],
    'alias-added',
  );
  expect(replay.status).toBe(0);
  expect(replay.requests).toHaveLength(1);
  expect(replay.requests[0].body).toBe(JSON.stringify(intent.body));
});

describe('MCP write confirmation and disclosure', () => {
  it('refuses every MCP write when forms are unavailable by default', () => {
    for (const [name, args] of [
      ['create_server', mcpPlacement],
      ['delete_server', { id: 'r' }],
      ['delete_server', { id: 'r', approved_settlement_micros: 123 }],
      ['server_action', { id: 'r', action: 'stop' }],
      ['add_ssh_key', { name: 'key', public_key: 'ssh-ed25519 AAA' }],
      ['delete_ssh_key', { id: 'k' }],
    ] as const) {
      const r = mcpCall(name, args);
      expect(r.result.error.code).toBe('elicitation_unavailable');
      expect(r.result.error.message).toContain('--allow-agent-confirm');
      expect(r.result.error.message).toContain('--bypass');
      expect(r.requests.filter((x: any) => x.method !== 'GET')).toHaveLength(0);
    }
  });
  it('advertises and honors quote-bound agent confirmation only after opt-in', () => {
    const normal = mcpCall('tools/list').result.tools.find((x: any) => x.name === 'create_server');
    expect(normal.inputSchema.properties).not.toHaveProperty('approved_hourly_price_micros');
    expect(normal.inputSchema.properties).not.toHaveProperty('approved_quote_fingerprint');
    const flags = ['--allow-write', '--allow-agent-confirm'];
    const opts = mcpCall('tools/list', {}, flags);
    const tool = opts.result.tools.find((x: any) => x.name === 'create_server');
    expect(tool.inputSchema.properties).toHaveProperty('approved_hourly_price_micros');
    expect(tool.inputSchema.properties).toHaveProperty('approved_quote_fingerprint');
    expect(opts.stderr.trim()).toBe(
      'Agent confirmation proves the agent saw the terms, not that a human approved.',
    );
    const preview = mcpCall('create_server', mcpPlacement, flags);
    expect(preview.result.status).toBe('approval_required');
    expect(preview.result.message).toContain('Agent confirmation');
    expect(preview.result.message).toContain('not human approval');
    const wrong = mcpCall(
      'create_server',
      {
        ...mcpPlacement,
        approved_hourly_price_micros: 999,
        approved_quote_fingerprint: preview.result.quote_fingerprint,
      },
      flags,
    );
    expect(wrong.result.status).toBe('approval_required');
    expect(
      wrong.requests.filter(
        (x: any) => x.method === 'POST' && new URL(x.url).pathname === '/v1/resources',
      ),
    ).toHaveLength(0);
    const accepted = mcpCall(
      'create_server',
      {
        ...mcpPlacement,
        approved_hourly_price_micros: 1000,
        approved_quote_fingerprint: preview.result.quote_fingerprint,
      },
      flags,
    );
    expect(accepted.result.status).toBe('accepted');
    expect(
      accepted.requests.filter(
        (x: any) => x.method === 'POST' && new URL(x.url).pathname === '/v1/resources',
      ),
    ).toHaveLength(1);
  });
  it('emits the exact bypass warning and never describes the wallet as an exposure bound', () => {
    const r = mcpCall('tools/list', {}, ['--allow-write', '--bypass']);
    expect(r.stderr.trim()).toBe(
      'Agents can create and delete paid servers and accept traffic settlements without asking you. Keys do not restrict charges. Charges can continue after your wallet reaches zero.',
    );
    const help = run(['--help']).stdout;
    const readme = readFileSync(resolve('README.md'), 'utf8');
    expect(help + '\n' + readme).not.toMatch(
      /\bcap(?:ped)?\b|budget limit|can.t overspend|limited by wallet/i,
    );
  });
  it('rejects new TTL creates while allowing exact saved TTL replays', () => {
    const shell = run([
      'servers',
      'create',
      ...placement,
      '--hostname',
      'host',
      '--no-ssh-key',
      '--ttl-seconds',
      '60',
      '--dry-run',
      '-o',
      'json',
    ]);
    expect(JSON.parse(shell.stdout).error.code).toBe('ttl_unavailable');
    expect(shell.requests.filter((x) => x.method === 'POST')).toHaveLength(0);
    const tool = mcpCall('tools/list').result.tools.find((x: any) => x.name === 'create_server');
    expect(tool.inputSchema.properties).not.toHaveProperty('ttl_seconds');
    const fresh = mcpCall('create_server', { ...mcpPlacement, ttl_seconds: 60 }, [
      '--allow-write',
      '--bypass',
    ]);
    expect(fresh.result.error.code).toBe('ttl_unavailable');
    const falseReplay = mcpCall(
      'create_server',
      { ...mcpPlacement, ttl_seconds: 60, replay: true },
      ['--allow-write', '--bypass'],
    );
    expect(falseReplay.result.error.code).toBe('ttl_unavailable');
    const spec = {
      providerKey: 'p',
      planProviderId: 'plan',
      canonicalLocationCode: 'loc',
      canonicalImageCode: 'img',
      hostname: 'host',
      ttlSeconds: 60,
    };
    const body = {
      kind: 'compute.instance',
      spec,
      terms: { version: 'v', digest: 'c'.repeat(64) },
      commercialAcceptance: { accepted: true },
    };
    const path = join(dir, '.config', 'monovps', 'pending');
    mkdirSync(path, { recursive: true, mode: 0o700 });
    const file = join(path, `${uuid}.json`);
    const saved = {
      method: 'POST',
      path: '/v1/resources',
      body,
      key: uuid,
      origin: 'https://api.monovps.com',
      keyId: 'key',
      originalImage: 'img',
    };
    writeFileSync(file, JSON.stringify(saved), { mode: 0o600 });
    const noForm = mcpCall('create_server', {
      ...mcpPlacement,
      idempotency_key: uuid,
      replay: true,
    });
    expect(noForm.result.error.code).toBe('elicitation_unavailable');
    expect(noForm.requests.filter((x) => x.method !== 'GET')).toHaveLength(0);
    expect(statSync(file).isFile()).toBe(true);
    const withoutFlag = run([
      'servers',
      'create',
      ...placement,
      '--hostname',
      'host',
      '--no-ssh-key',
      '--idempotency-key',
      uuid,
      '--replay',
    ]);
    expect(withoutFlag.status).toBe(0);
    expect(JSON.parse(withoutFlag.requests[0].body)).toEqual(body);
    writeFileSync(file, JSON.stringify(saved), { mode: 0o600 });
    const replay = run([
      'servers',
      'create',
      ...placement,
      '--hostname',
      'host',
      '--no-ssh-key',
      '--ttl-seconds',
      '60',
      '--idempotency-key',
      uuid,
      '--replay',
    ]);
    expect(replay.status).toBe(0);
    expect(JSON.parse(replay.requests[0].body)).toEqual(body);
    writeFileSync(file, JSON.stringify(saved), { mode: 0o600 });
    const mcp = mcpCall('create_server', { ...mcpPlacement, idempotency_key: uuid, replay: true }, [
      '--allow-write',
      '--bypass',
    ]);
    expect(mcp.result.status).toBe('accepted');
    expect(JSON.parse(mcp.requests[0].body)).toEqual(body);
    writeFileSync(file, JSON.stringify(saved), { mode: 0o600 });
    const mismatch = mcpCall(
      'create_server',
      { ...mcpPlacement, ttl_seconds: 120, idempotency_key: uuid, replay: true },
      ['--allow-write', '--bypass'],
    );
    expect(mismatch.result.error.code).toBe('usage');
    expect(mismatch.requests.filter((x) => x.method !== 'GET')).toHaveLength(0);
    const legacy = mcpCall(
      'create_server',
      { ...mcpPlacement, ttl_seconds: 60, idempotency_key: uuid, replay: true },
      ['--allow-write', '--bypass'],
    );
    expect(legacy.result.status).toBe('accepted');
    expect(JSON.parse(legacy.requests[0].body)).toEqual(body);
  });
  it('shows quoted traffic type, allowance, accrual, policy and overage in the human summary', () => {
    const r = run(
      ['servers', 'create', ...placement, '--hostname', 'host', '--no-ssh-key', '--dry-run'],
      'traffic-details',
    );
    expect(r.status).toBe(0);
    for (const value of ['1 TB', '0.002157/GB', 'B', 'hourly', 'pay', 'suspend', '1000'])
      expect(r.stdout).toContain(value);
    expect(r.stdout).not.toMatch(/\bcap(?:ped)?\b/i);
  });
});

async function formCallForRound4(
  name: string,
  args: object,
  flags: string[],
  scenario: string,
  decision: 'accept' | 'decline',
) {
  writeFileSync(calls, '');
  const child = spawn(
    process.execPath,
    ['--import', preload, resolve('dist/monovps.mjs'), 'mcp', ...flags],
    {
      env: {
        ...process.env,
        TEST_CONFIG_HOME: dir,
        CALLS: calls,
        SCENARIO: scenario,
        MONOVPS_API_KEY_ID: 'key',
        MONOVPS_API_SECRET: 'secret',
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    },
  );
  let buffer = '';
  const prompts: string[] = [];
  const done = new Promise<any>((resolveDone, reject) => {
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error('MCP form timeout'));
    }, 10000);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      buffer += chunk;
      while (buffer.includes('\n')) {
        const i = buffer.indexOf('\n');
        const line = JSON.parse(buffer.slice(0, i));
        buffer = buffer.slice(i + 1);
        if (line.method === 'elicitation/create') {
          prompts.push(line.params.message);
          child.stdin.write(
            JSON.stringify({ jsonrpc: '2.0', id: line.id, result: { action: decision } }) + '\n',
          );
        }
        if (line.id === 2) {
          clearTimeout(timer);
          child.stdin.end();
          resolveDone(line.result.structuredContent);
        }
      }
    });
  });
  const send = (value: object) => child.stdin.write(JSON.stringify(value) + '\n');
  send({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: '2025-06-18',
      capabilities: { elicitation: {} },
      clientInfo: { name: 'test', version: '1' },
    },
  });
  send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: args } });
  const result = await done;
  const requests = readFileSync(calls, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  return { result, prompts, requests };
}

it('shows complete traffic terms in MCP form approval and never treats a declined form as agent confirmation', async () => {
  const flags = ['--allow-write', '--allow-agent-confirm'];
  const preview = mcpCall('create_server', mcpPlacement, flags, 'traffic-details');
  const r = await formCallForRound4(
    'create_server',
    {
      ...mcpPlacement,
      approved_hourly_price_micros: 1000,
      approved_quote_fingerprint: preview.result.quote_fingerprint,
    },
    flags,
    'traffic-details',
    'decline',
  );
  expect(r.result.status).toBe('declined');
  expect(r.prompts).toHaveLength(1);
  for (const value of [
    '1 TB',
    '0.002157/GB',
    'Traffic type: B',
    'Traffic proration: hourly',
    'Traffic policy options: pay, suspend',
    'Traffic accrual interval: hourly',
    'Traffic accrual earned bytes: 1000',
  ])
    expect(r.prompts[0]).toContain(value);
  expect(r.prompts[0]).not.toMatch(/\bcap(?:ped)?\b/i);
  expect(
    r.requests.filter((x) => x.method === 'POST' && new URL(x.url).pathname === '/v1/resources'),
  ).toHaveLength(0);
});
it('requires explicit agent confirmation for non-form power and SSH-key actions', () => {
  const flags = ['--allow-write', '--allow-agent-confirm'];
  for (const [name, args] of [
    ['server_action', { id: 'r', action: 'stop' }],
    ['add_ssh_key', { name: 'key', public_key: 'ssh-ed25519 AAA' }],
    ['delete_ssh_key', { id: 'k' }],
  ] as const) {
    const refused = mcpCall(name, args, flags);
    expect(refused.result.status).toBe('approval_required');
    expect(refused.requests.filter((x) => x.method !== 'GET')).toHaveLength(0);
    const accepted = mcpCall(name, { ...args, agent_confirmed: true }, flags);
    expect(accepted.requests.filter((x) => x.method !== 'GET')).toHaveLength(1);
  }
});
it('keeps hostname and traffic settlement confirmations separate in agent mode', () => {
  const flags = ['--allow-write', '--allow-agent-confirm'];
  const wrong = mcpCall(
    'delete_server',
    { id: 'r', confirm_hostname: 'wrong' },
    flags,
    'settlement',
  );
  expect(wrong.result.status).toBe('approval_required');
  expect(wrong.requests.filter((x) => x.method === 'DELETE')).toHaveLength(0);
  const estimate = mcpCall(
    'delete_server',
    { id: 'r', confirm_hostname: 'host' },
    flags,
    'settlement',
  );
  expect(estimate.result.status).toBe('approval_required');
  expect(estimate.result.settlement.settlementMicros).toBe(123);
  const accepted = mcpCall(
    'delete_server',
    { id: 'r', confirm_hostname: 'host', approved_settlement_micros: 123 },
    flags,
    'settlement',
  );
  expect(accepted.result.status).toBe('accepted');
  expect(
    new URL(accepted.requests.at(-1).url).searchParams.get('confirmTrafficSettlementMicros'),
  ).toBe('123');
});
it('keeps approval arguments and TTL out of default help and tool descriptions', () => {
  const help = run(['help', 'servers', 'create']).stdout;
  expect(help).not.toContain('--ttl-seconds');
  expect(run(['help', 'mcp']).stdout).toContain('[--allow-agent-confirm] [--bypass]');
  const tools = mcpCall('tools/list').result.tools;
  expect(JSON.stringify(tools.map((x: any) => x.description))).not.toMatch(
    /\bcap(?:ped)?\b|budget limit|can.t overspend/i,
  );
  const tool = tools.find((x: any) => x.name === 'create_server');
  expect(tool.inputSchema.properties).not.toHaveProperty('ttl_seconds');
  expect(tool.inputSchema.properties).not.toHaveProperty('approved_hourly_price_micros');
  expect(run(['mcp', '--allow-agent-confirm']).status).toBe(2);
});

it('presents quote table output with customer-facing price labels while preserving quote JSON', () => {
  const table = run(['quote', ...placement], 'traffic-details');
  expect(table.status).toBe(0);
  expect(table.stdout).toContain('Traffic proration: hourly');
  expect(table.stdout).not.toMatch(/cap/i);
  const json = run(['quote', ...placement, '-o', 'json'], 'traffic-details');
  expect(JSON.parse(json.stdout).data.monthlyCapMicros).toBe(600000);
});

it('does not let an agent-confirmed action override a declined human form', async () => {
  const r = await formCallForRound4(
    'server_action',
    { id: 'r', action: 'stop', agent_confirmed: true },
    ['--allow-write', '--allow-agent-confirm'],
    '',
    'decline',
  );
  expect(r.result.status).toBe('declined');
  expect(r.prompts).toHaveLength(1);
  expect(r.requests.filter((x) => x.method !== 'GET')).toHaveLength(0);
});

it('reports unavailable human approval before credentials are configured', () => {
  const input =
    [
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'test', version: '1' },
        },
      },
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'server_action', arguments: { id: 'r', action: 'stop' } },
      },
    ]
      .map((value) => JSON.stringify(value))
      .join('\n') + '\n';
  const result = spawnSync(
    process.execPath,
    [resolve('dist/monovps.mjs'), 'mcp', '--allow-write'],
    {
      input,
      encoding: 'utf8',
      env: { ...process.env, MONOVPS_API_KEY_ID: '', MONOVPS_API_SECRET: '' },
    },
  );
  const response = JSON.parse(result.stdout.trim().split('\n')[1]).result;
  expect(response.isError).toBe(true);
  expect(response.structuredContent.error.code).toBe('elicitation_unavailable');
  expect(response.structuredContent.error.message).toContain('--allow-agent-confirm');
});

it('uses location prices, traffic and image aliases in discovery and plans', () => {
  const all = mcpCall('find_servers', { image: 'ubuntu-24.04' }, [], 'regional').result;
  expect(
    all.map((x: any) => [
      x.location.canonicalCode,
      x.hourlyPriceMicros,
      x.monthlyCapMicros,
      x.trafficOverage,
    ]),
  ).toEqual([
    ['cheap', 1000, 5000, { customerMicros: '12', unitBytes: '1000' }],
    ['expensive', 3000, null, null],
  ]);
  expect(
    mcpCall(
      'find_servers',
      { image: 'ubuntu-24.04', max_hourly_usd: 0.002 },
      [],
      'regional',
    ).result.map((x: any) => x.location.canonicalCode),
  ).toEqual(['cheap']);
  expect(all[1]).toMatchObject({ minimumBilledHours: 24, minimumChargeMicros: 72000 });
  expect(all[0]).not.toHaveProperty('minimumChargeMicros');
  const table = run(['plans'], 'regional').stdout;
  expect(table).toContain('72000');
  expect(table).toContain('0.001000');
  expect(table).toContain('0.003000');
  expect(table).not.toMatch(/\b100\b/);
});
it('shows the settlement estimate in CLI and agent approval text', () => {
  const cli = run(['servers', 'delete', 'r', '--yes'], 'settlement');
  for (const text of [
    'overage now: 200',
    'keep cost: 150',
    'chosen: 150',
    'rule: keep_cost',
    'earned allowance: 500',
  ])
    expect(cli.stderr).toContain(text);
  const mcp = mcpCall(
    'delete_server',
    { id: 'r', confirm_hostname: 'host' },
    ['--allow-write', '--allow-agent-confirm'],
    'settlement',
  ).result;
  expect(mcp.settlement.estimate.earnedAllowanceBytes).toBe('500');
  expect(mcp.message).toContain('overage now: 200');
});

describe('public catalog before login', () => {
  const noCredentials = { MONOVPS_API_KEY_ID: undefined, MONOVPS_API_SECRET: undefined };
  for (const noun of ['providers', 'locations', 'plans', 'images']) {
    it(`browses ${noun} without credentials and offers signup`, () => {
      const result = run(
        [noun, '--json', ...(noun === 'providers' ? [] : ['--provider', 'fotbo'])],
        '',
        noCredentials,
      );
      expect(result.status).toBe(0);
      expect(JSON.parse(result.stdout)).toHaveProperty('data');
      expect(result.requests).toHaveLength(1);
      const request = result.requests[0];
      expect(new URL(request.url).pathname).toBe(`/v1/public/catalog/${noun}`);
      expect(request.headers['x-signature']).toBeUndefined();
      expect(request.headers['x-tenant-id']).toBeUndefined();
      expect(request.headers.authorization).toBeUndefined();
      expect(result.stderr).toContain('https://dash.monovps.com/signup');
      expect(result.stderr).toContain('https://dash.monovps.com/wallet');
    });
  }
  it('passes plan filters and pagination with no authentication', () => {
    const result = run(
      [
        'plans',
        '--provider',
        'fotbo',
        '--location',
        'c:dear',
        '--min-cpu',
        '2',
        '--min-ram',
        '2048',
        '--limit',
        '10',
        '--cursor',
        '3',
        '--json',
      ],
      '',
      noCredentials,
    );
    expect(result.status).toBe(0);
    expect(Object.fromEntries(new URL(result.requests[0].url).searchParams)).toEqual({
      provider: 'fotbo',
      location: 'c:dear',
      min_cpu: '2',
      min_memory_mb: '2048',
      limit: '10',
      cursor: '3',
    });
  });
  it('rejects invalid minimum resources without making a request', () => {
    const result = run(['plans', '--min-ram', '-1', '--json'], '', noCredentials);
    expect(result.status).toBe(2);
    expect(result.requests).toHaveLength(0);
  });
  it('reports public rate limits and Retry-After', () => {
    const result = run(['plans', '--json'], 'long-rate', noCredentials);
    expect(result.status).toBe(1);
    expect(JSON.parse(result.stdout).error.message).toContain('retry after 10 seconds');
    expect(result.requests).toHaveLength(1);
  });
});

it('reads benchmark columns from the public catalog placement without credentials', () => {
  const result = run(['plans'], 'benchmark-columns', {
    MONOVPS_API_KEY_ID: undefined,
    MONOVPS_API_SECRET: undefined,
  });
  expect(result.status).toBe(0);
  for (const value of ['1234', '23456', '21000', '1.25']) expect(result.stdout).toContain(value);
  expect(result.requests).toHaveLength(1);
  expect(new URL(result.requests[0].url).pathname).toBe('/v1/public/catalog/plans');
  expect(result.requests[0].headers['x-signature']).toBeUndefined();
});

it('MCP create forwards the billing mode to quote and create and returns a specific rejection', () => {
  const args = { ...mcpPlacement, billing_mode: 'per_minute' };
  const flags = ['--allow-write', '--bypass'];
  const allowed = mcpCall('create_server', args, flags, 'mode-per-minute');
  expect(allowed.result).toMatchObject({ status: 'accepted', resourceId: 'r' });
  expect(
    allowed.requests
      .filter((request) => request.method === 'POST')
      .map((request) => JSON.parse(request.body).billing_mode),
  ).toEqual(['per_minute', 'per_minute', 'per_minute']);
  const rejected = mcpCall('create_server', args, flags, 'mode-unavailable');
  expect(rejected.result).toMatchObject({
    error: { code: 'billing_mode_unavailable', status: 422 },
  });
  expect(
    rejected.requests.some((request) => new URL(request.url).pathname === '/v1/resources'),
  ).toBe(false);
});

describe('automatic placement', () => {
  const requirements = JSON.stringify({ imageFamily: 'debian-12', minVcpus: 2 });
  it('searches signed requirements from the CLI', () => {
    const r = run([
      'placements',
      'search',
      '--requirements',
      requirements,
      '--sort',
      'balanced',
      '-o',
      'json',
    ]);
    expect(r.status, r.stderr).toBe(0);
    expect(JSON.parse(r.requests[0].body)).toEqual({
      requirements: JSON.parse(requirements),
      sort: 'balanced',
    });
    expect(r.requests[0].headers['x-signature']).toBeTruthy();
  });
  it('quotes auto-create before sending an approved frozen placement', () => {
    const args = [
      'servers',
      'create',
      '--auto',
      '--requirements',
      requirements,
      '--hostname',
      'host',
      '--no-ssh-key',
    ];
    const preview = run([...args, '--dry-run', '-o', 'json']);
    expect(preview.status, preview.stderr).toBe(0);
    expect(preview.requests.some((r) => new URL(r.url).pathname === '/v1/resources')).toBe(false);
    const approved = run([
      ...args,
      '--yes',
      '--approve-quote',
      JSON.parse(preview.stdout).quoteFingerprint,
      '-o',
      'json',
    ]);
    expect(approved.status, approved.stderr).toBe(0);
    const created = approved.requests.find((r) => new URL(r.url).pathname === '/v1/resources');
    expect(JSON.parse(created.body)).toMatchObject({
      kind: 'compute.instance',
      spec: { hostname: 'host' },
      placement: { mode: 'auto', sort: 'price', requirements: JSON.parse(requirements) },
    });
    expect(JSON.parse(created.body).spec.providerKey).toBeUndefined();
  });
  it('exposes search_placements and requests approval for MCP auto-create', () => {
    const search = mcpCall('search_placements', {
      requirements: JSON.parse(requirements),
      sort: 'performance',
    });
    expect(search.result.candidates).toHaveLength(1);
    const create = mcpCall(
      'create_server',
      {
        auto: true,
        requirements: JSON.parse(requirements),
        hostname: 'host',
        no_ssh_key: true,
      },
      ['--allow-write', '--allow-agent-confirm'],
    );
    expect(create.result.status).toBe('approval_required');
    expect(create.requests.some((r) => new URL(r.url).pathname === '/v1/resources')).toBe(false);
  });
});

it('binds MCP automatic native-price approval to the quoted increment and full candidate terms', () => {
  const args = {
    auto: true,
    requirements: { imageFamily: 'debian-12' },
    hostname: 'host',
    no_ssh_key: true,
  };
  const flags = ['--allow-write', '--allow-agent-confirm'];
  const preview = mcpCall('create_server', args, flags, 'auto-native');
  expect(preview.result.status).toBe('approval_required');
  expect(preview.result.quote.billingModePrice.mode).toBe('per_minute');
  const approved = mcpCall(
    'create_server',
    {
      ...args,
      approved_price_micros: preview.result.quote.billingModePrice.amountMicros,
      approved_quote_fingerprint: preview.result.quote_fingerprint,
    },
    flags,
    'auto-native',
  );
  expect(approved.result).toMatchObject({ status: 'accepted', resourceId: 'r' });
  const body = JSON.parse(
    approved.requests.find((r) => new URL(r.url).pathname === '/v1/resources')!.body,
  );
  expect(body.placement.mode).toBe('auto');
  expect(body.commercialAcceptance).toEqual(preview.result.quote.commercialAcceptance);
});
