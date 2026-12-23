import { describe, expect, it } from 'vitest';
import { jumpToSession, type SessionJumpDeps } from '../../src/main/windows/sessionJump';
import type { FocusResult, FocusTarget } from '../../src/main/windows/win32Bridge';
import type { AgentSession } from '../../src/shared/types';

const TARGET_ID = 'local_11111111-1111-4111-8111-111111111111';
const OTHER_ID = 'local_22222222-2222-4222-8222-222222222222';

function makeSession(overrides: Partial<AgentSession> = {}): AgentSession {
  return {
    id: 'claude:s1',
    rawId: 's1',
    hostSessionId: TARGET_ID,
    provider: 'claude',
    surface: 'desktop',
    projectName: 'demo',
    cwd: 'D:\\Work\\demo',
    title: 'Same title',
    phase: 'WAITING_ACTION',
    previewText: '',
    subagentCount: 0,
    startedAtMs: 1000,
    updatedAtMs: 2000,
    ...overrides,
  };
}

const TWIN = makeSession({ id: 'claude:s2', rawId: 's2', hostSessionId: OTHER_ID });

/** A desktop app whose visible conversation changes only through a link or a click, with a fake clock. */
class FakeDesktop implements SessionJumpDeps {
  public shown: string | undefined;
  public hasWindow = true;
  public linkOpens: (url: string) => string | undefined = () => undefined;
  public titleClickOpens: string | undefined;
  public links: string[] = [];
  public calls: FocusTarget[] = [];
  public clock = 0;
  public supersededAfterMs = Infinity;
  private pendingShown: { atMs: number; id: string } | null = null;

  constructor(shown: string | undefined, private readonly switchDelayMs = 300) {
    this.shown = shown;
  }

  public get titleClicks(): number {
    return this.calls.filter((c) => c.uiaTargetTitle !== undefined && !c.activeOnly).length;
  }

  public focus = async (target: FocusTarget): Promise<FocusResult> => {
    this.calls.push(target);
    this.clock += 20;
    if (this.pendingShown && this.clock >= this.pendingShown.atMs) {
      this.shown = this.pendingShown.id;
      this.hasWindow = true;
      this.pendingShown = null;
    }
    const base = { matchedExe: 'claude', matchedTitle: '', matchScore: 1 };
    if (!this.hasWindow) {
      return { ...base, focused: false, selectedItem: false, selectionPath: 'no_window', activeId: '' };
    }
    if (target.hostSessionId && target.hostSessionId === this.shown) {
      return { ...base, focused: true, selectedItem: true, selectionPath: 'active_id', activeId: this.shown };
    }
    if (!target.activeOnly && target.uiaTargetTitle && this.titleClickOpens) {
      this.shown = this.titleClickOpens;
      return { ...base, focused: true, selectedItem: true, selectionPath: 'sidebar_title', activeId: '' };
    }
    return { ...base, focused: true, selectedItem: false, selectionPath: 'none', activeId: this.shown ?? '' };
  };

  public openExternal = async (url: string): Promise<void> => {
    this.links.push(url);
    const id = this.linkOpens(url);
    if (id) {
      this.pendingShown = { atMs: this.clock + this.switchDelayMs, id };
    }
  };

  public wait = async (ms: number): Promise<void> => {
    this.clock += ms;
  };

  public nowMs = (): number => this.clock;

  public isSuperseded = (): boolean => this.clock >= this.supersededAfterMs;
}

const followsLink = (url: string) => new URL(url).searchParams.get('session') ?? undefined;

describe('jumping to a Claude desktop session by its ID', () => {
  it('only brings the window forward when that session is already on screen', async () => {
    const app = new FakeDesktop(TARGET_ID);
    const result = await jumpToSession(makeSession(), [makeSession(), TWIN], app);
    expect(result.outcome).toBe('arrived');
    expect(app.links).toEqual([]);
    expect(app.calls).toHaveLength(1);
  });

  it('opens the exact session even when another one has the same title', async () => {
    const app = new FakeDesktop(OTHER_ID);
    app.linkOpens = followsLink;
    const result = await jumpToSession(makeSession(), [makeSession(), TWIN], app);

    expect(result.outcome).toBe('arrived');
    expect(app.links).toEqual([`claude://code/continue?session=${TARGET_ID}`]);
    expect(app.shown).toBe(TARGET_ID);
    expect(app.titleClicks).toBe(0);
    // Checking whether the page has switched must not keep pulling the window to the front
    expect(app.calls.slice(1).every((c) => c.selectOnly === true)).toBe(true);
  });

  it('reports a miss instead of guessing between equal titles', async () => {
    const app = new FakeDesktop(OTHER_ID);
    app.titleClickOpens = OTHER_ID;
    const result = await jumpToSession(makeSession(), [makeSession(), TWIN], app);
    expect(result.outcome).toBe('missed');
    expect(app.titleClicks).toBe(0);
  });

  it('falls back to a unique title when the app ignores the link, and checks where it landed', async () => {
    const good = new FakeDesktop(OTHER_ID);
    good.titleClickOpens = TARGET_ID;
    expect((await jumpToSession(makeSession(), [makeSession()], good)).outcome).toBe('arrived');

    const wrong = new FakeDesktop(OTHER_ID);
    wrong.titleClickOpens = OTHER_ID;
    expect((await jumpToSession(makeSession(), [makeSession()], wrong)).outcome).toBe('missed');
  });

  it('wakes the app through the link when no window is open', async () => {
    const app = new FakeDesktop(undefined, 2500);
    app.hasWindow = false;
    app.linkOpens = followsLink;
    expect((await jumpToSession(makeSession(), [makeSession(), TWIN], app)).outcome).toBe('arrived');
  });

  it('trusts the link only for unique titles when the visible session cannot be read', async () => {
    const unreadable = () => new FakeDesktop(undefined);
    expect((await jumpToSession(makeSession(), [makeSession()], unreadable())).outcome).toBe('arrived');
    expect((await jumpToSession(makeSession(), [makeSession(), TWIN], unreadable())).outcome).toBe('missed');
  });

  it('stops as soon as the user jumps somewhere else', async () => {
    const app = new FakeDesktop(OTHER_ID);
    app.titleClickOpens = TARGET_ID;
    app.supersededAfterMs = 200;
    const result = await jumpToSession(makeSession(), [makeSession()], app);
    expect(result.outcome).toBe('superseded');
    expect(app.titleClicks).toBe(0);
  });
});

