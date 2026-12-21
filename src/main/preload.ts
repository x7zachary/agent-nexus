import { contextBridge, ipcRenderer } from 'electron';
import type {
  AlertEvent,
  DashboardSnapshot,
  HookInstallStatus,
  HudDragPhase,
  NexusIpcApi,
  NexusSettings,
} from '../shared/types';

const api: NexusIpcApi = {
  getSnapshot: () => ipcRenderer.invoke('nexus:getSnapshot') as Promise<DashboardSnapshot>,

  onSnapshot: (cb: (snapshot: DashboardSnapshot) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, snapshot: DashboardSnapshot) => {
      cb(snapshot);
    };
    ipcRenderer.on('nexus:snapshot', handler);
    return () => {
      ipcRenderer.removeListener('nexus:snapshot', handler);
    };
  },

  onAlert: (cb: (alert: AlertEvent) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, alert: AlertEvent) => {
      cb(alert);
    };
    ipcRenderer.on('nexus:alert', handler);
    return () => {
      ipcRenderer.removeListener('nexus:alert', handler);
    };
  },

  acknowledgeSession: (sessionId: string) =>
    ipcRenderer.invoke('nexus:acknowledgeSession', sessionId) as Promise<void>,

  acknowledgeAll: () => ipcRenderer.invoke('nexus:acknowledgeAll') as Promise<void>,

  focusSessionWindow: (sessionId: string) =>
    ipcRenderer.invoke('nexus:focusSessionWindow', sessionId) as Promise<boolean>,

  updateSettings: (patch: Partial<NexusSettings>) =>
    ipcRenderer.invoke('nexus:updateSettings', patch) as Promise<NexusSettings>,

  toggleHooks: (enable: boolean) =>
    ipcRenderer.invoke('nexus:toggleHooks', enable) as Promise<HookInstallStatus>,

  setHudHeight: (height: number) =>
    ipcRenderer.invoke('nexus:setHudHeight', height) as Promise<void>,

  saveHudPosition: (x: number, y: number) =>
    ipcRenderer.invoke('nexus:saveHudPosition', x, y) as Promise<void>,

  openCommandDeck: () => ipcRenderer.invoke('nexus:openCommandDeck') as Promise<void>,

  toggleCommandDeck: () => ipcRenderer.invoke('nexus:toggleCommandDeck') as Promise<void>,

  setHudHover: (hovered: boolean) =>
    ipcRenderer.invoke('nexus:setHudHover', hovered) as Promise<void>,

  dragHud: (phase: HudDragPhase, offsetX?: number, offsetY?: number) =>
    ipcRenderer.invoke('nexus:dragHud', phase, offsetX, offsetY) as Promise<void>,

  windowControl: (action: 'minimize' | 'maximize' | 'close') =>
    ipcRenderer.invoke('nexus:windowControl', action) as Promise<void>,

  createDesktopShortcut: () =>
    ipcRenderer.invoke('nexus:createDesktopShortcut') as Promise<boolean>,

  refreshQuotas: () => ipcRenderer.invoke('nexus:refreshQuotas') as Promise<void>,
};

contextBridge.exposeInMainWorld('nexusApi', api);
