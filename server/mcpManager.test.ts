import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LocalStore } from './store.js';
import { McpManager } from './mcpManager.js';

describe('MCP config changes', () => {
  let root: string;
  let store: LocalStore;
  let manager: McpManager;
  let jsonPath: string;
  let tomlPath: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'skills-mcp-test-'));
    store = new LocalStore(path.join(root, 'library'));
    jsonPath = path.join(root, 'copilot.json');
    tomlPath = path.join(root, 'codex.toml');
    store.updateAgent('github_copilot', { customMcpGlobalPath: jsonPath });
    store.updateAgent('claude_code', { customMcpGlobalPath: path.join(root, 'claude.json') });
    store.updateAgent('codex', { customMcpGlobalPath: tomlPath });
    manager = new McpManager(store);
    manager.upsertMcpServer({
      id: 'demo', name: 'Demo', description: '', transport: 'stdio', command: 'node',
      args: ['script.js'], env: { API_KEY: 'local' },
    });
  });

  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it('preserves invalid JSON config instead of replacing it', () => {
    fs.writeFileSync(jsonPath, '{ invalid');
    expect(() => manager.batchDeployMcpServers(['demo'], ['github_copilot'], true)).toThrow(/拒絕覆蓋/);
    expect(fs.readFileSync(jsonPath, 'utf-8')).toBe('{ invalid');
  });

  it('keeps unrelated JSON settings when adding one server', () => {
    fs.writeFileSync(jsonPath, JSON.stringify({ unrelated: 42, mcpServers: { existing: { command: 'x' } } }));
    manager.batchDeployMcpServers(['demo'], ['github_copilot'], true);
    const saved = JSON.parse(fs.readFileSync(jsonPath, 'utf-8'));
    expect(saved.unrelated).toBe(42);
    expect(saved.mcpServers.existing.command).toBe('x');
    expect(saved.mcpServers.demo.command).toBe('node');
  });

  it('replaces the matching TOML server and its env table only', () => {
    fs.writeFileSync(tomlPath, '[features]\nfoo = true\n\n[mcp_servers.demo]\ncommand = "old"\n\n[mcp_servers.demo.env]\nOLD = "1"\n\n[mcp_servers.other]\ncommand = "keep"\n');
    manager.batchDeployMcpServers(['demo'], ['codex'], true);
    const saved = fs.readFileSync(tomlPath, 'utf-8');
    expect(saved.match(/\[mcp_servers\.demo\]/g)).toHaveLength(1);
    expect(saved).toContain('[features]\nfoo = true');
    expect(saved).toContain('[mcp_servers.other]\ncommand = "keep"');
    expect(saved).toContain('"API_KEY" = "local"');
    expect(saved).not.toContain('OLD = "1"');
  });

  it('parses Windows paths and env sections from Codex TOML with CRLF line endings', () => {
    const crlfToml = [
      '[mcp_servers.gitlab]',
      'command = "C:\\\\Program Files\\\\nodejs\\\\npx.cmd"',
      'args = ["-y", "@modelcontextprotocol/server-gitlab"]',
      '',
      '[mcp_servers.gitlab.env]',
      '"GITLAB_PERSONAL_ACCESS_TOKEN" = "glpat-test-123"',
      '"GITLAB_API_URL" = "https://gitlab.example.com/api/v4"',
      '',
    ].join('\r\n');
    fs.writeFileSync(tomlPath, crlfToml, 'utf-8');
    const codexAgent = store.getAllAgents().find((a) => a.key === 'codex')!;
    const parsed = manager.readMcpServersFromAgentConfig(codexAgent);
    expect(parsed.gitlab).toBeDefined();
    expect(parsed.gitlab.command).toBe('C:\\Program Files\\nodejs\\npx.cmd');
    expect(parsed.gitlab.args).toEqual(['-y', '@modelcontextprotocol/server-gitlab']);
    expect(parsed.gitlab.env.GITLAB_PERSONAL_ACCESS_TOKEN).toBe('glpat-test-123');
    expect(parsed.gitlab.env.GITLAB_API_URL).toBe('https://gitlab.example.com/api/v4');
  });

  it('settles with ok=false instead of hanging when a stdio server exits with code 0 without handshake', async () => {
    manager.upsertMcpServer({
      id: 'exit-zero',
      name: 'Exit Zero',
      description: '',
      transport: 'stdio',
      command: process.execPath,
      args: ['-e', 'process.exit(0)'],
      env: {},
    });
    const result = await manager.testMcpServerConnection('exit-zero');
    expect(result.ok).toBe(false);
    expect(result.message).toContain('Exit Code 0');
  });

  it('rejects control characters and newlines in stdio args during connection test', async () => {
    manager.upsertMcpServer({
      id: 'bad-args',
      name: 'Bad Args',
      description: '',
      transport: 'stdio',
      command: process.execPath,
      args: ['-e', 'console.log(1)\nconsole.log(2)'],
      env: {},
    });
    const result = await manager.testMcpServerConnection('bad-args');
    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/控制字元|換行/);
  });

  it('sanitizes reserved prototype keys from MCP env maps', () => {
    const rawEnv = JSON.parse('{"SAFE":"1","__proto__":{"polluted":"yes"},"constructor":"bad"}');
    manager.upsertMcpServer({
      id: 'clean-env',
      name: 'Clean Env',
      description: '',
      transport: 'stdio',
      command: 'node',
      args: [],
      env: rawEnv,
    });
    const saved = store.getDb().mcpServers['clean-env'];
    expect(saved.env).toEqual({ SAFE: '1' });
    expect(Object.prototype.hasOwnProperty.call(saved.env, '__proto__')).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(saved.env, 'constructor')).toBe(false);
  });
});
