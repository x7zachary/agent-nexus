import { describe, expect, it } from 'vitest';
import { resolveSessionJumpPlan } from '../../src/main/windows/deepLinkResolver';
import type { AgentSession } from '../../src/shared/types';

function makeSession(overrides: Partial<AgentSession>): AgentSession {
  return {
    id: 'antigravity:conv-1',
    rawId: 'conv-1',
    provider: 'antigravity',
    surface: 'desktop',
    projectName: 'demo-media',
    projectId: '5249c421-f43b-43e8-9840-591de2202b3d',
    cwd: 'D:\\Work\\demo-media',
    title: 'AI视频',
    phase: 'READY_REVIEW',
    previewText: 'Done',
    subagentCount: 0,
    startedAtMs: 1000,
    updatedAtMs: 2000,
    ...overrides,
  };
}

describe('resolveSessionJumpPlan precision one-click navigation', () => {
  it('routes Codex Desktop sessions directly to codex://threads/<rawId> and ChatGPT.exe', () => {
    const plan = resolveSessionJumpPlan(
      makeSession({
        id: 'codex:01a152cd-5ae2-7e40-9860-689f4bfdbfcf',
        rawId: '01a152cd-5ae2-7e40-9860-689f4bfdbfcf',
        provider: 'codex',
        surface: 'desktop',
        projectName: 'demo-docs',
        title: 'Epub parser',
      }),
    );

    expect(plan.primaryDeepLink).toBe('codex://threads/01a152cd-5ae2-7e40-9860-689f4bfdbfcf');
    expect(plan.useWin32TabOrItemSelect).toBe(true);
  });

  it('routes Antigravity Desktop App sessions via Win32 window/UIA selection first with tray-only wakeDeepLink, NEVER invoking antigravity://open new-window/new-chat protocol', () => {
    const plan = resolveSessionJumpPlan(
      makeSession({
        provider: 'antigravity',
        surface: 'desktop',
        projectId: '5249c421-f43b-43e8-9840-591de2202b3d',
        title: 'demo-trader',
      }),
    );

    expect(plan.primaryDeepLink).toBeUndefined();
    expect(plan.wakeDeepLink).toBe('antigravity://focus');
    expect(String(plan.primaryDeepLink ?? '')).not.toContain('antigravity://open');
    expect(String(plan.wakeDeepLink ?? '')).not.toContain('antigravity://open');
    expect(plan.uiaTargetTitle).toBe('demo-trader');
  });

  it('never opens Desktop App protocol for Antigravity CLI terminal sessions, routing to Windows Terminal tab selection instead', () => {
    const plan = resolveSessionJumpPlan(
      makeSession({
        provider: 'antigravity',
        surface: 'terminal',
        projectId: 'default-cli-project',
        projectName: 'promo-skill',
        title: 'Fix CLI output',
      }),
    );

    expect(plan.primaryDeepLink).toBeUndefined();
    expect(plan.wakeDeepLink).toBeUndefined();
    expect(plan.useWin32TabOrItemSelect).toBe(true);
  });

  it('routes Claude Desktop via Win32 focus first with claude:// tray wake fallback, while routing PID-backed CLI Claude without desktop protocol', () => {
    const desktopPlan = resolveSessionJumpPlan(
      makeSession({
        provider: 'claude',
        surface: 'desktop',
        title: 'Refactor auth',
      }),
    );
    expect(desktopPlan.primaryDeepLink).toBeUndefined();
    expect(desktopPlan.wakeDeepLink).toBe('claude://');

    const obsidianEmbeddedPlan = resolveSessionJumpPlan(
      makeSession({
        provider: 'claude',
        surface: 'terminal',
        pid: 42268,
        projectName: 'Obsidian',
        title: 'obsidian-c2',
      }),
    );
    expect(obsidianEmbeddedPlan.primaryDeepLink).toBeUndefined();
    expect(obsidianEmbeddedPlan.wakeDeepLink).toBeUndefined();
    expect(obsidianEmbeddedPlan.useWin32TabOrItemSelect).toBe(true);
  });

  it('requires conversation selection (not merely window activation) before marking Antigravity Desktop jump as succeeded', async () => {
    const mod = (await import('../../src/main/windows/deepLinkResolver')) as unknown as {
      didSessionJumpSucceed?: (
        session: AgentSession,
        protocolOpened: boolean,
        res: { focused: boolean; selectedItem: boolean; selectionPath: string },
      ) => boolean;
    };
    expect(mod.didSessionJumpSucceed).toBeTypeOf('function');

    const agyDesktop = makeSession({
      provider: 'antigravity',
      surface: 'desktop',
      rawId: '9131ac7e-565f-49d8-a585-06d2473602b4',
      title: 'Other tasks',
    });

    // Window focused onto a different chat, but target conversation item NOT selected -> MUST be false (rollback ack!)
    expect(
      mod.didSessionJumpSucceed!(agyDesktop, false, {
        focused: true,
        selectedItem: false,
        selectionPath: 'none',
      }),
    ).toBe(false);

    // Tray wake protocol opened Antigravity, yet conversation switch still missed -> MUST be false!
    expect(
      mod.didSessionJumpSucceed!(agyDesktop, true, {
        focused: true,
        selectedItem: false,
        selectionPath: 'none',
      }),
    ).toBe(false);

    // Exact conversation item selected (or already active) -> true
    expect(
      mod.didSessionJumpSucceed!(agyDesktop, false, {
        focused: true,
        selectedItem: true,
        selectionPath: 'agy_raw_id',
      }),
    ).toBe(true);

    // Terminal / Claude Desktop / Codex deep-link where window focus or thread deep-link succeeded -> true
    const terminalSession = makeSession({ surface: 'terminal' });
    expect(
      mod.didSessionJumpSucceed!(terminalSession, false, {
        focused: true,
        selectedItem: false,
        selectionPath: 'none',
      }),
    ).toBe(true);

    const codexDesktop = makeSession({ provider: 'codex', surface: 'desktop' });
    expect(
      mod.didSessionJumpSucceed!(codexDesktop, true, {
        focused: false,
        selectedItem: false,
        selectionPath: 'no_window',
      }),
    ).toBe(true);
  });
});
