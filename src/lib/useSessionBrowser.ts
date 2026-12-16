import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { logLine } from "./log";

import { baseName } from "./files";
import { gitChanges, gitCheckedOut, gitRepo, gitReposIn, gitRoot, type Repo } from "../lib/git";
import { placesOf, workdirOf, type Place } from "./checkouts";
import { pickFolder } from "./folderPicker";
import type { PickerStart } from "../NewSessionPicker";
import {
  createWorktree,
  deleteWorktreeBranch,
  forgetWorktree,
  listWorktrees,
  removeWorktree,
  restorableWorktree,
  restoreWorktree,
  uncommittedInWorktree,
  type Worktree,
} from "../lib/worktrees";
import { confirmAction } from "./confirm";
import { notify } from "./notify";
import {
  keyedSince,
  killSession,
  listClaudeSessions,
  listPastSessions,
  listSessions,
  roerStatus,
  type ClaudeSession,
  type RoerStatus,
  type SessionInfo,
} from "../lib/pty";
import {
  createProject,
  deleteProject,
  listProjects,
  renameProject,
  type Project,
} from "../lib/projects";
import {
  assignSession,
  attachProject,
  createWorkspace,
  deleteWorkspace,
  detachProject,
  listWorkspaces,
  renameWorkspace,
  setWorkspaceFolder,
  unassignSession,
  workspaceAssignments,
  type Workspace,
} from "../lib/workspaces";
import { isWorking, notificationText, paneLabel, runningAgent, shorten, toldByOutput, type OpenRequest } from "../SessionBrowser";

/** What a session's directory has on its branch, for its row. */
export interface DirStats {
  branch: string;
  commit: string;
  files: number;
  added: number;
  deleted: number;
}

export interface UseSessionBrowserArgs {
  /** The pane on the stage, so the list can mark it rather than offer it. */
  activePane?: string;
  /** Changes whenever the stage changes, which is when the list is stale. */
  token: string;
  onOpen: (request: OpenRequest) => void;
}

/** A folder picked as a project that is not a repository but holds some:
 * the question of which of them to take, and where to. */
export interface FolderRepos {
  path: string;
  repos: string[];
  /** The Workspace it was picked for, offered beside a new one. */
  workspaceId?: string;
  /** Set when the folder was picked to start a session in. */
  session?: { agent?: string; prompt?: string };
  /** Asked because the folder was just made the Workspace's own: adding to
   * it is all there is to offer. */
  forFolder?: boolean;
}

/** Where the Add project dialog opens: on which Workspace, and on which of
 * its ways in. */
export interface AddProjectStart {
  workspaceId?: string;
  mode?: AddProjectMode;
}

export type AddProjectMode = "clone" | "folder" | "known";

/** What the Add project dialog was asked for. `session` starts an agent in
 * the project once it is there. */
export type AddProjectRequest = { workspaceId: string; session: boolean } & (
  | { mode: "clone"; url: string; dest: string }
  | { mode: "folder" }
  | { mode: "known"; projectId: string }
);

/** A clone being made in a pane of its own, watched until git is done
 * there. */
interface Creating {
  dest: string;
  workspaceId: string;
  session: boolean;
  /** The tmux session asked for, to tell its pane from others started meanwhile. */
  name: string;
  known: string[];
  pane?: string;
  /** Seen running git: once it is not, a missing repository is a failure. */
  ran?: boolean;
  checking?: boolean;
  /** When the repository was first seen there with git not running, in ms.
   * Not yet done: git makes the folder and its `.git` before it fetches
   * anything, so a list read just before git started, checked once git had,
   * looks done. A list read well after says so for sure. */
  seenAt?: number;
}

/** Just the directory's own name, used as a new Project's starting name. */
function folderName(path: string): string {
  return path.replace(/\/+$/, "").split("/").pop() ?? path;
}

/**
 * Everything the Workspace sidebar and the session browser share: which
 * Workspace or Project is selected, what's assigned to it, and the sessions
 * and conversations that filters. One hook rather than several, because the
 * views are one piece of state split across places on screen — not
 * independent features.
 */
