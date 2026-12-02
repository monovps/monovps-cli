import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

const dir = await mkdtemp(join(tmpdir(), 'monovps-pack-'));
try {
  const tarball = execFileSync('npm', ['pack', '--pack-destination', dir, '--silent'], {
    encoding: 'utf8',
  })
    .trim()
    .split('\n')
    .at(-1);
  execFileSync(
    'npm',
    ['install', '--ignore-scripts', '--no-audit', '--no-fund', '--prefix', dir, join(dir, tarball)],
    { stdio: 'pipe' },
  );
  const bin = resolve(dir, 'node_modules', '.bin', 'monovps');
  for (const flag of ['--version', '--help']) execFileSync(bin, [flag], { stdio: 'pipe' });
  const child = spawn(bin, ['mcp'], { stdio: ['pipe', 'pipe', 'pipe'] });
  const lines = createInterface({ input: child.stdout });
  let nextId = 0;
  const call = (method, params = {}) =>
    new Promise((resolveCall, reject) => {
      const id = ++nextId;
      const timer = setTimeout(() => reject(new Error(`MCP ${method} timed out`)), 10000);
      const onLine = (line) => {
        const message = JSON.parse(line);
        if (message.id !== id) return;
        clearTimeout(timer);
        lines.off('line', onLine);
        if (message.error) reject(new Error(JSON.stringify(message.error)));
        else resolveCall(message.result);
      };
      lines.on('line', onLine);
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  try {
    const init = await call('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'smoke', version: '1' },
    });
    if (init.serverInfo.name !== 'monovps') throw new Error('Unexpected MCP server');
    child.stdin.write(
      JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n',
    );
    const list = await call('tools/list');
    if (!list.tools.some((tool) => tool.name === 'find_servers'))
      throw new Error('Missing MCP tools');
  } finally {
    child.kill();
    lines.close();
  }
  console.log('Packed install smoke passed');
} finally {
  await rm(dir, { recursive: true, force: true });
}
