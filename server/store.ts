import { isDeepStrictEqual } from 'node:util';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import YAML from 'yaml';
import {
  AgentConfig,
  AppSettings,
  DatabaseSchema,
  ActivityLogEntry,
  Preset,
} from './types.js';
import { BUILTIN_AGENTS, expandHomePath } from './agentRegistry.js';
import { resolveSeedDirectory } from './envConfig.js';

const DEFAULT_BASE_DIR = process.env.SKILLS_MANAGER_BASE_DIR?.trim()
  ? expandHomePath(process.env.SKILLS_MANAGER_BASE_DIR.trim())
  : path.join(os.homedir(), '.skills-manager');
const BOOTSTRAP_CONFIG_PATH = path.join(DEFAULT_BASE_DIR, 'repo-config.json');

const IGNORED_DIRS = new Set([
  '.git',
  'node_modules',
  '__pycache__',
  '.venv',
  'venv',
  '.DS_Store',
]);

const IGNORED_EXTENSIONS = new Set(['.pyc', '.pyo']);

const RESERVED_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function isReservedKey(key: string): boolean {
  return RESERVED_KEYS.has(key);
}

function isInsideDirectory(rootDir: string, candidatePath: string): boolean {
  const resolvedRoot = path.resolve(rootDir);
  const resolvedTarget = path.resolve(candidatePath);
  const rel = path.relative(resolvedRoot, resolvedTarget);
  return rel === '' || (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel));
}

export function validateUserManagedPath(
  rawPath: string,
  options?: { mcpConfigFile?: boolean }
): string {
  const trimmed = typeof rawPath === 'string' ? rawPath.trim() : '';
  if (!trimmed || trimmed.includes('\0')) {
    throw new Error('無效的路徑格式');
  }
  const resolved = expandHomePath(trimmed);
  const allowedRoots = [os.homedir()];
  if (process.env.VITEST === 'true') {
    allowedRoots.push(os.tmpdir());
  }
  if (!allowedRoots.some((root) => isInsideDirectory(root, resolved))) {
    throw new Error(`自訂路徑必須位於使用者家目錄 (${os.homedir()}) 內：${trimmed}`);
  }
  if (options?.mcpConfigFile) {
    const lower = resolved.toLowerCase();
    if (!lower.endsWith('.json') && !lower.endsWith('.toml')) {
      throw new Error(`MCP 設定檔路徑必須以 .json 或 .toml 結尾：${trimmed}`);
    }
  }
  return trimmed;
}

export function getConfiguredBaseDir(): string {
  try {
    if (fs.existsSync(BOOTSTRAP_CONFIG_PATH)) {
      const raw = JSON.parse(fs.readFileSync(BOOTSTRAP_CONFIG_PATH, 'utf-8'));
      if (raw && typeof raw.centralRepoPath === 'string' && raw.centralRepoPath.trim()) {
        return expandHomePath(raw.centralRepoPath.trim());
      }
    }
  } catch {
    // Fallback to default
  }
  return DEFAULT_BASE_DIR;
}

export function saveConfiguredBaseDir(newBaseDir: string): void {
  fs.mkdirSync(DEFAULT_BASE_DIR, { recursive: true });
  fs.writeFileSync(
    BOOTSTRAP_CONFIG_PATH,
    JSON.stringify({ centralRepoPath: newBaseDir }, null, 2),
    'utf-8'
  );
}

// Serialize the read/compare/rename cycle across CLI and HTTP processes.
// Keep the critical section synchronous and never remove another writer's lock.
function withWriteLock<T>(dbPath: string, write: () => T): T {
  const lock = dbPath + '.lock';
  const deadline = Date.now() + 1000;
  const delay = new Int32Array(new SharedArrayBuffer(4));
  for (;;) {
    try {
      fs.mkdirSync(lock, { mode: 0o700 });
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      if (Date.now() >= deadline) throw new Error(`中央資料庫忙碌，請稍後再試：${lock}`, { cause: error });
      Atomics.wait(delay, 0, 0, 10);
    }
  }
  try {
    return write();
  } finally {
    fs.rmdirSync(lock);
  }
}

