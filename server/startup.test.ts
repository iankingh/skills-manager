import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';

// Exercise the real process handlers while the HTTP server holds the event loop open.
it.each([
  "throw new Error('tray_unrelated_failure')",
  "void Promise.reject(new Error('unhandled_failure'))",
])('terminates on a fatal error: %s', async failure => {
  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const address = probe.address();
  if (!address || typeof address === 'string') throw new Error('Missing port');
  await new Promise<void>(resolve => probe.close(() => resolve()));
  const home = mkdtempSync(join(tmpdir(), 'manager-startup-'));
  try {
    const script = `
      process.argv.push('server', '--no-tray');
      await import('./server/index.ts');
      setImmediate(() => { ${failure} });
    `;
    const result = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
      timeout: 6000, encoding: 'utf8',
      env: {
        ...process.env, HOME: home, USERPROFILE: home, PORT: String(address.port),
        SKILLS_MANAGER_BASE_DIR: join(home, 'store'), SKILLS_SEED_DIR: join(home, 'empty'),
        AGENTS_SEED_DIR: join(home, 'empty'), MCP_SEED_DIR: join(home, 'empty'),
      },
    });
    expect(result.error).toBeUndefined();
    expect(result.stdout).toContain('http://127.0.0.1:' + address.port);
    expect(result.stderr).toContain('failure');
    expect(result.status).toBe(1);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}, 10000);