export function useSessionBrowser({ activePane, token, onOpen }: UseSessionBrowserArgs) {
  const [status, setStatus] = useState<RoerStatus | null>(null);
  const [sessions, setSessions] = useState<SessionInfo[]>([]);
  const [pastSessions, setPastSessions] = useState<ClaudeSession[]>([]);
  // Every directory conversations were looked for in, which is where a
  // search of them looks too.
  const [conversationCwds, setConversationCwds] = useState<string[]>([]);
  const [roots, setRoots] = useState<Record<string, string>>({});
  // Each known directory's repository, which is what says a session in a
  // linked worktree is still the same project.
  const [repos, setRepos] = useState<Record<string, Repo>>({});
  // The folders `refresh` last looked up the repositories of: a session
  // whose agent has moved to a worktree outside them needs another.
  const lookedUpRef = useRef<ReadonlySet<string>>(new Set());
  const [failure, setShownFailure] = useState<string | null>(null);
  // Every failure the browser shows is one a bug report wants too.
  const setFailure = useCallback((next: string | null) => {
    if (next) logLine(`sessions: ${next}`);
    setShownFailure(next);
  }, []);
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [projects, setProjects] = useState<Project[]>([]);
  // Session id (live session or Claude conversation) to the Workspace it is
  // assigned to — membership is explicit, not derived from a directory.
  const [assignments, setAssignments] = useState<Record<string, string>>({});
  // Selecting a Workspace clears the Project filter and vice versa: one
  // active filter at a time, not a combined query. With no Project selected
  // there is always a Workspace, the first one on launch (see below) — it's a
  // view filter, not a memory of last time. `lastNewSessionCwd` below is what
  // remembers where to put a new session; the two are deliberately
  // independent. `null` is only the Project filter's turn, or before loading.
  const [selectedWorkspaceId, setSelectedWorkspaceIdRaw] = useState<string | null>(null);
  const [selectedProjectId, setSelectedProjectIdRaw] = useState<string | null>(null);
  // A Project's or a checkout's head picked in the sidebar's tree: where a
  // plain New session starts, over the session on the stage, until another
  // session is opened. `key` tells a Project from its main checkout, which
  // share a folder.
  const [treePick, setTreePickRaw] = useState<{ key: string; cwd: string } | null>(null);
  const treePickPane = useRef(activePane);
  const setTreePick = useCallback((pick: { key: string; cwd: string } | null) => {
    treePickPane.current = activePaneRef.current;
    setTreePickRaw(pick);
  }, []);
  // The New session picker, while it is up, and the question it opened on.
  const [picker, setPicker] = useState<PickerStart | null>(null);
  const [folderRepos, setFolderRepos] = useState<FolderRepos | null>(null);

  const setSelectedWorkspaceId = useCallback((id: string | null) => {
    setSelectedWorkspaceIdRaw(id);
    setSelectedProjectIdRaw(null);
  }, []);

  const setSelectedProjectId = useCallback((id: string | null) => {
    setSelectedProjectIdRaw(id);
    if (id !== null) setSelectedWorkspaceIdRaw(null);
  }, []);

  const refreshWorkspaces = useCallback(async () => {
    try {
      const [list, projectList, assigned] = await Promise.all([
        listWorkspaces(),
        listProjects(),
        workspaceAssignments(),
      ]);
      setWorkspaces(list);
      setProjects(projectList);
      setAssignments(assigned);
    } catch (cause: unknown) {
      setFailure(String(cause));
    }
  }, []);

  // A "New session" click while a Workspace is selected, waiting for the
  // pane tmux makes for it — the same problem App.tsx's own `adopt` solves
  // for finding which pane is on screen, solved the same way: the one pane
  // that was not there before the click.
  const pendingAssignRef = useRef<{ known: string[]; workspaceId: string } | null>(null);

  // Panes whose agent finished while nobody was looking: it worked, and
  // stopped, somewhere other than on the stage. Seen once it is opened, or
  // once it goes back to work, which means someone answered it elsewhere.
  //
  // A pane is seen while it is on the stage and the window has the focus: a
  // session that stops while Roer is behind another app waits too.
  const [waiting, setWaitingRaw] = useState<ReadonlySet<string>>(() => new Set());
  const waitingRef = useRef<ReadonlySet<string>>(waiting);
  const setWaiting = useCallback((next: ReadonlySet<string>) => {
    const same = next.size === waitingRef.current.size && [...next].every((pane) => waitingRef.current.has(pane));
    if (same) return;
    waitingRef.current = next;
    setWaitingRaw(next);
  }, []);
  const workingRef = useRef(new Map<string, boolean>());
  const bellRef = useRef(new Map<string, boolean>());
  const stateRef = useRef(new Map<string, string>());
  /** When each pane's hooks began to say it waits on the person, in ms. */
  const blockedSinceRef = useRef(new Map<string, number>());
  /** When the last list was taken, in ms: the earliest a wait first seen in
   * the next one can have begun, for a roer that does not say. */
  const listedAtRef = useRef<number | null>(null);
  /** When this window started: keys pressed before it were never seen. */
  const startedAtRef = useRef(Date.now());
  // Per pane, its last output and in how many lists in a row that moved on.
  const printedRef = useRef(new Map<string, { activity: number; lists: number }>());
  // The first list only says how things stand: nothing in it is news.
  const firstListRef = useRef(true);
  const activePaneRef = useRef(activePane);
  activePaneRef.current = activePane;
  // Opening a session puts it in charge of where New session goes again.
  useEffect(() => {
    if (activePane !== treePickPane.current) setTreePickRaw(null);
  }, [activePane]);
  const onOpenRef = useRef(onOpen);
  onOpenRef.current = onOpen;
  // Set each render, below, with what it reads: the live list's watch on a
  // clone being made.
  const watchCreatingRef = useRef<(live: SessionInfo[]) => void>(() => {});
  const homeRef = useRef<string | undefined>(undefined);

  /** Takes in a fresh live list: the rows, what finished or rang since the
   * last one, and the new session a Workspace is waiting to be given. */
  const takeLive = useCallback((live: SessionInfo[]) => {
    setSessions((current) => (JSON.stringify(current) === JSON.stringify(live) ? current : live));

    const now = Date.now() / 1000;
    const wasWorking = workingRef.current;
    const hadRung = bellRef.current;
    const wasState = stateRef.current;
    stateRef.current = new Map(live.map((session) => [session.pane, session.state ?? ""]));
    const wasPrinted = printedRef.current;
    printedRef.current = new Map(
      live.map((session) => {
        const activity = session.activity ?? 0;
        const last = wasPrinted.get(session.pane);
        return [session.pane, { activity, lists: last && activity > last.activity ? last.lists + 1 : 0 }];
      }),
    );
    // Output alone starts a turn only once it keeps coming: a spinner moves on
    // between every two lists, while a TUI redrawing itself for a resize, as
    // opening or leaving the session does, prints once and is done. Taken for
    // work, that would be a stop, and a notification, a few seconds later.
    const working = new Map(
      live.map((session) => [
        session.pane,
        isWorking(session, now) &&
          (!toldByOutput(session) ||
            Boolean(wasWorking.get(session.pane)) ||
            (printedRef.current.get(session.pane)?.lists ?? 0) >= 2),
      ]),
    );
    workingRef.current = working;
    bellRef.current = new Map(live.map((session) => [session.pane, Boolean(session.bell)]));
    const seen = (pane: string) => pane === activePaneRef.current && document.hasFocus();

    // An agent that stopped, asked for something, or rang for attention.
    const turned = live.filter(
      (session) =>
        !seen(session.pane) &&
        !working.get(session.pane) &&
        (wasWorking.get(session.pane) ||
          (session.state === "waiting" && wasState.get(session.pane) !== "waiting") ||
          (session.bell && !hadRung.get(session.pane))),
    );
    // Held up on a question or a permission: it keeps saying so after it was
    // looked at, until the person confirms or cancels it in Roer's terminal:
    // Enter, Escape or Ctrl+C, not the arrows that move between its choices.
    // Answering it runs a hook too; cancelling runs none. Counted
    // from when the hook said so, which roer records, and not from when this
    // list first saw it, up to a poll later: a key in between is an answer.
    const listedAt = Date.now();
    const blockedSince = new Map<string, number>();
    for (const session of live) {
      if (session.state !== "waiting") continue;
      const since = session.since || blockedSinceRef.current.get(session.pane) || listedAtRef.current || listedAt;
      blockedSince.set(session.pane, since);
    }
    blockedSinceRef.current = blockedSince;
    listedAtRef.current = listedAt;
    const byPane = new Map(live.map((session) => [session.pane, session]));
    const dealtWith = (pane: string) => {
      const since = blockedSince.get(pane);
      if (since === undefined) return false;
      if (keyedSince(pane, since)) return true;
      // Waiting since before this window started, whose keys it never saw:
      // a prompt answered or cancelled then printed after it ("User declined
      // to answer"), where one still open has printed nothing since.
      const activity = byPane.get(pane)?.activity ?? 0;
      return since < startedAtRef.current && activity * 1000 > since + PRINTED_AFTER_MS;
    };
    const blocked = new Set(
      [...blockedSince.keys()].filter((pane) => working.get(pane) === false && !dealtWith(pane)),
    );
    const before = waitingRef.current;
    setWaiting(
      new Set(
        [...before, ...turned.map((session) => session.pane), ...blocked].filter(
          (pane) => (blocked.has(pane) || !seen(pane)) && working.get(pane) === false && !dealtWith(pane),
        ),
      ),
    );

    // Named, so the notification says which one: "is waiting" alone, with
    // several sessions running, says nothing.
    if (!firstListRef.current) {
      for (const session of turned) {
        if (before.has(session.pane)) continue;
        const who = runningAgent(session) ?? session.command;
        const name = paneLabel(session.title, session.command) || who;
        const what = notificationText(session, who);
        void notify(name, `${what} · ${shorten(session.cwd, homeRef.current)}`, () =>
          onOpenRef.current({
            args: ["attach", session.pane],
            cwd: session.cwd,
            title: session.session,
            pane: session.pane,
          }),
        );
      }
    }
    firstListRef.current = false;

    const pending = pendingAssignRef.current;
    if (pending) {
      const fresh = live.filter((session) => !pending.known.includes(session.pane));
      if (fresh.length === 1) {
        pendingAssignRef.current = null;
        const { id: sessionId } = fresh[0];
        const { workspaceId } = pending;
        void assignSession(sessionId, workspaceId)
          .then(() => setAssignments((current) => ({ ...current, [sessionId]: workspaceId })))
          .catch((cause: unknown) => setFailure(String(cause)));
      }
    }
    watchCreatingRef.current(live);
  }, []);

  // Branch and uncommitted changes per directory, read with the full list
  // and every so often between, never on every poll: `git status` is the
  // slowest thing a row shows.
  const [stats, setStats] = useState<Record<string, DirStats>>({});
  const refreshStats = useCallback((live: SessionInfo[]) => {
    const cwds = [...new Set(live.map(workdirOf))].filter(Boolean);
    void Promise.all(
      cwds.map((cwd) =>
        Promise.resolve()
          .then(() => gitChanges(cwd))
          .then((changes): [string, DirStats] => {
            const counted = changes.files.filter((file) => file.counted);
            return [
              cwd,
              {
                branch: changes.branch,
                commit: changes.commit,
                files: changes.files.length,
                added: counted.reduce((sum, file) => sum + file.added, 0),
                deleted: counted.reduce((sum, file) => sum + file.deleted, 0),
              },
            ];
          })
          .catch(() => null),
      ),
    ).then((found) => {
      const next = Object.fromEntries(found.filter((entry): entry is [string, DirStats] => entry !== null));
      setStats((current) => (JSON.stringify(current) === JSON.stringify(next) ? current : next));
    });
  }, []);

  const refresh = useCallback(async () => {
    try {
      const live = await listSessions();
      takeLive(live);
      refreshStats(live);

      // Reconciling history depends on having just asked for the live list,
      // so this always follows it rather than running in parallel. Its own
      // rows are no longer shown directly — only its cwds, to scope which
      // Claude conversations are worth looking up. Every registered Project's
      // path is included too: a conversation can predate any tmux session
      // Roer ever tracked (or survive one being forgotten, e.g. by a state
      // reset), but a Project the user explicitly attached is always worth
      // checking.
      const past = await listPastSessions();
      const cwds = [
        ...new Set([
          ...live.flatMap((s) => [s.cwd, workdirOf(s)]),
          ...past.map((p) => p.cwd),
          ...projects.map((p) => p.path),
        ]),
      ].filter(Boolean);
      const repoOf = (cwd: string) =>
        Promise.resolve()
          .then(() => gitRepo(cwd))
          .catch(() => null)
          .then((repo) => [cwd, repo] as const);
      const found = new Map(await Promise.all(cwds.map(repoOf)));
      lookedUpRef.current = new Set(cwds);
      // A conversation may have been had in any worktree of a repository
      // known here, and is looked for in all of them.
      const everywhere = [
        ...new Set([...cwds, ...[...found.values()].flatMap((repo) => repo?.worktrees ?? [])]),
      ];
      // Roer's own panes, so a conversation running in one is left to its
      // live row (it comes back with its `pane`) rather than listed again as running outside Roer. A shim too old
      // to say them leaves it unknown, and then any could be in one.
      const pids = live.map((session) => session.pid ?? 0);
      const panes = pids.every((pid) => pid > 0) ? pids : undefined;
      const claude = everywhere.length > 0 ? await listClaudeSessions(everywhere, panes) : [];
      for (const [cwd, repo] of await Promise.all(
        claude.map((thread) => thread.cwd).filter((cwd) => !found.has(cwd)).map(repoOf),
      )) {
        found.set(cwd, repo);
      }
      setPastSessions(claude);
      setConversationCwds((current) => (current.join("\n") === everywhere.join("\n") ? current : everywhere));
      // Grouped by repository, not by checkout: a worktree's sessions sit
      // with the rest of its project, and their rows say which worktree.
      setRoots(Object.fromEntries([...found].map(([cwd, repo]) => [cwd, repo?.main ?? cwd])));
      setRepos(
        Object.fromEntries([...found].filter((entry): entry is [string, Repo] => entry[1] !== null)),
      );
      setFailure(null);
    } catch (cause: unknown) {
      setFailure(String(cause));
    }
  }, [projects, takeLive, refreshStats]);

  homeRef.current = status?.home;

  useEffect(() => {
    void roerStatus()
      .then(setStatus)
      .catch((cause: unknown) => setFailure(String(cause)));
  }, []);

  // Workspaces are independent of the stage, unlike everything `refresh`
  // covers — nothing about a Workspace's own identity depends on which
  // session is active.
  useEffect(() => {
    void refreshWorkspaces();
  }, [refreshWorkspaces]);

  // There is no unfiltered "All" to fall back to, so whenever neither filter
  // points at anything — on launch, or once the selected Workspace or Project
  // is deleted — the first Workspace is selected. The backend always seeds a
  // Default one, so there is a first.
  useEffect(() => {
    if (selectedProjectId !== null) return;
    if (workspaces.some((workspace) => workspace.id === selectedWorkspaceId)) return;
    const first = workspaces[0];
    if (first) setSelectedWorkspaceIdRaw(first.id);
  }, [workspaces, selectedWorkspaceId, selectedProjectId]);

  const selectedWorkspace = workspaces.find((workspace) => workspace.id === selectedWorkspaceId) ?? null;
  const selectedProject = projects.find((project) => project.id === selectedProjectId) ?? null;
  const selectedWorkspaceProjects = selectedWorkspace
    ? selectedWorkspace.projects
        .map((id) => projects.find((project) => project.id === id))
        .filter((project): project is Project => project != null)
    : [];

  // The Projects in view: the one selected, or the selected Workspace's.
  // Their worktrees are listed under the sessions, and a new worktree is
  // made in one of them.
  const projectsInView = selectedProject ? [selectedProject] : selectedWorkspaceProjects;
  /** The selected Workspace's own folder, unless a Project is selected. */
  const folderInView = selectedProject ? undefined : selectedWorkspace?.folder;
  const inViewKey = projectsInView.map((project) => project.path).join("\n");

  // Each Project in view's worktrees, by the Project's path, read from git
  // whenever the stage changes and after anything here makes or removes one.
  const [worktrees, setWorktrees] = useState<Record<string, Worktree[]>>({});
  // Selecting, polling and making or removing a worktree each read the
  // lists; only the latest read's answer is taken, so an older one landing
  // last cannot hide a worktree a newer one found.
  const worktreesRequestRef = useRef(0);
  const refreshWorktrees = useCallback(async () => {
    const request = ++worktreesRequestRef.current;
    const paths = inViewKey ? inViewKey.split("\n") : [];
    const found = await Promise.all(
      paths.map((path) =>
        listWorktrees(path)
          .then((list): [string, Worktree[]] => [path, list])
          .catch((): [string, Worktree[]] => [path, []]),
      ),
    );
    if (request !== worktreesRequestRef.current) return;
    const next = Object.fromEntries(found);
    setWorktrees((current) => (JSON.stringify(current) === JSON.stringify(next) ? current : next));
  }, [inViewKey]);

  useEffect(() => {
    void refreshWorktrees();
  }, [refreshWorktrees, token, activePane]);

  /** Told whether the picker a tab opened (`openPickAgentAt`) started its session, once it closes either way. */
  const pickedRef = useRef<((started: boolean) => void) | null>(null);
  const settlePicker = (started: boolean) => {
    pickedRef.current?.(started);
    pickedRef.current = null;
  };

  /** The picker from its first question, where: ⇧⌘N, and the sidebar's
   * New worktree. */
  const openNewWorktree = () => {
    settlePicker(false);
    setPicker({ step: "where" });
  };

  /** The picker on which agent, the place settled: ⌥⌘T for where a plain
   * New session would go, or a checkout's own + with Option. */
  const openPickAgent = (cwd?: string) => {
    settlePicker(false);
    const at = cwd ?? newSessionCwd();
    if (at) setPicker({ step: "with", cwd: at });
    else setPicker({ step: "where" });
  };

  /** The picker on which agent, for a session in `cwd` started on `prompt`: a tab asking for one, such as
   * Changes for a review by an agent other than the default. True once the session starts; false when the picker
   * is closed without one. */
  const openPickAgentAt = (cwd: string, prompt: string): Promise<boolean> => {
    settlePicker(false);
    setPicker({ step: "with", cwd, prompt });
    return new Promise((resolve) => (pickedRef.current = resolve));
  };

  const cancelPicker = () => {
    settlePicker(false);
    setPicker(null);
  };

  /** Makes the worktree. Rejects with git's own complaint, for the dialog
   * to show without closing; what `.worktreeinclude` could not copy comes
   * back with it, for the dialog to say before the session starts. */
  const handleCreateWorktree = async (projectPath: string, name: string, base: string) => {
    const created = await createWorktree(projectPath, name, base);
    for (const warning of created.warnings) logLine(`worktree: ${warning}`);
    void refreshWorktrees();
    return created;
  };

  /** The picker's last answer: the session, where it settled. */
  const startFromPicker = (cwd: string, agent?: string) => {
    const prompt = picker?.step === "with" ? picker.prompt : undefined;
    setPicker(null);
    startNewSession(cwd, selectedWorkspace, agent, prompt);
    settlePicker(true);
  };

  /** Every checkout the picker offers, the one a plain New session would
   * start in first. */
  const newSessionPlaces = (): Place[] =>
    placesOf(
      projectsInView.length > 0 ? projectsInView : projects,
      worktrees,
      repos,
      newSessionCwd(),
      (path) => shorten(path, status?.home),
      folderInView,
    );

  /** Where a plain New session goes, as the button's tooltip says it. */
  const newSessionPlace = (): string | undefined => {
    if (asksForFolder()) return "a folder you pick";
    const cwd = newSessionCwd();
    if (!cwd) return undefined;
    return newSessionPlaces().find((place) => place.cwd === cwd)?.label ?? shorten(cwd, status?.home);
  };

  /** A new session in a worktree that is already there. */
  const openInWorktree = (worktree: Worktree, agent?: string) =>
    startNewSession(worktree.path, selectedWorkspace, agent);

  /** Remove, from a worktree's row. One question says everything that
   * would go — its folder, uncommitted files, the sessions running in it —
   * and nothing is touched before it is answered; a second one comes only
   * for commits its branch alone has. Its sessions end just before its
   * folder goes, so no shell is left in a directory that is not there. */
  const handleRemoveWorktree = (worktree: Worktree) => {
    const name = worktree.branch ?? worktree.commit;
    const inside = sessions.filter((session) => within(session.cwd, worktree.path));
    // An agent that works in it from a process elsewhere keeps running, but
    // is told about: what it writes there next has nowhere to go.
    const working = sessions.filter((session) => !within(session.cwd, worktree.path) && within(workdirOf(session), worktree.path));
    void uncommittedInWorktree(worktree.path)
      .then(async (files) => {
        const ending =
          inside.length > 0
            ? inside.length === 1
              ? " The session running in it ends."
              : ` The ${inside.length} sessions running in it end.`
            : "";
        const agents =
          working.length > 0
            ? working.length === 1
              ? " The agent of a session working in it keeps running, outside it."
              : ` The agents of ${working.length} sessions working in it keep running, outside it.`
            : "";
        const shown = files.slice(0, 5).join(", ");
        const more = files.length > 5 ? ` and ${files.length - 5} more` : "";
        const lost = files.length > 0 ? ` These files are not in git and are lost with it: ${shown}${more}.` : "";
        const question = `Remove the worktree ${name}? Its folder ${shorten(worktree.path, status?.home)} is deleted.${lost}${ending}${agents}`;
        if (!(await confirmAction(question, "Remove worktree"))) return;
        for (const session of inside) await killSession(session.pane);
        // Forced once the question has named uncommitted work and been
        // answered yes. With none named, anything written since is still
        // refused, and asked about again.
        let removal = await removeWorktree(worktree.path, files.length > 0);
        if (removal.kind === "dirty") {
          const changed = removal.files.slice(0, 5).join(", ");
          const again = await confirmAction(
            `${name} has changed since: ${changed}. Remove it anyway? That work is lost.`,
            "Remove worktree",
          );
          if (!again) return;
          removal = await removeWorktree(worktree.path, true);
        }
        if (removal.kind === "removed" && removal.unmergedBranch) {
          const branch = removal.unmergedBranch;
          const drop = await confirmAction(
            `The branch ${branch} has commits no other branch has. Delete it too? Keep it to open it again later.`,
            "Delete branch",
          );
          // Asked of the main checkout: the worktree's own folder is gone.
          // Git's list names it; before that list is read, or where it could
          // not be, the repository the tree drew this checkout from does.
          const main =
            Object.values(worktrees)
              .find((list) => list.some((other) => other.path === worktree.path))
              ?.find((other) => other.main)?.path ??
            Object.values(repos).find((repo) => repo.worktrees.includes(worktree.path))?.main;
          if (drop && main) await deleteWorktreeBranch(main, branch);
        }
      })
      .catch((cause: unknown) => setFailure(String(cause)))
      .finally(() => {
        void refreshWorktrees();
        void refresh();
      });
  };

  // The Project whose worktrees the cleanup dialog is open on, by its path.
  const [cleanup, setCleanup] = useState<string | null>(null);

  /**
   * Removes one worktree for the cleanup dialog, whose list has already said
   * what goes with it, so nothing more is asked: its sessions end, its folder
   * goes whatever is in it (or git forgets it, with the folder already gone),
   * and the branch Roer made for it too: with `dropBranch` whatever it holds,
   * else only once merged. A branch Roer did not make (one of yours, or
   * `develop`, checked out in it) always stays.
   * The lists are read again once the whole cleanup is done (`finishCleanup`).
   */
  const removeForCleanup = async (projectPath: string, worktree: Worktree, dropBranch: boolean) => {
    const main = worktrees[projectPath]?.find((other) => other.main)?.path ?? projectPath;
    for (const session of sessions.filter((one) => within(one.cwd, worktree.path))) await killSession(session.pane);
    const removal = worktree.missing ? await forgetWorktree(main, worktree.path) : await removeWorktree(worktree.path, true);
    if (removal.kind !== "removed") throw new Error(`${worktree.branch ?? worktree.commit} could not be removed.`);
    // Only ever the branch Roer made: `remove` says it kept one only when Roer made it.
    const leftover = removal.unmergedBranch;
    if (dropBranch && leftover) {
      await deleteWorktreeBranch(main, leftover);
      return { deletedBranch: leftover, keptBranch: null };
    }
    return { deletedBranch: removal.deletedBranch, keptBranch: removal.unmergedBranch };
  };

  const finishCleanup = () => {
    void refreshWorktrees();
    void refresh();
  };

  const handleCreateWorkspace = (name: string) => {
    void createWorkspace(name)
      .then((workspace) => {
        setWorkspaces((current) => [...current, workspace]);
        setSelectedWorkspaceId(workspace.id);
      })
      .catch((cause: unknown) => setFailure(String(cause)));
  };

  const handleRenameWorkspace = (id: string, name: string) => {
    void renameWorkspace(id, name)
      .then((updated) => {
        if (!updated) return;
        setWorkspaces((current) =>
          current.map((workspace) => (workspace.id === updated.id ? updated : workspace)),
        );
      })
      .catch((cause: unknown) => setFailure(String(cause)));
  };

  /** Sets the folder a Workspace stands for, or forgets it with `null`. A
   * folder of repositories the Workspace lacks offers them as its Projects,
   * as adding the folder as a project would. */
  const handleSetWorkspaceFolder = (id: string, folder: string | null) => {
    void setWorkspaceFolder(id, folder)
      .then(async (updated) => {
        if (!updated) return;
        replaced(updated);
        if (!updated.folder) return;
        const has = new Set(
          projects.filter((project) => updated.projects.includes(project.id)).map((project) => project.path),
        );
        const repos = (await gitReposIn(updated.folder).catch(() => [])).filter((repo) => !has.has(repo));
        if (repos.length > 0) setFolderRepos({ path: updated.folder, repos, workspaceId: id, forFolder: true });
      })
      .catch((cause: unknown) => setFailure(String(cause)));
  };

  const handleDeleteWorkspace = (id: string) => {
    void deleteWorkspace(id)
      .then(() => {
        setWorkspaces((current) => current.filter((workspace) => workspace.id !== id));
        setSelectedWorkspaceIdRaw((current) => (current === id ? null : current));
        setAssignments((current) =>
          Object.fromEntries(
            Object.entries(current).filter(([, workspaceId]) => workspaceId !== id),
          ),
        );
      })
      .catch((cause: unknown) => setFailure(String(cause)));
  };

  const handleAssign = (sessionId: string, workspaceId: string | null) => {
    void (workspaceId ? assignSession(sessionId, workspaceId) : unassignSession(sessionId))
      .then(() => {
        setAssignments((current) => {
          if (!workspaceId) {
            const { [sessionId]: _removed, ...rest } = current;
            return rest;
          }
          return { ...current, [sessionId]: workspaceId };
        });
      })
      .catch((cause: unknown) => setFailure(String(cause)));
  };

  /** True once nothing left attached to `projectId` references it — an
   * orphan worth offering to delete from the registry outright. */
  const isOrphaned = (projectId: string, workspaceList: Workspace[]) =>
    !workspaceList.some((workspace) => workspace.projects.includes(projectId));

  /** Registers a Project on its own, with nothing attaching it to a
   * Workspace yet — the Projects tab's own "New project", as opposed to
   * SessionBrowser's create-and-attach flow. */
  const handleCreateProject = (name: string, path: string) => {
    void gitRoot(path)
      .catch(() => null)
      .then((root) => (root ? createProject(name, path) : askAboutFolder(path, {})))
      .then((project) => {
        if (project) known(project);
      })
      .catch((cause: unknown) => setFailure(String(cause)));
  };

  /** Puts a Project just registered (or found registered) in the list. */
  const known = (project: Project) =>
    setProjects((current) => (current.some((existing) => existing.id === project.id) ? current : [...current, project]));

  const replaced = (updated: Workspace) =>
    setWorkspaces((current) => (current.some((workspace) => workspace.id === updated.id)
      ? current.map((workspace) => (workspace.id === updated.id ? updated : workspace))
      : [...current, updated]));

  /**
   * A folder picked to be a project. A repository is one, attached to
   * `workspaceId`; a folder of repositories is asked about, as a Workspace of
   * its own or more of this one; and a folder with none is no project, only
   * somewhere to start a session if that is what it was picked for.
   */
  const addFolder = (path: string, { workspaceId, session }: Omit<FolderRepos, "path" | "repos">) => {
    const workspace = workspaces.find((candidate) => candidate.id === workspaceId) ?? null;
    void gitRoot(path)
      .catch(() => null)
      .then(async (root) => {
        if (!root) return askAboutFolder(path, { workspaceId, session });
        const project = await createProject(folderName(path), path);
        known(project);
        const updated = workspaceId ? await attachProject(workspaceId, project.id) : null;
        if (updated) replaced(updated);
        if (session) startNewSession(path, updated ?? workspace, session.agent, session.prompt);
      })
      .catch((cause: unknown) => setFailure(String(cause)));
  };

  /** What a folder outside every repository leads to: see `addFolder`. */
  const askAboutFolder = async (path: string, rest: Omit<FolderRepos, "path" | "repos">) => {
    const repos = await gitReposIn(path).catch(() => []);
    if (repos.length > 0) {
      setFolderRepos({ path, repos, ...rest });
    } else if (rest.session) {
      startNewSession(path, workspaces.find((candidate) => candidate.id === rest.workspaceId) ?? null, rest.session.agent, rest.session.prompt);
    } else {
      setFailure(
        `${shorten(path, status?.home)} is not a git repository and has none in it, so it cannot be a project. A new session can still start there: New session, then "Attach a folder as a project…".`,
      );
    }
    return null;
  };

  /** The folder question's answer: `repos` as Projects, of a new Workspace
   * named after the folder or of the one it was asked for; then the session
   * it was picked for, in the folder itself, so its agent sees them all. */
  const confirmFolderRepos = async (repos: string[], into: "new" | "same") => {
    const asked = folderRepos;
    setFolderRepos(null);
    if (!asked || repos.length === 0) return;
    try {
      // A new one stands for the folder; one it was added to stays as it was.
      let workspace =
        into === "same"
          ? workspaces.find((candidate) => candidate.id === asked.workspaceId)
          : await createWorkspace(folderName(asked.path)).then(
              async (made) => (await setWorkspaceFolder(made.id, asked.path)) ?? made,
            );
      if (!workspace) return;
      // One at a time: each write reads the registry the last one wrote.
      for (const repo of repos) {
        const project = await createProject(folderName(repo), repo);
        known(project);
        workspace = (await attachProject(workspace.id, project.id)) ?? workspace;
      }
      replaced(workspace);
      setSelectedWorkspaceId(workspace.id);
      if (asked.session) startNewSession(asked.path, workspace, asked.session.agent, asked.session.prompt);
    } catch (cause: unknown) {
      setFailure(String(cause));
    }
  };

  /** Attaches to `workspaceId`, the selected Workspace unless another is
   * named, as the sidebar's menu does for whichever one was right-clicked. */
  const handleAttachExistingProject = (projectId: string, workspaceId = selectedWorkspace?.id) => {
    if (!workspaceId) return;
    void attachProject(workspaceId, projectId)
      .then((updated) => {
        if (!updated) return;
        setWorkspaces((current) =>
          current.map((workspace) => (workspace.id === updated.id ? updated : workspace)),
        );
      })
      .catch((cause: unknown) => setFailure(String(cause)));
  };

  /** Registers a brand new Project (deduped by path on the backend) and
   * attaches it to `workspaceId` (the selected Workspace by default) in one
   * step, or asks about a folder of them: see `addFolder`. */
  const handleAttachNewProject = (path: string, workspaceId = selectedWorkspace?.id) => {
    if (!workspaceId) return;
    addFolder(path, { workspaceId });
  };

  // The Add project dialog, while it is up.
  const [addProject, setAddProject] = useState<AddProjectStart | null>(null);
  const creatingRef = useRef<Creating[]>([]);

  /** The dialog's answer. A clone is made in a terminal pane, where git can
   * ask for a passphrase and say what went wrong; the pane is watched (below)
   * and the project made once git is done there. */
  const handleAddProject = (request: AddProjectRequest) => {
    setAddProject(null);
    const { workspaceId } = request;
    if (request.mode === "folder") {
      void pickFolder().then((picked) => {
        if (typeof picked !== "string") return;
        setSelectedWorkspaceId(workspaceId);
        addFolder(picked, { workspaceId, session: request.session ? {} : undefined });
      });
      return;
    }
    if (request.mode === "known") {
      const project = projects.find((candidate) => candidate.id === request.projectId);
      if (!project) return;
      void attachProject(workspaceId, project.id)
        .then((updated) => {
          if (updated) replaced(updated);
          setSelectedWorkspaceId(workspaceId);
          if (request.session) startNewSession(project.path, updated);
        })
        .catch((cause: unknown) => setFailure(String(cause)));
      return;
    }
    const { dest } = request;
    const command = `git clone ${quoted(request.url)} ${quoted(dest)}`;
    // tmux makes these underscores in a session's name anyway.
    const name = folderName(dest).replace(/[.:]/g, "_");
    openedRef.current += 1;
    const known = sessions.map((session) => session.pane);
    creatingRef.current = [
      ...creatingRef.current,
      { dest, workspaceId, session: request.session, name, known },
    ];
    pendingAssignRef.current = { known, workspaceId };
    try {
      localStorage.setItem(PROJECT_PARENT_KEY, parentOf(dest));
    } catch {
      /* only a convenience */
    }
    onOpen({
      args: ["new", "--shell", "--command", command, name],
      cwd: parentOf(dest),
      title: request.mode === "clone" ? `clone ${name}` : `init ${name}`,
      nonce: `new-${openedRef.current}`,
      known,
    });
  };

  /** Where the dialog offers to put a clone: the Workspace's own
   * folder, else where the last one went, else beside the newest project. */
  const projectParent = (workspaceId: string | undefined): string | undefined => {
    const folder = workspaces.find((workspace) => workspace.id === workspaceId)?.folder;
    if (folder) return folder;
    try {
      const last = localStorage.getItem(PROJECT_PARENT_KEY);
      if (last) return last;
    } catch {
      /* only a convenience */
    }
    const newest = projects[projects.length - 1];
    return newest ? parentOf(newest.path) : status?.home;
  };

  /** Read on every live list: a pane making a project is found by the name
   * it was asked for, then waited on while it runs git. A repository there
   * once it does not, still so in a list read after it was seen, is the
   * project; none, after git ran, is a failure its pane is left open to
   * explain. */
  watchCreatingRef.current = (live) => {
    const now = Date.now();
    for (const pending of creatingRef.current) {
      if (!pending.pane) {
        const fresh = live.filter((session) => !pending.known.includes(session.pane));
        const mine =
          fresh.find((session) => session.session === pending.name || session.session.startsWith(`${pending.name}-`)) ??
          (fresh.length === 1 ? fresh[0] : undefined);
        if (!mine) continue;
        pending.pane = mine.pane;
      }
      const session = live.find((candidate) => candidate.pane === pending.pane);
      if (!session) {
        creatingRef.current = creatingRef.current.filter((other) => other !== pending);
        continue;
      }
      if (/^git(\.exe)?$/i.test(session.command)) {
        pending.ran = true;
        pending.seenAt = undefined;
        continue;
      }
      if (pending.seenAt !== undefined && now - pending.seenAt >= SETTLED_MS) {
        void finishCreating(pending, session.pane);
        continue;
      }
      if (pending.checking || pending.seenAt !== undefined) continue;
      pending.checking = true;
      void madeIn(pending)
        .catch(() => false)
        .then((made) => {
          pending.checking = false;
          if (made) {
            pending.seenAt = Date.now();
          } else if (pending.ran) {
            creatingRef.current = creatingRef.current.filter((other) => other !== pending);
          }
        });
    }
  };

  /** Whether git has made the project. A clone is, once it has checked
   * out a commit: that needs no word from the terminal, which cannot say
   * what runs in it everywhere. A repository there will do once git was
   * seen to run and stop, as for a clone of an empty one. */
  const madeIn = async (pending: Creating): Promise<boolean> => {
    if (await gitCheckedOut(pending.dest)) return true;
    if (!pending.ran) return false;
    const root = await gitRoot(pending.dest);
    return root !== null && baseName(trimmed(root)) === folderName(pending.dest);
  };

  /** The project a pane has made: registered, attached where the dialog
   * said, in view, and its pane, whose output is done with, closed. */
  const finishCreating = async (pending: Creating, pane: string) => {
    if (!creatingRef.current.includes(pending)) return;
    creatingRef.current = creatingRef.current.filter((other) => other !== pending);
    madeRef.current.add(trimmed(pending.dest));
    try {
      const project = await createProject(folderName(pending.dest), pending.dest);
      known(project);
      const workspace = await attachProject(pending.workspaceId, project.id);
      if (workspace) replaced(workspace);
      setSelectedWorkspaceId(pending.workspaceId);
      if (pending.session) startNewSession(pending.dest, workspace);
      await killSession(pane);
    } catch (cause: unknown) {
      setFailure(String(cause));
    }
  };

  // Made from the dialog, so attached where it said: a Workspace whose
  // folder it is in takes it only if the dialog chose that one.
  const madeRef = useRef(new Set<string>());

  /** A Workspace that stands for a folder takes the repositories that turn
   * up in it, cloned there by an agent, say. What was there when the folder
   * was first looked at was asked about then, and a project detached since
   * stays detached: only one never seen before is attached. */
  const attachNewInFolders = async () => {
    const seen = readSeen();
    let changed = false;
    for (const workspace of workspaces) {
      if (!workspace.folder) continue;
      const repos = (await gitReposIn(workspace.folder).catch(() => null))?.map(trimmed);
      if (!repos) continue;
      const key = `${workspace.id}\n${trimmed(workspace.folder)}`;
      const before = seen[key];
      const making = new Set(creatingRef.current.map((pending) => trimmed(pending.dest)));
      // One still being cloned is looked at again once it is done.
      const settled = repos.filter((repo) => !making.has(repo));
      const fresh = before ? settled.filter((repo) => !before.includes(repo) && !madeRef.current.has(repo)) : [];
      if (!before || settled.some((repo) => !before.includes(repo))) {
        seen[key] = [...new Set([...(before ?? []), ...settled])];
        changed = true;
      }
      let current = workspace;
      for (const repo of fresh) {
        try {
          const project = await createProject(folderName(repo), repo);
          known(project);
          logLine(`sessions: ${repo} turned up in ${workspace.folder}, attached to ${workspace.name}`);
          current = (await attachProject(current.id, project.id)) ?? current;
        } catch (cause: unknown) {
          setFailure(String(cause));
        }
      }
      if (current !== workspace) replaced(current);
    }
    if (changed) writeSeen(seen);
  };
  const attachNewInFoldersRef = useRef(attachNewInFolders);
  attachNewInFoldersRef.current = attachNewInFolders;
  const foldersKey = workspaces.map((workspace) => `${workspace.id}=${workspace.folder ?? ""}`).join(",");
  useEffect(() => {
    if (foldersKey) void attachNewInFoldersRef.current();
  }, [foldersKey]);

  const handleDetachProject = (projectId: string) => {
    if (!selectedWorkspace) return;
    void detachProject(selectedWorkspace.id, projectId)
      .then(async (updated) => {
        if (!updated) return;
        const nextWorkspaces = workspaces.map((workspace) =>
          workspace.id === updated.id ? updated : workspace,
        );
        setWorkspaces(nextWorkspaces);
        if (!isOrphaned(projectId, nextWorkspaces)) return;
        const project = projects.find((candidate) => candidate.id === projectId);
        const alsoDelete = await confirmAction(
          `"${project?.name ?? "This project"}" is no longer attached to any Workspace. Delete it too?`,
          "Detach project",
        );
        if (!alsoDelete) return;
        await deleteProject(projectId);
        setProjects((current) => current.filter((candidate) => candidate.id !== projectId));
      })
      .catch((cause: unknown) => setFailure(String(cause)));
  };

  const handleRenameProject = (id: string, name: string) => {
    void renameProject(id, name)
      .then((updated) => {
        if (!updated) return;
        setProjects((current) =>
          current.map((project) => (project.id === updated.id ? updated : project)),
        );
      })
      .catch((cause: unknown) => setFailure(String(cause)));
  };

  const handleDeleteProject = (id: string) => {
    void deleteProject(id)
      .then(() => {
        setProjects((current) => current.filter((project) => project.id !== id));
        setWorkspaces((current) =>
          current.map((workspace) => ({
            ...workspace,
            projects: workspace.projects.filter((projectId) => projectId !== id),
          })),
        );
        setSelectedProjectIdRaw((current) => (current === id ? null : current));
      })
      .catch((cause: unknown) => setFailure(String(cause)));
  };

  // Opening or releasing a session changes what is attached to what, so the
  // badges are stale the moment the stage changes. A pane that has only just
  // become known counts too: a session started here is created by the shim
  // moments after the click, so the list drawn at click time can predate it.
  useEffect(() => {
    void refresh();
  }, [activePane, refresh, token]);

  // Between those, only the live list is read again, often enough to see an
  // agent start and stop: it is one `roer list`, where `refresh` also reads
  // every conversation and git root. A pane that came or went needs those
  // too, so that one is a full refresh.
  useEffect(() => {
    let ticks = 0;
    const timer = window.setInterval(() => {
      ticks += 1;
      void listSessions()
        .then((live) => {
          const panes = [...workingRef.current.keys()];
          const changed =
            live.length !== panes.length ||
            live.some((session) => !workingRef.current.has(session.pane) || !lookedUpRef.current.has(workdirOf(session)));
          if (changed) {
            void refresh();
            return;
          }
          takeLive(live);
          if (ticks % FOLDERS_EVERY === 0) void attachNewInFoldersRef.current();
          if (ticks % STATS_EVERY === 0) {
            refreshStats(live);
            // A checkout can switch branch, or a worktree be made or
            // removed, from a terminal; its heading goes by this list.
            void refreshWorktrees();
          }
        })
        .catch(() => {});
    }, POLL_MS);
    return () => window.clearInterval(timer);
  }, [refresh, refreshStats, refreshWorktrees, takeLive]);

  // Opening a waiting session is seeing it, and so is coming back to the
  // window with it on the stage.
  useEffect(() => {
    const markSeen = () => {
      const pane = activePaneRef.current;
      if (!pane || !waitingRef.current.has(pane) || !document.hasFocus()) return;
      const next = new Set(waitingRef.current);
      next.delete(pane);
      setWaiting(next);
    };
    markSeen();
    window.addEventListener("focus", markSeen);
    return () => window.removeEventListener("focus", markSeen);
  }, [activePane, setWaiting]);

  /** End session, from a row's menu: asked first, since whatever runs in it
   * stops with it, and the more so when an agent is still at work. */
  const handleEndSession = (session: SessionInfo) => {
    const name = paneLabel(session.title, session.command) || (runningAgent(session) ?? session.command);
    const busy = isWorking(session) ? " An agent is still working in it." : "";
    void confirmAction(`End "${name}"?${busy} Everything running in it stops.`, "End session")
      .then(async (confirmed) => {
        if (!confirmed) return;
        await killSession(session.pane);
        await refresh();
      })
      .catch((cause: unknown) => setFailure(String(cause)));
  };

  // The Dock (or taskbar) counts them too, for when Roer is not in front.
  // Outside Tauri there is no window, and asking for one throws.
  useEffect(() => {
    try {
      void getCurrentWindow()
        .setBadgeCount(waiting.size > 0 ? waiting.size : undefined)
        .catch(() => {});
    } catch {
      /* no window */
    }
  }, [waiting]);

  // Counts the sessions opened from here, only so each one is a different
  // request. Two clicks send the same args to the same directory, and without
  // something to tell them apart the stage sees no change and keeps the first
  // terminal mounted.
  const openedRef = useRef(0);

  const startNewSession = (cwd: string | undefined, workspace: Workspace | null, agent?: string, prompt?: string) => {
    openedRef.current += 1;
    const known = sessions.map((session) => session.pane);
    pendingAssignRef.current = workspace ? { known, workspaceId: workspace.id } : null;
    // Remembered only so a later `openNew` (below) in a Workspace with no
    // Projects has somewhere better than home to fall back to — not tied to
    // the view filter, which always starts fresh on launch.
    if (cwd) localStorage.setItem("roer:last-new-session-cwd", cwd);
    // And which of the Workspace's Projects, for the next plain New session
    // in it when nothing on the stage says where.
    const project = cwd ? selectedWorkspaceProjects.find((candidate) => underProject(cwd, candidate)) : undefined;
    if (project) {
      try {
        localStorage.setItem(LAST_PROJECT_KEY, project.path);
      } catch {
        /* only a convenience */
      }
    }
    const args = agent === SHELL ? ["new", "--shell"] : agent ? ["new", "--agent", agent] : ["new"];
    onOpen({
      args: prompt && agent !== SHELL ? [...args, "--prompt", prompt] : args,
      cwd,
      title: "new session",
      nonce: `new-${openedRef.current}`,
      known,
    });
  };

  // `new` rather than `shell`, because `shell` reuses the session for a
  // directory. A plain New session asks only before there is any Project,
  // for the folder that becomes the first, rather than starting in home;
  // else it starts where `newSessionCwd` says, and the picker is for
  // anywhere else.
  //
  // `agent` is an agent's id, or `SHELL` for just a shell; without one the
  // shim starts the default agent. `prompt` is what that agent starts on.
  const openNew = (agent?: string, prompt?: string) => {
    if (!asksForFolder()) {
      startNewSession(newSessionCwd(), selectedWorkspace, agent, prompt);
      return;
    }
    // Answered after the picker closes, by what the hook is by then.
    void pickFolder().then((picked) => {
      if (typeof picked === "string") attachForNewSessionRef.current(picked, agent, prompt);
    });
  };

  /** Whether a plain New session asks for a folder: there is no Project yet,
   * nor a session on the stage to start beside. Read, not loading. */
  const asksForFolder = () =>
    status !== null && selectedWorkspace !== null && projects.length === 0 && !sessions.some((session) => session.pane === activePane);

  /** A session with the default agent in `cwd`, on `prompt`: a tab asking for one, such as Changes for a review. */
  const openNewAt = (cwd: string, prompt: string) => startNewSession(cwd, selectedWorkspace, undefined, prompt);

  /** A session with the default agent in `cwd`: a Project's own heading
   * starting one there. */
  const openNewIn = (cwd: string) => startNewSession(cwd, selectedWorkspace);

  /** A plain terminal in the home folder, for the one who wants no project:
   * an agent there, with no repository to work in, is what nobody asks for. */
  const openNewInHome = () => startNewSession(status?.home, selectedWorkspace, SHELL);

  /** Where a plain New session starts, without asking: the checkout of the
   * session on the stage, if that is among what is in view, so a second
   * agent lands beside the first; else the selected Project; else the
   * selected Workspace's Project that was started in last, or its first;
   * else wherever the last new session went; else home. */
  const newSessionCwd = (): string | undefined => {
    // Asked of the session's own folder, which is what its repository was
    // looked up by; its checkout's root is where the new one starts.
    const onStage = sessions.find((session) => session.pane === activePane);
    const inView = (cwd: string) =>
      (projectsInView.length === 0 && !folderInView) ||
      projectsInView.some((project) => underProject(cwd, project)) ||
      (folderInView !== undefined && within(cwd, folderInView));
    // Picked from the tree, so one of the checkouts it shows, unless the
    // view has changed since.
    const shown = (cwd: string) =>
      projectsInView.some((project) => project.path === cwd || (worktrees[project.path] ?? []).some((one) => one.path === cwd));
    if (treePick && shown(treePick.cwd)) return treePick.cwd;
    const where = onStage && workdirOf(onStage);
    if (where && inView(where)) return repos[where]?.root ?? where;
    if (selectedProject) return selectedProject.path;
    if (selectedWorkspaceProjects.length > 0) {
      return lastProjectAmong(selectedWorkspaceProjects) ?? selectedWorkspaceProjects[0].path;
    }
    return localStorage.getItem("roer:last-new-session-cwd") ?? status?.home;
  };

  /** The dialog's "Attach a new project…": registers the folder as a
   * Project, attaches it to the Workspace the dialog was for, and starts the
   * session in it right away. */
  const attachNewProjectForNewSession = (path: string, agent?: string, prompt?: string) => {
    // Only ever asked from the picker without a tab's prompt: a tab's session does not start this way.
    settlePicker(false);
    setPicker(null);
    addFolder(path, { workspaceId: selectedWorkspace?.id, session: { agent, prompt } });
  };
  const attachForNewSessionRef = useRef(attachNewProjectForNewSession);
  attachForNewSessionRef.current = attachNewProjectForNewSession;

  // Resuming a past conversation goes through the shim's own `resume`, not
  // `new` — the transcript, not just the directory, is what's being
  // reopened, by the CLI that wrote it. One a CLI outside Roer still has
  // open is asked about first: both would go on writing it.
  const openClaudeSession = (session: ClaudeSession) => {
    if (session.gone) {
      void resumeGone(session).catch((cause: unknown) => setFailure(String(cause)));
      return;
    }
    if (session.openElsewhere) {
      void confirmAction(
        `"${session.title}" is running outside Roer, in a terminal or an editor. Resume it here as well? Both would then be writing the one conversation.`,
        "Resume here",
      )
        .then((confirmed) => confirmed && resumeClaudeSession(session))
        .catch((cause: unknown) => setFailure(String(cause)));
      return;
    }
    resumeClaudeSession(session);
  };

  /** The Project a gone conversation's worktree was of: the one git still
   * lists it under, or else one that can still check its branch out (itself,
   * or a remote's of that name), the likeliest by name first (`roer-scroll`
   * is `roer`'s). With the branch, and where it comes from. */
  const homeOfGone = async (
    session: ClaudeSession,
  ): Promise<{ project: Project; branch: string; source: string } | null> => {
    const listed = projects.flatMap((project) =>
      (worktrees[project.path] ?? []).filter((one) => one.path === session.cwd && one.branch).map((one) => ({ project, branch: one.branch! })),
    );
    const branch = listed[0]?.branch ?? session.branch;
    if (!branch) return null;
    const folder = baseName(session.cwd);
    const named = (project: Project) => Number(folder.startsWith(baseName(project.path)));
    const order = listed.length > 0 ? [listed[0].project] : [...projects].sort((a, b) => named(b) - named(a));
    for (const project of order) {
      const source = await restorableWorktree(project.path, branch).catch(() => null);
      if (source) return { project, branch, source };
    }
    return null;
  };

  // A conversation whose folder is gone would start in another one, where
  // its CLI cannot find it: the person would get a bare shell. Its worktree
  // is put back first, when a Project still has its branch and the person
  // agrees; otherwise they are told why it cannot be resumed.
  const resumeGone = async (session: ClaudeSession) => {
    const where = shorten(session.cwd, status?.home);
    const home = await homeOfGone(session);
    if (!home) {
      setFailure(
        `"${session.title}" ran in ${where}, which is not there any more, and no project here has ${
          session.branch ? `its branch, ${session.branch},` : "the branch it was on"
        } to put it back from, nor a remote. Its CLI finds a conversation by its folder, so it cannot be resumed; it can still be read in the preview.`,
      );
      return;
    }
    const agreed = await confirmAction(
      `"${session.title}" ran in ${where}, which is not there any more: a worktree that was removed? Its branch, ${home.branch}, is still in ${home.project.name}${
        home.source === home.branch ? "" : ` as ${home.source}`
      }. Put the worktree back there on that branch, and resume the conversation in it?`,
      "Restore and resume",
    );
    if (!agreed) return;
    await restoreWorktree(home.project.path, session.cwd, home.branch);
    void refreshWorktrees();
    resumeClaudeSession(session);
  };

  const resumeClaudeSession = (session: ClaudeSession) => {
    openedRef.current += 1;
    const agent = session.agent && session.agent !== "claude" ? ["--agent", session.agent] : [];
    onOpen({
      args: ["resume", session.id, ...agent],
      cwd: session.cwd,
      title: session.title,
      nonce: `resume-${openedRef.current}`,
      known: sessions.map((s) => s.pane),
    });
  };

  // Under the Project's folder, or under the same folder of another
  // worktree of its repository: the same project, checked out twice.
  const within = (cwd: string, path: string) => cwd === path || cwd.startsWith(`${path}/`);
  const underProject = (cwd: string, project: Project) => {
    if (within(cwd, project.path)) return true;
    const theirs = repos[project.path];
    const ours = repos[cwd];
    if (!theirs || !ours || theirs.main !== ours.main || !within(project.path, theirs.root)) return false;
    return within(cwd, ours.root + project.path.slice(theirs.root.length));
  };

  // A Workspace's view is the union of what its own attached Projects cover
  // and whatever was explicitly assigned — a session under an attached
  // Project's path belongs here without anyone having to tag it by hand, the
  // same way selecting the Project itself would show it.
  const underWorkspace = (cwd: string, id: string, workspace: Workspace) =>
    assignments[id] === workspace.id ||
    (workspace.folder !== undefined && within(cwd, workspace.folder)) ||
    selectedWorkspaceProjects.some((project) => underProject(cwd, project)) ||
    (workspace.id === workspaces[0]?.id && !coveredByAny(cwd, id));

  // Default, the first Workspace, also takes whatever no Workspace covers, so
  // a session is always listed somewhere. Without that, a fresh install —
  // one Default with no Projects — lists nothing at all, however many
  // sessions are running.
  const coveredByAny = (cwd: string, id: string) =>
    workspaces.some((workspace) => assignments[id] === workspace.id) ||
    workspaces.some((workspace) => workspace.folder !== undefined && within(cwd, workspace.folder)) ||
    workspaces.some((workspace) =>
      workspace.projects.some((projectId) => {
        const project = projects.find((candidate) => candidate.id === projectId);
        return project != null && underProject(cwd, project);
      }),
    );

  // A resumed conversation's tmux session (`<dir>-resume`, `-resume-2`, ...):
  // scaffolding the shim creates so the resume is teleportable. Once its
  // agent has quit, the conversation's own row stands for it, and the shell
  // left behind is not worth a row. While the agent runs it is the only row
  // there is — a conversation being had is never offered for resuming — so
  // it is listed like any other session.
  const isResumeScaffold = (session: SessionInfo) =>
    /-resume(-\d+)?$/.test(session.session) && !runningAgent(session);

  const visibleSessions = (
    selectedProject
      ? sessions.filter((session) => underProject(session.cwd, selectedProject))
      : selectedWorkspace
        ? sessions.filter((session) => underWorkspace(session.cwd, session.id, selectedWorkspace))
        : sessions
  ).filter((session) => !isResumeScaffold(session));
  // Search looks past the selected Workspace: finding a session is the
  // point when you don't know where it is.
  const allSessions = sessions.filter((session) => !isResumeScaffold(session));

  // Codex keeps no record of which conversations are still running, as
  // Claude Code does, so one open in a live session would be listed twice:
  // live, and again as a past one to resume. Its pane carries the thread's
  // name, which is how the live one is recognised — cut short as a past
  // one's title is, at 80 characters.
  const clipped = (title: string) => {
    const chars = [...title.trim()];
    return chars.length <= 80 ? chars.join("") : `${chars.slice(0, 80).join("")}…`;
  };
  const liveThreads = new Set(
    sessions
      .filter((session) => runningAgent(session) === "codex")
      .map((session) => `${session.cwd}\0${clipped(paneLabel(session.title, session.command))}`),
  );
  const claudeSessions = pastSessions.filter(
    (past) => past.pane === undefined && (past.agent !== "codex" || !liveThreads.has(`${past.cwd}\0${past.title}`)),
  );
  // The conversation each of Roer's panes has open, by the pane's process: what its live row can show. The
  // latest, should two say the same pane; the list comes newest first.
  const paneConversations = useMemo(() => {
    const byPane = new Map<number, ClaudeSession>();
    for (const past of pastSessions) if (past.pane && !byPane.has(past.pane)) byPane.set(past.pane, past);
    return byPane;
  }, [pastSessions]);

  const visibleClaudeSessions = selectedProject
    ? claudeSessions.filter((session) => underProject(session.cwd, selectedProject))
    : selectedWorkspace
      ? claudeSessions.filter((session) => underWorkspace(session.cwd, session.id, selectedWorkspace))
      : claudeSessions;

  return {
    status,
    failure,
    workspaces,
    projects,
    assignments,
    selectedWorkspaceId,
    setSelectedWorkspaceId,
    selectedWorkspace,
    selectedWorkspaceProjects,
    selectedProjectId,
    setSelectedProjectId,
    selectedProject,
    treePick,
    setTreePick,
    handleCreateWorkspace,
    handleRenameWorkspace,
    handleDeleteWorkspace,
    handleSetWorkspaceFolder,
    handleAssign,
    handleCreateProject,
    handleAttachExistingProject,
    handleAttachNewProject,
    handleDetachProject,
    handleRenameProject,
    handleDeleteProject,
    roots,
    repos,
    waiting,
    stats,
    handleEndSession,
    allSessions,
    claudeSessions,
    paneConversations,
    conversationCwds,
    visibleSessions,
    visibleClaudeSessions,
    activePane,
    openNew,
    openNewAt,
    openNewInHome,
    openNewIn,
    asksForFolder,
    newSessionCwd,
    projectsInView,
    folderInView,
    worktrees,
    picker,
    openNewWorktree,
    openPickAgent,
    openPickAgentAt,
    cancelPicker,
    handleCreateWorktree,
    startFromPicker,
    newSessionPlaces,
    newSessionPlace,
    openInWorktree,
    handleRemoveWorktree,
    cleanup,
    openCleanup: (projectPath: string) => setCleanup(projectPath),
    closeCleanup: () => setCleanup(null),
    removeForCleanup,
    finishCleanup,
    /** How many live sessions run in a worktree, which end with it. */
    sessionsIn: (worktree: Worktree) => sessions.filter((one) => within(one.cwd, worktree.path)).length,
    attachNewProjectForNewSession,
    folderRepos,
    confirmFolderRepos,
    cancelFolderRepos: () => setFolderRepos(null),
    addProject,
    openAddProject: (start: AddProjectStart = {}) =>
      setAddProject({ ...start, workspaceId: start.workspaceId ?? selectedWorkspace?.id ?? workspaces[0]?.id }),
    closeAddProject: () => setAddProject(null),
    handleAddProject,
    projectParent,
    openClaudeSession,
    refresh,
  };
}

