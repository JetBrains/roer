/**
 * What a tab's component reads through the `roer` hooks: the session on the
 * stage, whether its tab is on top, and the stage's own actions. Components
 * take no props, so an extension's tab and a bundled one are mounted alike.
 */
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";

import type { FilesChanged } from "../lib/files";
import { gitCurrentBranch, gitRoot } from "../lib/git";
import { useHotkey } from "../lib/keys";
import { sendToSession } from "../lib/github";
import { resolveDir } from "../lib/session";
import type { OpenFile, Scope, Session } from "./api";

interface Host {
  /** The extension whose tab this is. */
  extension: string;
  session: Session | null;
  /** What the Workspace tab shows, for a section of it; null in a stage tab. */
  scope: Scope | null;
  /** Shown: on top of the stage, or beside it. */
  active: boolean;
  /** Shown and taking the keyboard. Beside the stage, a tab is shown while the
   * terminal has the keys; it takes them once it is clicked. */
  focused: boolean;
  openFile: OpenFile;
  activateTab: (tabId: string) => void;
  /** Starts a session in `cwd` on `prompt`, with the default agent or the one the person picks; absent where no
   * agent can be handed one. */
  startSession?: StartSession;
  /** The live sessions an agent runs in, for a tab that sends to one other than the stage's. */
  sessions?: readonly AgentSession[];
  /** Puts another live session on the stage, by its pane. */
  showSession?: (pane: string) => void;
  /** The window's left column, lent to the tab that has the keyboard; absent for any other. */
  sideColumn?: SideColumnHost;
}

/** The left column as a tab borrows it: see `useSideColumn`. */
export interface SideColumnHost {
  /** Asks for the column under `label`, the name its switch shows; what it returns lets go. */
  claim: (label: string) => () => void;
  /** Where to draw while the column shows the tab's part; null while it shows the sessions, or is hidden. */
  target: HTMLElement | null;
}

const HostContext = createContext<Host>({
  extension: "",
  session: null,
  scope: null,
  active: false,
  // Outside a tab nothing competes for the keys.
  focused: true,
  openFile: () => undefined,
  activateTab: () => undefined,
});

export function HostProvider({ value, children }: { value: Host; children: ReactNode }) {
  return <HostContext.Provider value={value}>{children}</HostContext.Provider>;
}

/** The session on the stage; null while there is none. */
export const useSession = (): Session | null => useContext(HostContext).session;

/**
 * The window's left column, for a part of a tab that reads better there than
 * beside its content, such as Changes' list of files: an element to portal
 * it into while the column shows it, else null, when the tab draws it
 * itself. Only the tab with the keyboard gets the column; it shows a switch
 * between the sessions and `label`, and comes back to the tab's part each
 * time the tab takes the keyboard again. With `enabled` false, it lets go.
 */
export function useSideColumn(label: string, enabled = true): HTMLElement | null {
  const host = useContext(HostContext).sideColumn;
  const claim = host?.claim;
  useEffect(() => (enabled && claim ? claim(label) : undefined), [claim, label, enabled]);
  return enabled ? (host?.target ?? null) : null;
}

/** The Workspace or Project a Workspace tab section is about; null in a stage tab. */
export const useScope = (): Scope | null => useContext(HostContext).scope;

/** Whether this tab is shown: on top of the stage, or beside it. */
export const useActive = (): boolean => useContext(HostContext).active;

/**
 * `useHotkey` for a tab: its keys only while it has the keyboard. A tab beside
 * the stage is active while you type in the terminal, and must not take the
 * terminal's arrows then.
 */
export function useTabHotkey(match: (event: KeyboardEvent) => boolean, handler: (event: KeyboardEvent) => void): void {
  const { focused } = useContext(HostContext);
  useHotkey(
    useCallback((event: KeyboardEvent) => focused && match(event), [focused, match]),
    handler,
  );
}

/** Opens a file of the repository at `root` in a tab of its own, on `options.branch` when the view is about one. */
export const useOpenFile = (): Host["openFile"] => useContext(HostContext).openFile;

