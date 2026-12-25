import { expect, test as base, type Page } from '@playwright/test';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const test = base.extend<{ home: string }>({
  home: async ({ page }, runTest) => {
    const home = await mkdtemp(join(tmpdir(), 'manager-ui-'));
    const probe = createServer().listen(0, '127.0.0.1');
    await once(probe, 'listening');
    const address = probe.address();
    if (!address || typeof address === 'string') throw new Error('Missing port');
    await new Promise<void>(resolve => probe.close(() => resolve()));
    const port = String(address.port);
    // Isolate all writable paths, including overrides read from the developer's .env.
    const env = {
      ...process.env, HOME: home, USERPROFILE: home, PORT: port,
      DISPLAY: '', WAYLAND_DISPLAY: '', SKILLS_MANAGER_BASE_DIR: join(home, 'store'),
      SKILLS_SEED_DIR: join(home, 'empty'), MCP_SEED_DIR: join(home, 'empty'),
      AGENTS_SEED_DIR: join(home, 'seed'),
    };
    for (const tool of ['COPILOT', 'CLAUDE', 'CODEX']) {
      for (const suffix of ['SKILLS_PATH', 'AGENTS_PATH', 'MCP_CONFIG_PATH']) {
        Object.assign(env, { [tool + '_' + suffix]: '' });
      }
    }
    await mkdir(env.AGENTS_SEED_DIR);
    await writeFile(join(env.AGENTS_SEED_DIR, 'reviewer.md'), '---\nname: reviewer\ndescription: Demo\n---\nReview.');
    const child = spawn(process.execPath, ['dist-server/server/index.js', '--no-tray'], {
      env, stdio: ['ignore', 'pipe', 'inherit'],
    });
    const exited = once(child, 'exit');
    try {
      await Promise.race([
        once(child.stdout, 'data'),
        exited.then(() => { throw new Error('Server exited before listening'); }),
      ]);
      await page.goto('http://127.0.0.1:' + port);
      await runTest(home);
    } finally {
      child.kill();
      await exited;
      await rm(home, { force: true, recursive: true });
    }
  },
});

async function confirmSuccess(page: Page, title: string) {
  await expect(page.getByText(title, { exact: true })).toBeVisible();
  await page.getByRole('button', { name: '確定 (OK)' }).click();
}

test('匯入、修改並刪除本機技能', async ({ home, page }) => {
  const source = join(home, 'demo-skill');
  await mkdir(source);
  await writeFile(join(source, 'SKILL.md'), '---\nname: demo-skill\ndescription: Demo\n---\nOriginal');
  await page.getByRole('button', { name: /匯入 Skills/ }).click();
  // Make the initial directory listing arrive after the user has typed a path.
  const listing = Promise.withResolvers<void>();
  await page.route('**/api/fs/browse', async route => {
    await listing.promise;
    await route.continue();
  });
  await page.getByRole('button', { name: /本機資料夾匯入/ }).click();
  const input = page.getByPlaceholder(/react-best-practices/);
  await input.fill(source);
  listing.resolve();
  await expect(page.getByRole('button', { name: /demo-skill.*含 SKILL.md/ })).toBeVisible();
  await expect(input).toHaveValue(source);
  await page.getByRole('button', { name: '匯入此路徑' }).click();
  await confirmSuccess(page, '本機路徑匯入成功');
  await page.getByTitle('查看與編輯此 Skill 的 SKILL.md 內容').click();
  const editor = page.locator('textarea');
  await expect(editor).toHaveValue(/Original/);
  await editor.fill((await editor.inputValue()).replace('Original', 'Updated'));
  await page.getByRole('button', { name: '儲存 SKILL.md 與標籤' }).click();
  await confirmSuccess(page, 'SKILL.md 與標籤已儲存');
  const file = join(home, 'store', 'skills', 'demo-skill', 'SKILL.md');
  expect(await readFile(file, 'utf8')).toContain('Updated');
  page.once('dialog', dialog => dialog.accept());
  await page.getByRole('button', { name: '刪除此技能' }).click();
  await confirmSuccess(page, '技能已刪除');
  expect(existsSync(file)).toBe(false);
  expect(await readFile(join(source, 'SKILL.md'), 'utf8')).toContain('Original');
});

test('拒絕無效 JSON，修正後可儲存 MCP', async ({ home, page }) => {
  await page.getByRole('button', { name: /MCP 伺服器管理/ }).click();
  await page.getByRole('button', { name: '新增 MCP Server' }).click();
  await page.getByPlaceholder('例如: sqlite-local').fill('demo-mcp');
  const save = page.getByRole('button', { name: '儲存 MCP Server' });
  await page.locator('textarea').fill('{');
  await save.click();
  await expect(page.getByText('環境變數 JSON 格式錯誤')).toBeVisible();
  await page.getByRole('button', { name: '關閉視窗' }).click();
  await page.locator('textarea').fill('{}');
  await save.click();
  await confirmSuccess(page, 'MCP 伺服器已儲存');
  expect(await readFile(join(home, 'store', 'db.json'), 'utf8')).toContain('demo-mcp');
});

test('部署與解除部署 AI Agent', async ({ home, page }) => {
  await page.getByRole('button', { name: /AI Agents 代理庫/ }).click();
  const toggle = page.getByTitle(/^Claude Code: .*reviewer.md$/);
  const file = join(home, '.claude', 'agents', 'reviewer.md');
  await toggle.click();
  await confirmSuccess(page, 'AI Agent 部署成功');
  expect(await readFile(file, 'utf8')).toContain('Review.');
  await toggle.click();
  await confirmSuccess(page, '已移除 AI Agent 部署');
  expect(existsSync(file)).toBe(false);
});
