import { Menu, Tray, app, nativeImage } from 'electron';
import type { DashboardSnapshot, NexusSettings } from '../../shared/types';
import { resolveUnpackedPath } from '../core/resourcePaths';

export interface TrayCallbacks {
  onOpenDeck: () => void;
  onUpdateSettings: (patch: Partial<NexusSettings>) => void;
  onAcknowledgeAll: () => void;
  onCreateShortcut: () => void;
  onQuit: () => void;
}

export function computeTraySignature(snapshot: DashboardSnapshot): string {
  const { waiting, review, running } = snapshot.counts;
  const { settings } = snapshot;
  return [
    waiting,
    review,
    running,
    settings.hudVisible ? 1 : 0,
    settings.soundEnabled ? 1 : 0,
    settings.soundProfile,
    settings.dndEnabled ? 1 : 0,
    settings.autoLaunch ? 1 : 0,
  ].join('|');
}

export class TrayManager {
  private tray: Tray | null = null;
  private readonly callbacks: TrayCallbacks;
  private lastSignature: string | null = null;

  constructor(callbacks: TrayCallbacks) {
    this.callbacks = callbacks;
  }

  public init(initialSnapshot: DashboardSnapshot): void {
    const iconPath = resolveUnpackedPath(['icon.ico'], app.getAppPath());
    const image = nativeImage.createFromPath(iconPath);
    this.tray = new Tray(image);
    this.tray.on('click', () => this.callbacks.onOpenDeck());
    this.lastSignature = null;
    this.update(initialSnapshot);
  }

  public update(snapshot: DashboardSnapshot): void {
    if (!this.tray) {
      return;
    }
    const sig = computeTraySignature(snapshot);
    if (sig === this.lastSignature) {
      return;
    }
    this.lastSignature = sig;

    const { waiting, review, running } = snapshot.counts;
    const { settings } = snapshot;
    const isMuted = settings.dndEnabled || !settings.soundEnabled;

    this.tray.setToolTip(
      `Agent Nexus · ${waiting} 待操作 · ${review} 待看结果 · ${running} 运行中`,
    );

    const menu = Menu.buildFromTemplate([
      {
        label: `打开 AI 指挥舱 (Alt+Shift+A)`,
        click: () => this.callbacks.onOpenDeck(),
      },
      {
        label: `待你操作 (${waiting}) · 待看结果 (${review}) · 运行中 (${running})`,
        enabled: false,
      },
      { type: 'separator' },
      {
        label: '全部标为已阅',
        enabled: waiting + review > 0,
        click: () => this.callbacks.onAcknowledgeAll(),
      },
      {
        label: '显示常驻悬浮灵动岛',
        type: 'checkbox',
        checked: settings.hudVisible,
        click: (item) => this.callbacks.onUpdateSettings({ hudVisible: item.checked }),
      },
      { type: 'separator' },
      {
        label: '声音模式：人在桌前 (柔和轻音)',
        type: 'radio',
        checked: !isMuted && settings.soundProfile === 'desk',
        click: () =>
          this.callbacks.onUpdateSettings({
            soundEnabled: true,
            dndEnabled: false,
            soundProfile: 'desk',
          }),
      },
      {
        label: '声音模式：离席响亮 (Claude 闹铃)',
        type: 'radio',
        checked: !isMuted && settings.soundProfile === 'away',
        click: () =>
          this.callbacks.onUpdateSettings({
            soundEnabled: true,
            dndEnabled: false,
            soundProfile: 'away',
          }),
      },
      {
        label: '静音 / 勿扰模式',
        type: 'checkbox',
        checked: isMuted,
        click: (item) =>
          this.callbacks.onUpdateSettings({
            dndEnabled: item.checked,
            soundEnabled: item.checked ? false : true,
          }),
      },
      { type: 'separator' },
      {
        label: '开机自动启动 (隐藏至灵动岛)',
        type: 'checkbox',
        checked: settings.autoLaunch,
        click: (item) => this.callbacks.onUpdateSettings({ autoLaunch: item.checked }),
      },
      {
        label: '发送快捷方式到桌面',
        click: () => this.callbacks.onCreateShortcut(),
      },
      { type: 'separator' },
      {
        label: '退出 Agent Nexus',
        click: () => this.callbacks.onQuit(),
      },
    ]);

    this.tray.setContextMenu(menu);
  }

  public dispose(): void {
    this.tray?.destroy();
    this.tray = null;
    this.lastSignature = null;
  }
}
