import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { LocalStore } from './store.js';

describe('LocalStore recovery boundary', () => {
  it('preserves an unreadable database instead of resetting it on startup', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'skills-store-test-'));
    const dbPath = path.join(root, 'db.json');
    try {
      fs.writeFileSync(dbPath, '{ broken data');
      expect(() => new LocalStore(root)).toThrow(/無法讀取中央資料庫/);
      expect(fs.readFileSync(dbPath, 'utf-8')).toBe('{ broken data');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('rejects reserved prototype keys and invalid custom MCP paths in updateAgent', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'skills-store-sec-'));
    try {
      const store = new LocalStore(root);
      expect(() => store.updateAgent('__proto__', { enabled: true })).toThrow(/無效/);
      expect(() => store.updateAgent('constructor', { enabled: true })).toThrow(/無效/);
      expect(() =>
        store.updateAgent('codex', { customMcpGlobalPath: path.join(root, 'not-a-config.sh') })
      ).toThrow(/\.json 或 \.toml/);
      expect(() =>
        store.updateAgent('codex', { customMcpGlobalPath: '/etc/passwd.json' })
      ).toThrow(/使用者家目錄/);

      // Mass assignment fields should be ignored
      store.updateAgent('codex', { enabled: true, isCustom: true } as any);
      expect(store.getDb().agents.codex.isCustom).toBeUndefined();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('CLI and web store coordination', () => {
  it('retains concurrent settings and both activity records across saves', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'skills-writers-'));
    try {
      const web = new LocalStore(root);
      const cli = new LocalStore(root);
      cli.updateSettings({ syncMode: 'copy' });
      cli.addActivityLog('snapshot', 'CLI backup');
      web.addActivityLog('settings', 'Web edit');
      web.updateSettings({ trayEnabled: false });
      const disk = new LocalStore(root).getDb();
      expect(disk.settings).toMatchObject({ syncMode: 'copy', trayEnabled: false });
      expect(disk.activityLogs.slice(0, 2).map(log => log.summary)).toEqual(['Web edit', 'CLI backup']);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('rejects conflicting edits and refreshes before the next save', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'skills-conflict-'));
    try {
      const first = new LocalStore(root);
      const second = new LocalStore(root);
      first.updateSettings({ port: 4100 });
      expect(() => second.updateSettings({ port: 4200 })).toThrow(/衝突/);
      expect(second.getSettings().port).toBe(4100);
      second.updateSettings({ theme: 'light' });
      expect(new LocalStore(root).getSettings()).toMatchObject({ theme: 'light', port: 4100 });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

it('refuses to overwrite a database that became unreadable between writes', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'skills-damaged-'));
  try {
    const store = new LocalStore(root);
    const file = path.join(root, 'db.json');
    fs.writeFileSync(file, '{broken');
    expect(() => store.updateSettings({ theme: 'light' })).toThrow();
    expect(fs.readFileSync(file, 'utf8')).toBe('{broken');
    expect(store.getSettings().theme).toBe('dark');
    expect(fs.existsSync(file + '.lock')).toBe(false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