function mergeChanges(base: DatabaseSchema, local: DatabaseSchema, disk: DatabaseSchema): DatabaseSchema {
  const merged = structuredClone(disk);
  // Independent settings and records can merge. Treat each record and the
  // ordered list of presets as indivisible to avoid inventing mixed versions.
  function apply(before: object, after: object, target: object) {
    const original = before as Record<string, unknown>;
    const changes = after as Record<string, unknown>;
    const current = target as Record<string, unknown>;
    for (const key of new Set([...Object.keys(original), ...Object.keys(changes)])) {
      if (isDeepStrictEqual(original[key], changes[key])) continue;
      if (isReservedKey(key) || (!isDeepStrictEqual(current[key], original[key]) &&
          !isDeepStrictEqual(current[key], changes[key]))) {
        throw new Error('中央資料庫有衝突，已保留磁碟版本，請重新載入後再試');
      }
      if (Object.hasOwn(changes, key)) current[key] = changes[key];
      else delete current[key];
    }
  }
  for (const key of ['settings', 'agents', 'skills', 'subagents', 'mcpServers'] as const) {
    apply(base[key], local[key], merged[key]);
  }
  const ordered = { presets: merged.presets };
  apply({ presets: base.presets }, { presets: local.presets }, ordered);
  merged.presets = ordered.presets;
  const known = new Set([...base.activityLogs, ...disk.activityLogs].map(entry => entry.id));
  merged.activityLogs = [...local.activityLogs.filter(entry => !known.has(entry.id)), ...disk.activityLogs].slice(0, 250);
  return merged;
}

export class LocalStore {
  private baseline: string;
  private dbPath: string;
  private data: DatabaseSchema;

  constructor(baseDir = getConfiguredBaseDir()) {
    fs.mkdirSync(baseDir, { recursive: true });
    fs.mkdirSync(path.join(baseDir, 'skills'), { recursive: true });
    fs.mkdirSync(path.join(baseDir, 'agents'), { recursive: true });
    fs.mkdirSync(path.join(baseDir, 'backups'), { recursive: true });
    this.dbPath = path.join(baseDir, 'db.json');
    let isFirstInit = false;
    this.data = withWriteLock(this.dbPath, () => {
      isFirstInit = !fs.existsSync(this.dbPath);
      return this.loadOrCreateDefault(baseDir);
    });
    this.baseline = JSON.stringify(this.data);
    if (isFirstInit) {
      this.ensureSeedSkill();
      this.ensureSeedSubagents();
      this.ensureSeedMcpServers();
    } else {
      // Only incrementally seed newly added MCP configs (e.g. gitlab.json) if mcpServers doesn't have them yet
      this.ensureSeedMcpServers(false);
    }
  }