/** The Project a new session last started in, of those a Workspace has. */
const LAST_PROJECT_KEY = "roer:last-new-session-project";

/** The last Project picked, if it is one of `projects`. */
function lastProjectAmong(projects: Project[]): string | undefined {
  try {
    const last = localStorage.getItem(LAST_PROJECT_KEY);
    return projects.some((project) => project.path === last) ? (last ?? undefined) : undefined;
  } catch {
    return undefined;
  }
}

/** How long after a prompt began its agent may still be drawing it: output
 * past this, for a wait older than the window, is taken as its answer. */
const PRINTED_AFTER_MS = 3000;

/** How often the live list is read for agents starting and stopping. */
const POLL_MS = 3000;

/** Every how many polls the branches and changes are read again. */
const STATS_EVERY = 10;

/** How long after a clone looks done a list must be read to say it is: far
 * longer than `roer list` takes, so that list was asked for after the look. */
const SETTLED_MS = 1000;

/** Every how many polls Workspace folders are looked in for new repositories. */
const FOLDERS_EVERY = 4;

/** Where the last clone went, offered for the next. */
const PROJECT_PARENT_KEY = "roer:new-project-parent";

/** Per Workspace and folder, the repositories already seen in it. */
const FOLDER_SEEN_KEY = "roer:folder-repos-seen";

function readSeen(): Record<string, string[]> {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(FOLDER_SEEN_KEY) ?? "{}");
    return parsed && typeof parsed === "object" ? (parsed as Record<string, string[]>) : {};
  } catch {
    return {};
  }
}

function writeSeen(seen: Record<string, string[]>) {
  try {
    localStorage.setItem(FOLDER_SEEN_KEY, JSON.stringify(seen));
  } catch {
    /* seen again next time, and still not attached: there is no record to differ from */
  }
}

const trimmed = (path: string) => path.replace(/[\\/]+$/, "");

/** The folder a path is in. */
const parentOf = (path: string) => {
  const clean = trimmed(path);
  const cut = Math.max(clean.lastIndexOf("/"), clean.lastIndexOf("\\"));
  return cut > 0 ? clean.slice(0, cut) : clean;
};

/** One word to a shell, in single quotes; the dialog lets through no quote of its own. */
const quoted = (text: string) => `'${text}'`;

/** What `openNew` takes to start a session with just a shell. */
export const SHELL = "--shell";

export type SessionBrowserState = ReturnType<typeof useSessionBrowser>;