describe('jumping without a session ID', () => {
  const noId = makeSession({ hostSessionId: undefined });
  const noIdTwin = makeSession({ id: 'claude:s2', rawId: 's2', hostSessionId: undefined });

  it('selects by title when the title is unique', async () => {
    const app = new FakeDesktop(OTHER_ID);
    app.titleClickOpens = TARGET_ID;
    expect((await jumpToSession(noId, [noId], app)).outcome).toBe('arrived');
  });

  it('reports a miss when several sessions share the title, or when nothing was selected', async () => {
    const ambiguous = new FakeDesktop(OTHER_ID);
    ambiguous.titleClickOpens = TARGET_ID;
    expect((await jumpToSession(noId, [noId, noIdTwin], ambiguous)).outcome).toBe('missed');
    expect(ambiguous.titleClicks).toBe(0);

    const nothing = new FakeDesktop(OTHER_ID);
    expect((await jumpToSession(noId, [noId], nothing)).outcome).toBe('missed');
  });

  it('does not mistake equal titles in another app or in a terminal for twins', async () => {
    const app = new FakeDesktop(OTHER_ID);
    app.titleClickOpens = TARGET_ID;
    const elsewhere = [
      makeSession({ id: 'codex:s3', provider: 'codex' }),
      makeSession({ id: 'claude:s4', rawId: 's4', surface: 'terminal' }),
    ];
    expect((await jumpToSession(noId, [noId, ...elsewhere], app)).outcome).toBe('arrived');
  });
});

describe('jumping to other tools', () => {
  it('counts an Antigravity jump only when the conversation itself was selected', async () => {
    const agy = makeSession({
      id: 'antigravity:c1',
      rawId: 'c1',
      provider: 'antigravity',
      hostSessionId: undefined,
    });
    const hit = new FakeDesktop(undefined);
    hit.titleClickOpens = 'c1';
    expect((await jumpToSession(agy, [agy], hit)).outcome).toBe('arrived');
    expect(hit.links).toEqual([]);

    const miss = new FakeDesktop(undefined);
    expect((await jumpToSession(agy, [agy], miss)).outcome).toBe('missed');
  });

  it('wakes a hidden Antigravity window once and tries again', async () => {
    const agy = makeSession({
      id: 'antigravity:c1',
      rawId: 'c1',
      provider: 'antigravity',
      hostSessionId: undefined,
    });
    const app = new FakeDesktop(undefined);
    app.hasWindow = false;
    app.openExternal = async (url) => {
      app.links.push(url);
      app.hasWindow = true;
      app.titleClickOpens = 'c1';
    };
    expect((await jumpToSession(agy, [agy], app)).outcome).toBe('arrived');
    expect(app.links).toEqual(['antigravity://focus']);
  });

  it('opens Codex threads by ID and terminals by window', async () => {
    const codex = makeSession({
      id: 'codex:t1',
      rawId: 't1',
      provider: 'codex',
      hostSessionId: undefined,
    });
    const app = new FakeDesktop(undefined);
    expect((await jumpToSession(codex, [codex], app)).outcome).toBe('arrived');
    expect(app.links).toEqual(['codex://threads/t1']);

    const terminal = makeSession({ surface: 'terminal', hostSessionId: undefined, pid: 42 });
    const term = new FakeDesktop(undefined);
    expect((await jumpToSession(terminal, [terminal], term)).outcome).toBe('arrived');
    expect(term.links).toEqual([]);

    const gone = new FakeDesktop(undefined);
    gone.hasWindow = false;
    expect((await jumpToSession(terminal, [terminal], gone)).outcome).toBe('missed');
  });
});