  private loadOrCreateDefault(baseDir: string): DatabaseSchema {
    const defaultAgents: DatabaseSchema['agents'] = {};
    for (const agent of BUILTIN_AGENTS) {
      defaultAgents[agent.key] = {
        enabled: agent.enabled,
      };
    }

    const defaultSettings: AppSettings = {
      centralRepoPath: baseDir,
      syncMode: 'symlink',
      language: 'zh-TW',
      theme: 'dark',
      textSize: 'md',
      trayEnabled: true,
      minimizeToTrayOnClose: true,
      openBrowserOnStart: false,
      port: 3847,
      agentOrder: BUILTIN_AGENTS.map((a) => a.key),
    };

    const defaultPresets: Preset[] = [
      {
        id: 'preset-default',
        name: '日常全棧開發 (Default)',
        description: '預設啟用的核心 AI 輔助開發技能組合',
        icon: 'Layers',
        skillIds: ['code-review-pro', 'offline-architecture-guide'],
        active: true,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
    ];

    const fallback: DatabaseSchema = {
      version: 3,
      settings: defaultSettings,
      agents: defaultAgents,
      skills: {},
      subagents: {},
      mcpServers: {},
      presets: defaultPresets,
      activityLogs: [],
    };

    if (!fs.existsSync(this.dbPath)) {
      this.saveRaw(fallback);
      return fallback;
    }

    try {
      const parsed = JSON.parse(fs.readFileSync(this.dbPath, 'utf-8')) as Partial<DatabaseSchema>;
      const builtinKeys = new Set(BUILTIN_AGENTS.map((a) => a.key));
      const cleanedAgents: DatabaseSchema['agents'] = { ...defaultAgents };

      if (parsed.agents) {
        for (const [k, v] of Object.entries(parsed.agents)) {
          if (builtinKeys.has(k) || v?.isCustom) {
            if (k === 'codex' && v?.customGlobalPath && v.customGlobalPath.includes('.codex/skills')) {
              delete v.customGlobalPath;
            }
            cleanedAgents[k] = v;
          }
        }
      }

      const validOrder = (parsed.settings?.agentOrder || []).filter(
        (k) => builtinKeys.has(k) || cleanedAgents[k]?.isCustom
      );
      for (const bKey of builtinKeys) {
        if (!validOrder.includes(bKey)) validOrder.push(bKey);
      }

      const merged: DatabaseSchema = {
        version: 3,
        settings: {
          ...defaultSettings,
          ...(parsed.settings || {}),
          centralRepoPath: baseDir,
          agentOrder: validOrder,
        },
        agents: cleanedAgents,
        skills: parsed.skills || {},
        subagents: parsed.subagents || {},
        mcpServers: parsed.mcpServers || {},
        presets: Array.isArray(parsed.presets) && parsed.presets.length > 0 ? parsed.presets : defaultPresets,
        activityLogs: Array.isArray(parsed.activityLogs) ? parsed.activityLogs : [],
      };
      this.saveRaw(merged);
      return merged;
    } catch (error) {
      throw new Error(`無法讀取中央資料庫，請先檢查或還原檔案：${this.dbPath}`, { cause: error });
    }
  }

  public syncProjectSeeds(overwrite = false): {
    addedSkills: number;
    addedSubagents: number;
    addedMcp: number;
  } {
    const addedSkills = this.ensureSeedSkill(overwrite);
    const addedSubagents = this.ensureSeedSubagents(overwrite);
    const addedMcp = this.ensureSeedMcpServers(overwrite);
    if (addedSkills > 0 || addedSubagents > 0 || addedMcp > 0) {
      this.addActivityLog(
        'settings',
        `已從專案範例資料夾 (./skills, ./agents, ./mcp) 同步載入：新增 ${addedSkills} 個技能、${addedSubagents} 個 Agent、${addedMcp} 個 MCP`
      );
    }
    return { addedSkills, addedSubagents, addedMcp };
  }

  private ensureSeedSkill(overwrite = false): number {
    const skillsDir = this.getSkillsDir();
    fs.mkdirSync(skillsDir, { recursive: true });

    const now = new Date().toISOString();
    const seedSkillsDir = resolveSeedDirectory('SKILLS_SEED_DIR', './skills');
    let added = 0;

    if (fs.existsSync(seedSkillsDir)) {
      for (const entry of fs.readdirSync(seedSkillsDir, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
        const srcDir = path.join(seedSkillsDir, entry.name);
        const destDir = path.join(skillsDir, entry.name);
        if (fs.existsSync(destDir) && !overwrite) {
          if (!this.data.skills[entry.name]) {
            const meta = parseSkillMarkdownMeta(destDir);
            this.data.skills[entry.name] = {
              id: entry.name,
              name: meta.name || entry.name,
              description: meta.description,
              sourceType: 'manual',
              sourceLabel: '專案 skills/ 範例技能',
              tags: ['example', 'skill'],
              createdAt: now,
              updatedAt: now,
            };
            added += 1;
          }
          continue;
        }
        fs.cpSync(srcDir, destDir, { recursive: true });
        const meta = parseSkillMarkdownMeta(destDir);
        this.data.skills[entry.name] = {
          id: entry.name,
          name: meta.name || entry.name,
          description: meta.description,
          sourceType: 'manual',
          sourceLabel: '專案 skills/ 範例技能',
          tags: ['example', 'skill'],
          createdAt: this.data.skills[entry.name]?.createdAt || now,
          updatedAt: now,
        };
        added += 1;
      }
      if (added > 0) this.save();
    }
    return added;
  }

  private ensureSeedSubagents(overwrite = false): number {
    const agentsDir = this.getSubagentsDir();
    fs.mkdirSync(agentsDir, { recursive: true });

    const now = new Date().toISOString();
    const seedAgentsDir = resolveSeedDirectory('AGENTS_SEED_DIR', './agents');
    let added = 0;

    if (fs.existsSync(seedAgentsDir)) {
      for (const entry of fs.readdirSync(seedAgentsDir, { withFileTypes: true })) {
        if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
        const id = entry.name.replace(/\.md$/i, '');
        const srcFile = path.join(seedAgentsDir, entry.name);
        const destFile = path.join(agentsDir, entry.name);
        if (fs.existsSync(destFile) && !overwrite) {
          if (!this.data.subagents[id]) {
            const content = fs.readFileSync(destFile, 'utf-8');
            this.registerSeedSubagentMeta(id, entry.name, content, now);
            added += 1;
          }
          continue;
        }
        fs.copyFileSync(srcFile, destFile);
        const content = fs.readFileSync(destFile, 'utf-8');
        this.registerSeedSubagentMeta(id, entry.name, content, now);
        added += 1;
      }
      if (added > 0) this.save();
    }
    return added;
  }

  private registerSeedSubagentMeta(id: string, fileName: string, content: string, now: string): void {
    let name = id;
    let description = '內建範例 AI Subagent';
    let tools: string[] = ['Read', 'Grep', 'Glob'];
    let tags: string[] = ['subagent'];

    const fmMatch = content.match(/^---\r?\n([\s\S]*?)\r?\n---/);
    if (fmMatch) {
      try {
        const parsed = YAML.parse(fmMatch[1]) as Record<string, any>;
        if (typeof parsed?.name === 'string') name = parsed.name;
        if (typeof parsed?.description === 'string') description = parsed.description;
        if (Array.isArray(parsed?.tools)) tools = parsed.tools.map(String);
        if (Array.isArray(parsed?.tags)) tags = parsed.tags.map(String);
      } catch {
        // Fallback to defaults
      }
    }

    this.data.subagents[id] = {
      id,
      name,
      description,
      tools,
      fileName,
      sourceType: 'manual',
      sourceLabel: '專案 agents/ 範例代理',
      tags,
      createdAt: this.data.subagents[id]?.createdAt || now,
      updatedAt: now,
    };
  }

  private ensureSeedMcpServers(overwrite = false): number {
    const now = new Date().toISOString();
    const seedMcpDir = resolveSeedDirectory('MCP_SEED_DIR', './mcp');
    let added = 0;

    const expandEnvAndHome = (val: string): string => {
      const withEnv = val.replace(/\$\{([A-Za-z0-9_]+)\}/g, (_, k) => process.env[k] || '');
      if (withEnv === '~' || withEnv.startsWith('~/')) {
        return expandHomePath(withEnv);
      }
      return withEnv;
    };

    if (fs.existsSync(seedMcpDir)) {
      for (const entry of fs.readdirSync(seedMcpDir, { withFileTypes: true })) {
        if (
          !entry.isFile() ||
          !entry.name.endsWith('.json') ||
          entry.name.endsWith('.example.json')
        ) {
          continue;
        }
        try {
          const raw = JSON.parse(
            fs.readFileSync(path.join(seedMcpDir, entry.name), 'utf-8')
          );
          if (!raw || typeof raw !== 'object' || !raw.id) continue;
          const id = String(raw.id);
          if (this.data.mcpServers[id] && !overwrite) continue;

          const args = Array.isArray(raw.args)
            ? raw.args.map((a: any) => expandEnvAndHome(String(a)))
            : [];
          const envObj: Record<string, string> = {};
          if (raw.env && typeof raw.env === 'object') {
            for (const [k, v] of Object.entries(raw.env)) {
              envObj[k] = expandEnvAndHome(String(v ?? ''));
            }
          }
          this.data.mcpServers[id] = {
            id,
            name: String(raw.name || id),
            description: String(raw.description || ''),
            transport: raw.transport === 'sse' || raw.transport === 'http' ? raw.transport : 'stdio',
            command: String(raw.command || 'npx'),
            args,
            env: envObj,
            url: typeof raw.url === 'string' ? raw.url : undefined,
            tags: Array.isArray(raw.tags) ? raw.tags.map(String) : ['mcp'],
            createdAt: this.data.mcpServers[id]?.createdAt || now,
            updatedAt: now,
          };
          added += 1;
        } catch {
          // Skip invalid seed JSON
        }
      }
      if (added > 0) this.save();
    }
    return added;
  }

  private saveRaw(schema: DatabaseSchema, target = this.dbPath): void {
    const tmpPath = `${target}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    try {
      fs.writeFileSync(tmpPath, JSON.stringify(schema, null, 2), { encoding: 'utf-8', mode: 0o600 });
      fs.renameSync(tmpPath, target);
    } catch (err) {
      try {
        if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
      } catch {
        // Ignore cleanup failure
      }
      throw err;
    }
    if (process.platform !== 'win32') {
      try {
        fs.chmodSync(target, 0o600);
      } catch {
        // Ignore chmod failure on unsupported filesystems
      }
    }
  }

  public save(): void {
    const before: DatabaseSchema = JSON.parse(this.baseline);
    let latest = before;
    try {
      withWriteLock(this.dbPath, () => {
        const raw = fs.readFileSync(this.dbPath, 'utf-8');
        const disk: DatabaseSchema = JSON.parse(raw);
        if (disk.version !== before.version || !disk.settings || !Array.isArray(disk.activityLogs)) {
          throw new Error('中央資料庫格式已變更，請重新載入');
        }
        latest = disk;
        const local = JSON.stringify(this.data);
        if (JSON.stringify(disk) !== this.baseline) {
          Object.assign(this.data, mergeChanges(before, JSON.parse(local), disk));
        }
        this.saveRaw(this.data);
        this.baseline = JSON.stringify(this.data);
      });
    } catch (error) {
      // Do not let a failed edit leak into the next successful save.
      this.data = latest;
      this.baseline = JSON.stringify(latest);
      throw error;
    }
  }

  public getBaseDir(): string {
    return this.data.settings.centralRepoPath;
  }

  public getSkillsDir(): string {
    return path.join(this.getBaseDir(), 'skills');
  }

  public getSubagentsDir(): string {
    return path.join(this.getBaseDir(), 'agents');
  }

  public getBackupsDir(): string {
    return path.join(this.getBaseDir(), 'backups');
  }

  public getDb(): DatabaseSchema {
    return this.data;
  }

  public getSettings(): AppSettings {
    return this.data.settings;
  }

  public updateSettings(partial: Partial<AppSettings>): AppSettings {
    if (!partial || typeof partial !== 'object' || Array.isArray(partial)) {
      throw new Error('無效的設定資料格式');
    }
    const next: Partial<AppSettings> = {};

    if (typeof partial.centralRepoPath === 'string' && partial.centralRepoPath.trim()) {
      const validated = validateUserManagedPath(partial.centralRepoPath);
      const resolved = expandHomePath(validated);
      if (resolved !== this.data.settings.centralRepoPath) {
        this.migrateCentralRepo(resolved);
      }
      next.centralRepoPath = resolved;
    }
    if (partial.syncMode === 'symlink' || partial.syncMode === 'copy') {
      next.syncMode = partial.syncMode;
    }
    if (partial.language === 'zh-TW' || partial.language === 'en') {
      next.language = partial.language;
    }
    if (partial.theme === 'dark' || partial.theme === 'light') {
      next.theme = partial.theme;
    }
    if (partial.textSize === 'sm' || partial.textSize === 'md' || partial.textSize === 'lg') {
      next.textSize = partial.textSize;
    }
    if (typeof partial.trayEnabled === 'boolean') {
      next.trayEnabled = partial.trayEnabled;
    }
    if (typeof partial.minimizeToTrayOnClose === 'boolean') {
      next.minimizeToTrayOnClose = partial.minimizeToTrayOnClose;
    }
    if (typeof partial.openBrowserOnStart === 'boolean') {
      next.openBrowserOnStart = partial.openBrowserOnStart;
    }
    if (typeof partial.port === 'number' && Number.isInteger(partial.port) && partial.port >= 1024 && partial.port <= 65535) {
      next.port = partial.port;
    }
    if (Array.isArray(partial.agentOrder)) {
      next.agentOrder = partial.agentOrder
        .filter((k): k is string => typeof k === 'string' && !isReservedKey(k));
    }

    this.data.settings = { ...this.data.settings, ...next };
    this.save();
    return this.data.settings;
  }

  private migrateCentralRepo(newBaseDir: string): void {
    const oldBaseDir = this.data.settings.centralRepoPath;
    if (path.resolve(oldBaseDir) === path.resolve(newBaseDir)) return;
    if (path.resolve(newBaseDir).startsWith(path.resolve(oldBaseDir) + path.sep)) {
      throw new Error('新的儲存庫路徑不可位於目前的儲存庫資料夾內部');
    }
    fs.mkdirSync(newBaseDir, { recursive: true });
    const target = path.join(newBaseDir, 'db.json');
    withWriteLock(this.dbPath, () => {
      const disk = JSON.parse(fs.readFileSync(this.dbPath, 'utf-8'));
      if (JSON.stringify(disk) !== this.baseline) {
        throw new Error('中央資料庫已變更，請重新載入後再搬移');
      }
      withWriteLock(target, () => {
        if (fs.existsSync(target)) throw new Error('目標已有中央資料庫，請選擇空目錄');
        for (const sub of ['skills', 'agents', 'backups']) {
          fs.mkdirSync(path.join(newBaseDir, sub), { recursive: true });
          const oldSub = path.join(oldBaseDir, sub);
          const newSub = path.join(newBaseDir, sub);
          if (fs.existsSync(oldSub)) {
            for (const entry of fs.readdirSync(oldSub)) {
              const src = path.join(oldSub, entry);
              const dest = path.join(newSub, entry);
              if (!fs.existsSync(dest)) {
                fs.cpSync(src, dest, { recursive: true, verbatimSymlinks: true });
              }
            }
          }
        }

        const moved = structuredClone(this.data);
        moved.settings.centralRepoPath = newBaseDir;
        this.saveRaw(moved, target);
        saveConfiguredBaseDir(newBaseDir);
        this.dbPath = target;
        this.data = moved;
        this.baseline = JSON.stringify(moved);
      });
    });
  }

  public getAllAgents(): AgentConfig[] {
    const result: AgentConfig[] = [];
    const seen = new Set<string>();

    for (const builtin of BUILTIN_AGENTS) {
      const override = this.data.agents[builtin.key];
      result.push({
        ...builtin,
        enabled: override ? override.enabled : builtin.enabled,
        customGlobalPath: override?.customGlobalPath,
        customAgentGlobalPath: override?.customAgentGlobalPath,
        customMcpGlobalPath: override?.customMcpGlobalPath,
      });
      seen.add(builtin.key);
    }

    for (const [key, cfg] of Object.entries(this.data.agents)) {
      if (!seen.has(key) && cfg.isCustom && cfg.defaultGlobalPath) {
        result.push({
          key,
          name: cfg.name || key,
          category: 'custom',
          defaultGlobalPath: cfg.defaultGlobalPath,
          globalPaths: cfg.globalPaths || [cfg.customGlobalPath || cfg.defaultGlobalPath],
          projectPaths: cfg.projectPaths || ['.agents/skills/'],
          customGlobalPath: cfg.customGlobalPath,
          defaultAgentGlobalPath: cfg.defaultAgentGlobalPath || cfg.defaultGlobalPath.replace(/skills\/?$/, 'agents'),
          agentGlobalPaths: cfg.agentGlobalPaths || [cfg.defaultAgentGlobalPath || '~/.agents/agents/'],
          agentProjectPaths: cfg.agentProjectPaths || ['.agents/agents/'],
          customAgentGlobalPath: cfg.customAgentGlobalPath,
          defaultMcpGlobalPath: cfg.defaultMcpGlobalPath || '~/.mcp.json',
          mcpGlobalPaths: cfg.mcpGlobalPaths || [cfg.defaultMcpGlobalPath || '~/.mcp.json'],
          mcpProjectPaths: cfg.mcpProjectPaths || ['.mcp.json'],
          customMcpGlobalPath: cfg.customMcpGlobalPath,
          mcpFormat: cfg.mcpFormat || 'json-mcpServers',
          enabled: cfg.enabled,
          icon: cfg.icon || 'FolderCog',
          color: cfg.color || '#14B8A6',
          isCustom: true,
        });
      }
    }

    const orderMap = new Map<string, number>();
    this.data.settings.agentOrder.forEach((k, idx) => orderMap.set(k, idx));
    result.sort((a, b) => {
      const ia = orderMap.has(a.key) ? orderMap.get(a.key)! : 999;
      const ib = orderMap.has(b.key) ? orderMap.get(b.key)! : 999;
      return ia - ib;
    });

    return result;
  }

  public updateAgent(
    key: string,
    updates: {
      enabled?: boolean;
      customGlobalPath?: string;
      customAgentGlobalPath?: string;
      customMcpGlobalPath?: string;
      name?: string;
    }
  ): AgentConfig[] {
    if (typeof key !== 'string' || !key.trim() || isReservedKey(key)) {
      throw new Error(`無效的 AI 工具識別碼：${String(key)}`);
    }
    if (!updates || typeof updates !== 'object' || Array.isArray(updates)) {
      throw new Error('無效的 AI 工具更新資料');
    }

    const existing = Object.prototype.hasOwnProperty.call(this.data.agents, key)
      ? this.data.agents[key]
      : { enabled: false };
    const next = { ...existing };

    if (typeof updates.enabled === 'boolean') {
      next.enabled = updates.enabled;
    }
    if (typeof updates.name === 'string' && updates.name.trim()) {
      next.name = updates.name.trim();
    }
    if (typeof updates.customGlobalPath === 'string') {
      if (updates.customGlobalPath.trim()) {
        next.customGlobalPath = validateUserManagedPath(updates.customGlobalPath);
      } else {
        delete next.customGlobalPath;
      }
    }
    if (typeof updates.customAgentGlobalPath === 'string') {
      if (updates.customAgentGlobalPath.trim()) {
        next.customAgentGlobalPath = validateUserManagedPath(updates.customAgentGlobalPath);
      } else {
        delete next.customAgentGlobalPath;
      }
    }
    if (typeof updates.customMcpGlobalPath === 'string') {
      if (updates.customMcpGlobalPath.trim()) {
        next.customMcpGlobalPath = validateUserManagedPath(updates.customMcpGlobalPath, {
          mcpConfigFile: true,
        });
      } else {
        delete next.customMcpGlobalPath;
      }
    }

    this.data.agents[key] = next;
    this.save();
    return this.getAllAgents();
  }

  public addCustomAgent(input: {
    name: string;
    globalPath: string;
    projectPath?: string;
    agentGlobalPath?: string;
    mcpGlobalPath?: string;
    color?: string;
  }): AgentConfig[] {
    if (!input.name?.trim() || !input.globalPath?.trim()) {
      throw new Error('請填寫工具名稱與個人／全域層級路徑');
    }
    const baseSlug = input.name
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '_')
      .replace(/^_+|_+$/g, '') || `agent_${Date.now()}`;
    let key =
      BUILTIN_AGENTS.some((b) => b.key === baseSlug) || isReservedKey(baseSlug)
        ? `custom_${baseSlug}`
        : baseSlug;
    if (Object.prototype.hasOwnProperty.call(this.data.agents, key)) {
      key = `${key}_${Date.now().toString(36).slice(-4)}`;
    }

    const globalPaths = input.globalPath
      .split(/[、,]/)
      .map((s) => s.trim())
      .filter(Boolean)
      .map((p) => validateUserManagedPath(p));
    const primaryGlobal = globalPaths[0] || validateUserManagedPath(input.globalPath);

    const projectPaths = input.projectPath
      ? input.projectPath
          .split(/[、,]/)
          .map((s) => s.trim())
          .filter(Boolean)
      : ['.agents/skills/'];

    const defaultAgentPath = validateUserManagedPath(
      input.agentGlobalPath?.trim() || primaryGlobal.replace(/skills\/?$/, 'agents')
    );
    const defaultMcpPath = validateUserManagedPath(
      input.mcpGlobalPath?.trim() || primaryGlobal.replace(/skills\/?$/, 'mcp-config.json'),
      { mcpConfigFile: true }
    );

    this.data.agents[key] = {
      enabled: true,
      isCustom: true,
      name: input.name.trim(),
      defaultGlobalPath: primaryGlobal,
      globalPaths,
      projectPaths,
      defaultAgentGlobalPath: defaultAgentPath,
      agentGlobalPaths: [defaultAgentPath],
      agentProjectPaths: ['.agents/agents/'],
      defaultMcpGlobalPath: defaultMcpPath,
      mcpGlobalPaths: [defaultMcpPath],
      mcpProjectPaths: ['.mcp.json'],
      mcpFormat: defaultMcpPath.endsWith('.toml') ? 'toml-codex' : 'json-mcpServers',
      color: input.color || '#14B8A6',
      icon: 'FolderCog',
    };
    if (!this.data.settings.agentOrder.includes(key)) {
      this.data.settings.agentOrder.push(key);
    }
    this.addActivityLog('settings', `已新增自訂 AI 工具「${input.name.trim()}」`, undefined, true);
    this.save();
    return this.getAllAgents();
  }

  public removeCustomAgent(key: string): AgentConfig[] {
    if (this.data.agents[key]?.isCustom) {
      delete this.data.agents[key];
      this.data.settings.agentOrder = this.data.settings.agentOrder.filter((k) => k !== key);
      this.save();
    }
    return this.getAllAgents();
  }

  public addActivityLog(
    action: ActivityLogEntry['action'],
    summary: string,
    details?: string,
    skipSave = false
  ): void {
    const entry: ActivityLogEntry = {
      id: `log_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      timestamp: new Date().toISOString(),
      action,
      summary,
      details,
    };
    this.data.activityLogs.unshift(entry);
    if (this.data.activityLogs.length > 250) {
      this.data.activityLogs = this.data.activityLogs.slice(0, 250);
    }
    if (!skipSave) {
      this.save();
    }
  }
}

// ==================== High-Performance In-Memory Cache ====================
interface CachedSkillMetaAndStats {
  signature: string;
  meta: { name: string; description: string; body: string };
  stats: { contentHash: string; fileCount: number; totalBytes: number };
}

const skillDirCache = new Map<string, CachedSkillMetaAndStats>();

export function invalidateSkillCache(dirPath?: string): void {
  if (!dirPath) {
    skillDirCache.clear();
  } else {
    skillDirCache.delete(path.resolve(dirPath));
  }
}

function getQuickDirectorySignature(dirPath: string): string {
  try {
    const dirStat = fs.statSync(dirPath);
    let mdMtime = 0;
    let mdSize = 0;
    const mdPath = path.join(dirPath, 'SKILL.md');
    if (fs.existsSync(mdPath)) {
      const ms = fs.statSync(mdPath);
      mdMtime = ms.mtimeMs;
      mdSize = ms.size;
    }
    return `${dirStat.mtimeMs}:${mdMtime}:${mdSize}`;
  } catch {
    return '';
  }
}

export function parseSkillMarkdownMeta(skillDirPath: string): {
  name: string;
  description: string;
  body: string;
} {
  const abs = path.resolve(skillDirPath);
  const sig = getQuickDirectorySignature(abs);
  const cached = skillDirCache.get(abs);
  if (cached && sig && cached.signature === sig) {
    return cached.meta;
  }

  const defaultName = path.basename(skillDirPath);
  const candidates = ['SKILL.md', 'skill.md', 'README.md', 'readme.md'];

  for (const filename of candidates) {
    const filePath = path.join(skillDirPath, filename);
    if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
      const content = fs.readFileSync(filePath, 'utf-8');
      const fmMatch = content.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
      if (fmMatch) {
        try {
          const parsed = YAML.parse(fmMatch[1]) as Record<string, unknown>;
          return {
            name: typeof parsed?.name === 'string' && parsed.name.trim() ? parsed.name.trim() : defaultName,
            description:
              typeof parsed?.description === 'string' && parsed.description.trim()
                ? parsed.description.trim()
                : extractFirstParagraph(fmMatch[2]),
            body: fmMatch[2],
          };
        } catch {
          // Fallback
        }
      }
      return {
        name: defaultName,
        description: extractFirstParagraph(content),
        body: content,
      };
    }
  }

