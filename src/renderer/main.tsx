import React, { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import {
  DEFAULT_NEXUS_SETTINGS,
  type DashboardSnapshot,
  type NexusSettings,
} from '../shared/types';
import { soundEngine } from './audio/soundEngine';
import { FOCUS_NOTICE_MS, describeFocusMiss } from './focusNotice';
import './styles/theme.css';
import { CommandDeckView } from './views/CommandDeckView';
import { HudPillView } from './views/HudPillView';

const EMPTY_SNAPSHOT: DashboardSnapshot = {
  sessions: [],
  settings: DEFAULT_NEXUS_SETTINGS,
  hooks: {
    claudeInstalled: false,
    antigravityInstalled: false,
    claudeBackupExists: false,
    antigravityBackupExists: false,
    serverPort: 47821,
  },
  counts: {
    waiting: 0,
    review: 0,
    running: 0,
    idle: 0,
  },
};

const AppRoot: React.FC = () => {
  const [snapshot, setSnapshot] = useState<DashboardSnapshot>(EMPTY_SNAPSHOT);
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const [focusNotice, setFocusNotice] = useState<string | null>(null);
  const focusNoticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [route, setRoute] = useState<'hud' | 'deck'>(() =>
    window.location.hash === '#hud' ? 'hud' : 'deck',
  );

  useEffect(() => {
    const onHash = () => setRoute(window.location.hash === '#hud' ? 'hud' : 'deck');
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  useEffect(() => {
    document.title = route === 'deck' ? 'Agent Nexus' : '';
  }, [route]);

  useEffect(() => {
    if (route !== 'deck') {
      return;
    }
    let timer: ReturnType<typeof setInterval> | null = null;

    const startTick = () => {
      if (timer) return;
      setNowMs(Date.now());
      timer = setInterval(() => setNowMs(Date.now()), 1000);
    };

    const stopTick = () => {
      if (!timer) return;
      clearInterval(timer);
      timer = null;
    };

    const syncVisibility = () => {
      if (document.visibilityState === 'visible') {
        startTick();
        void window.nexusApi?.getSnapshot().then(setSnapshot);
      } else {
        stopTick();
      }
    };

    syncVisibility();
    document.addEventListener('visibilitychange', syncVisibility);
    return () => {
      stopTick();
      document.removeEventListener('visibilitychange', syncVisibility);
    };
  }, [route]);

  useEffect(() => {
    const api = window.nexusApi;
    if (!api) return;

    void api.getSnapshot().then(setSnapshot);
    const unsubSnap = api.onSnapshot((next) => setSnapshot(next));
    return () => {
      unsubSnap();
    };
  }, []);

  useEffect(() => {
    const api = window.nexusApi;
    if (!api) return;

    const unsubAlert = api.onAlert((alert) => {
      setSnapshot((current) => {
        if (
          current.settings.soundEnabled &&
          !current.settings.dndEnabled &&
          current.settings.soundProfile === 'desk'
        ) {
          soundEngine.playAlertChime(alert.phase);
        }
        return current;
      });
    });
    return () => {
      unsubAlert();
    };
  }, []);

  useEffect(() => {
    return () => {
      if (focusNoticeTimerRef.current) {
        clearTimeout(focusNoticeTimerRef.current);
      }
    };
  }, []);

  const handleFocus = (sessionId: string) => {
    const target = snapshot.sessions.find((s) => s.id === sessionId);
    void window.nexusApi?.focusSessionWindow(sessionId).then((focused) => {
      if (focused === false) {
        setFocusNotice(describeFocusMiss(target));
        if (focusNoticeTimerRef.current) {
          clearTimeout(focusNoticeTimerRef.current);
        }
        focusNoticeTimerRef.current = setTimeout(() => {
          setFocusNotice(null);
        }, FOCUS_NOTICE_MS);
      } else {
        setFocusNotice(null);
      }
    });
  };

  const handleAck = (sessionId: string) => {
    void window.nexusApi?.acknowledgeSession(sessionId);
  };

  const handleAckAll = () => {
    void window.nexusApi?.acknowledgeAll();
  };

  const handleUpdateSettings = (patch: Partial<NexusSettings>) => {
    void window.nexusApi?.updateSettings(patch);
  };

  const handleToggleHooks = (enable: boolean) => {
    void window.nexusApi?.toggleHooks(enable);
  };

  if (route === 'hud') {
    return (
      <HudPillView
        snapshot={snapshot}
        onFocusWindow={handleFocus}
        onAcknowledge={handleAck}
        onUpdateSettings={handleUpdateSettings}
        onOpenDeck={() => void window.nexusApi?.openCommandDeck()}
        onToggleDeck={() => void window.nexusApi?.toggleCommandDeck()}
        focusNotice={focusNotice}
      />
    );
  }

  return (
    <CommandDeckView
      snapshot={snapshot}
      nowMs={nowMs}
      onFocusWindow={handleFocus}
      onAcknowledge={handleAck}
      onAcknowledgeAll={handleAckAll}
      onUpdateSettings={handleUpdateSettings}
      onToggleHooks={handleToggleHooks}
      onWindowControl={(action) => void window.nexusApi?.windowControl(action)}
      onCreateShortcut={() => void window.nexusApi?.createDesktopShortcut()}
      onRefreshQuotas={() => void window.nexusApi?.refreshQuotas()}
      focusNotice={focusNotice}
      onDismissFocusNotice={() => setFocusNotice(null)}
    />
  );
};

const container = document.getElementById('root');
if (container) {
  createRoot(container).render(<AppRoot />);
}
