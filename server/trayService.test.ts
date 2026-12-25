import fs from 'node:fs';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SystemTrayService } from './trayService.js';
import type { LocalStore } from './store.js';
import type { SkillManager } from './skillManager.js';
import type { ZipAndFolderService } from './zipService.js';

const desktop = vi.hoisted(() => ({
  ready: vi.fn(), onError: vi.fn(), onExit: vi.fn(), onClick: vi.fn(),
  kill: vi.fn(), process: { pid: 42, exitCode: null, kill: vi.fn() },
}));

vi.mock('systray2', () => ({
  default: { default: class { constructor() { Object.assign(this, desktop); } } },
}));

function service(trayEnabled: boolean) {
  const store = {
    getSettings: () => ({ trayEnabled }),
    getDb: () => ({ presets: [] }),
  } as unknown as LocalStore;
  return new SystemTrayService(store, {} as SkillManager, {} as ZipAndFolderService, () => '');
}

beforeEach(() => {
  vi.stubEnv('DISPLAY', ':test');
  const exists = fs.existsSync;
  vi.spyOn(fs, 'existsSync').mockImplementation(path =>
    String(path).includes('systray') ? false : exists(path)
  );
  desktop.kill.mockResolvedValue(undefined);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

it('uses the saved preference unless --tray is requested for this launch', async () => {
  const tray = service(false);
  expect(await tray.startTray()).toBe(false);
  expect(desktop.ready).not.toHaveBeenCalled();
  expect(await tray.startTray(true)).toBe(true);
  expect(desktop.onError).toHaveBeenCalledAfter(desktop.ready);
  expect(tray.getStatus()).toEqual({ active: true, enabledInSettings: false });
  tray.stopTray();
  expect(desktop.kill).toHaveBeenCalledWith(false);
  expect(tray.getStatus().active).toBe(false);
});

it('handles spawn failure locally and can restart', async () => {
  const tray = service(true);
  desktop.ready.mockRejectedValueOnce(new Error('spawn failed'));
  expect(await tray.startTray()).toBe(false);
  expect(desktop.onClick).not.toHaveBeenCalled();
  expect(await tray.startTray()).toBe(true);
  desktop.onExit.mock.calls[0][0]();
  expect(tray.getStatus().active).toBe(false);
});

it('stops a stalled child without waiting indefinitely for its menu', async () => {
  vi.useFakeTimers();
  desktop.ready.mockReturnValueOnce(new Promise(() => {}));
  const tray = service(true);
  const result = tray.startTray();
  await vi.dynamicImportSettled();
  await vi.advanceTimersByTimeAsync(10000);
  expect(await result).toBe(false);
  expect(desktop.process.kill).toHaveBeenCalledOnce();
});
