// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { api } from '../api';
import type { AppSettings } from '../types';
import { FeedbackProvider } from './FeedbackProvider';
import { SettingsView } from './SettingsView';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const settings: AppSettings = {
  centralRepoPath: '~/.skills-manager', syncMode: 'copy', language: 'zh-TW',
  theme: 'dark', textSize: 'md', trayEnabled: true, minimizeToTrayOnClose: true,
  openBrowserOnStart: false, port: 3847, agentOrder: [],
};

function showSettings() {
  const refresh = vi.fn();
  render(
    <FeedbackProvider>
      <SettingsView settings={settings} agents={[]} onOpenAddAgent={vi.fn()}
        trayStatus={{ active: false, enabledInSettings: true }} onRefresh={refresh} />
    </FeedbackProvider>
  );
  return refresh;
}

it('saves the tray preference independently of current desktop availability', async () => {
  const save = vi.spyOn(api, 'updateSettings').mockResolvedValue({
    ok: true, settings: { ...settings, trayEnabled: false },
    trayStatus: { active: false, enabledInSettings: false },
  });
  const refresh = showSettings();
  fireEvent.click(screen.getByRole('checkbox', { name: /啟用系統常駐列/ }));
  fireEvent.click(screen.getByRole('button', { name: '儲存核心設定' }));
  await screen.findByText('系統核心設定已儲存');
  expect(save).toHaveBeenCalledWith({
    centralRepoPath: settings.centralRepoPath, syncMode: 'copy', trayEnabled: false,
  });
  expect(refresh).toHaveBeenCalledOnce();
});

it('keeps the form and shows feedback after a failed save', async () => {
  vi.spyOn(api, 'updateSettings').mockRejectedValue(new Error('write failed'));
  const refresh = showSettings();
  fireEvent.click(screen.getByRole('button', { name: '儲存核心設定' }));
  await screen.findByText('儲存系統設定失敗');
  expect(refresh).not.toHaveBeenCalled();
  expect(screen.getByDisplayValue(settings.centralRepoPath)).toBeTruthy();
});