  return {
    name: defaultName,
    description: '本機技能套件 (尚無 SKILL.md 描述)',
    body: '',
  };
}

function extractFirstParagraph(markdown: string): string {
  const lines = markdown
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith('#') && !l.startsWith('---'));
  if (lines.length === 0) return '本機 AI 模組';
  const first = lines[0].replace(/^[>*-]+\s*/, '');
  return first.length > 160 ? first.slice(0, 157) + '...' : first;
}

export function computeSkillDirectoryStats(dirPath: string): {
  contentHash: string;
  fileCount: number;
  totalBytes: number;
} {
  const hash = crypto.createHash('sha256');
  let fileCount = 0;
  let totalBytes = 0;

  function walk(currentDir: string, relPrefix: string) {
    if (!fs.existsSync(currentDir)) return;
    const entries = fs.readdirSync(currentDir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      if (IGNORED_DIRS.has(entry.name) || entry.name === '.skills-manager-owned.json') continue;
      const ext = path.extname(entry.name).toLowerCase();
      if (IGNORED_EXTENSIONS.has(ext)) continue;

      const fullPath = path.join(currentDir, entry.name);
      const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;

      let stat: fs.Stats;
      try {
        stat = fs.lstatSync(fullPath);
      } catch {
        continue;
      }

      if (stat.isSymbolicLink()) {
        continue;
      }

      if (stat.isDirectory()) {
        walk(fullPath, relPath);
      } else if (stat.isFile()) {
        fileCount += 1;
        totalBytes += stat.size;
        hash.update(`FILE:${relPath}:${stat.size}\n`);
        hash.update(fs.readFileSync(fullPath));
      }
    }
  }

  walk(dirPath, '');
  const stats = {
    contentHash: hash.digest('hex').slice(0, 16),
    fileCount,
    totalBytes,
  };

  return stats;
}

/** Hash every entry that a recursive removal would delete, except our own marker. */
export function computeOwnedDirectoryDigest(dirPath: string): string {
  const hash = crypto.createHash('sha256');
  function walk(current: string, prefix: string): void {
    for (const entry of fs.readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (!prefix && entry.name === '.skills-manager-owned.json') continue;
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      const fullPath = path.join(current, entry.name);
      const stat = fs.lstatSync(fullPath);
      if (stat.isDirectory()) {
        hash.update(`DIR:${relative}\n`);
        walk(fullPath, relative);
      } else if (stat.isFile()) {
        hash.update(`FILE:${relative}:${stat.size}\n`);
        hash.update(fs.readFileSync(fullPath));
      } else if (stat.isSymbolicLink()) {
        hash.update(`LINK:${relative}:${fs.readlinkSync(fullPath)}\n`);
      } else {
        throw new Error(`無法驗證目標資料夾中的特殊檔案：${fullPath}`);
      }
    }
  }
  walk(dirPath, '');
  return hash.digest('hex');
}