/** Brings a tab to the top, by its id ("terminal", "changes", …). */
export const useActivateTab = (): Host["activateTab"] => useContext(HostContext).activateTab;

/** Starts a session in `cwd` on `prompt` and puts it on the stage: with the default agent, or, with `pickAgent` or
 * where the default cannot be handed a prompt, the one the person picks. True once it starts; false when the person
 * closed the picker instead. */
export type StartSession = (cwd: string, prompt: string, options?: { pickAgent?: boolean }) => Promise<boolean>;

/** A live session with an agent running in it. */
export interface AgentSession {
  pane: string;
  /** The session's own id, which a pane id reused by a later tmux server does not share. */
  id: string;
  /** "claude", "codex", … */
  agent: string;
  cwd: string;
  /** Its agent is working rather than waiting for the person, where that is known. */
  busy?: boolean;
}

const NO_SESSIONS: readonly AgentSession[] = [];

/** Puts the live session in `pane` on the stage; null where there is no stage to put it on. */
export const useShowSession = (): ((pane: string) => void) | null => useContext(HostContext).showSession ?? null;

/** The live sessions an agent runs in, the stage's among them; empty where there is no session list. */
export const useSessions = (): readonly AgentSession[] => useContext(HostContext).sessions ?? NO_SESSIONS;

/** Starts a session on a prompt (see `StartSession`); null where no agent can be handed a first prompt, or there
 * is no stage to start one on. */
export const useStartSession = (): StartSession | null =>
  useContext(HostContext).startSession ?? null;

/** The id of the extension whose tab is rendering. */
export const useExtensionId = (): string => useContext(HostContext).extension;

/**
 * The stage's session as tabs see it, with its repository and branch looked
 * up. Looked up again when the session moves, when the live list says its
 * pane is in another directory (a `cd`), and on every batch its watch reports
 * (a `git checkout`, which the watch hears even when no file moves). What was found is kept with the session it was found for, so a
 * tab never sees one session's pane with another's repository.
 */
export function useStageSession(
  staged: { cwd?: string; pane?: string } | null,
  info: { agent?: string | null; busy: boolean; changed: FilesChanged | null; liveCwd?: string },
): Session | null {
  const cwd = staged?.cwd;
  const pane = staged?.pane;
  const key = `${cwd ?? ""}\0${pane ?? ""}`;
  const [found, setFound] = useState<{ key: string; root: string | null; branch: string | null } | null>(null);
  const changed = info.changed;
  // Only a trigger: `resolveDir` asks the pane where it is itself.
  const liveCwd = info.liveCwd;
  const has = staged !== null;

  useEffect(() => {
    if (!has) return;
    let cancelled = false;
    void (async () => {
      const dir = await resolveDir(cwd, pane);
      const root = await gitRoot(dir).catch(() => null);
      const branch = root ? await gitCurrentBranch(root).catch(() => null) : null;
      if (cancelled) return;
      // The same answer keeps the same object, so a batch that moved nothing re-renders nothing.
      setFound((last) => (last?.key === key && last.root === root && last.branch === branch ? last : { key, root, branch }));
    })();
    return () => {
      cancelled = true;
    };
  }, [has, cwd, pane, key, changed, liveCwd]);

  const where = found?.key === key ? found : null;
  const root = where?.root ?? null;
  const branch = where?.branch ?? null;

  return useMemo(
    () =>
      staged
        ? {
            pane,
            cwd,
            root,
            branch,
            agent: info.agent,
            busy: info.busy,
            changed: info.changed,
            send: (text: string) =>
              !pane
                ? Promise.reject(new Error("no pane yet"))
                : info.agent === null
                  ? Promise.reject(new Error("only a shell is running in this session: start an agent in it first"))
                  : sendToSession(pane, text),
          }
        : null,
    [staged, pane, cwd, root, branch, info.agent, info.busy, info.changed],
  );
}
