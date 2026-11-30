import { ChevronDown, ChevronRight, Ellipsis, Plus } from "lucide-react";
import { useState, type ReactNode } from "react";

import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import type { Repo } from "./lib/git";
import type { Worktree } from "./lib/worktrees";
import type { Project } from "./lib/projects";
import { FirstProject } from "./FirstProject";
import type { ClaudeSession, SessionInfo } from "./lib/pty";
import { SPLIT_PLACES, type SplitPlace } from "./lib/split";
import type { DirStats, SessionBrowserState } from "./lib/useSessionBrowser";
import type { Workspace } from "./lib/workspaces";
import { buildTree, checkoutName, folderLabel, workdirOf } from "./lib/checkouts";
import { Conversations } from "./Conversations";
import { useFolded } from "./lib/folded";

export interface OpenRequest {
  args: string[];
  cwd?: string;
  title: string;
  /** Known when a session is opened by pane, which is how the list and a
   * teleport both do it. A brand new session has no pane until tmux makes one. */
  pane?: string;
  /** Tells one brand new session apart from the next. The shim names them
   * itself, so `args` is identical every time and cannot do it. */
  nonce?: string;
  /** The panes that already existed, for a session that has none yet: the
   * one tmux makes for it is the one that was not in this list. */
  known?: string[];
}

/** A session's directory, in the form a person recognises it. */
export function shorten(cwd: string, home: string | undefined): string {
  if (!cwd) return "";
  if (home && cwd === home) return "~";
  if (home && cwd.startsWith(`${home}/`)) return `~${cwd.slice(home.length)}`;
  return cwd;
}

/**
 * The shortest trailing slice of each path that no other path in the list
 * shares, so two checkouts both called `roer` read as `IdeaProjects/roer`
 * and `worktrees/roer` instead of two identical headings.
 */
export function distinctLabels(paths: string[]): Map<string, string> {
  const parts = new Map(paths.map((path) => [path, path.replace(/\/+$/, "").split("/")]));
  const tail = (of: string[], n: number) => of.slice(-n).join("/");
  const labels = new Map<string, string>();
  for (const [path, segments] of parts) {
    let depth = 1;
    while (
      depth < segments.length &&
      [...parts].some(
        ([other, theirs]) => other !== path && tail(theirs, depth) === tail(segments, depth),
      )
    ) {
      depth += 1;
    }
    labels.set(path, tail(segments, depth) || path);
  }
  return labels;
}

/**
 * The pane's title as a label, or "" when it says nothing the row doesn't.
 * Claude Code prefixes it with a spinner glyph that changes as it works.
 */
export function paneLabel(title: string | undefined, command: string): string {
  const text = (title ?? "").replace(/^[^\p{L}\p{N}]+/u, "").trim();
  return text === command ? "" : text;
}

/** How recently an agent that titles nothing must have printed to count as
 * at work: its spinner redraws several times a second while it works, and
 * it falls quiet once it waits. Longer than the list's poll, so one quiet
 * moment between reads is not taken for a stop. */
export const ACTIVE_SECS = 5;

/** How long a session its hooks call working may go without printing before
 * it is taken for stopped: Claude Code runs no hook when Esc interrupts a
 * turn, so `working` outlives it. Its spinner and timer redraw for as long
 * as it really works, a slow tool included, so this only outlasts a stall. */
export const HOOKED_QUIET_SECS = 30;

/**
 * Whether the agent in the pane is at work. Best is what its own hooks said,
 * which Claude Code and Junie started by roer have, short of a `working` that
 * has gone quiet for too long to be true. Without them, Claude Code still says
 * so in its title: a braille spinner frame while it works, `✳` once it waits
 * for input. Any other agent is at work while it keeps printing. Never true
 * for a shell or anything else that is not an agent, whose output means
 * nothing of the kind.
 */
export function isWorking(session: SessionInfo, now = Date.now() / 1000): boolean {
  // A turn interrupted with Esc never says so; its silence does. The title
  // can lag a turn that has just begun, so it does not count against a hook.
  if (session.state === "working") return !session.activity || now - session.activity <= HOOKED_QUIET_SECS;
  if (session.state) return false;
  const title = session.title ?? "";
  if (/^[\u2801-\u28ff]/u.test(title)) return true;
  if (/^\u2733/u.test(title)) return false;
  if (!runningAgent(session)) return false;
  return !!session.activity && now - session.activity <= ACTIVE_SECS;
}

/** Whether all there is to go by is the agent's output: no hooks, and no
 * spinner or `✳` in its title. */
export function toldByOutput(session: SessionInfo): boolean {
  return !session.state && !/^[\u2801-\u28ff\u2733]/u.test(session.title ?? "");
}

/** Whether the agent is held up on you — a permission prompt, a question —
 * rather than done with its turn. Only its hooks can tell those apart. */
export function needsYou(session: SessionInfo): boolean {
  return session.state === "waiting";
}

/** What a session's hooks last said it is waiting on, or what its turn
 * ended on, as a row and a notification say it; `null` when they said
 * nothing. */
export function rowNote(session: SessionInfo): string | null {
  const note = session.note?.trim();
  if (!note) return null;
  return session.state === "done" ? `Done: ${note}` : note;
}

/** What a notification about a session says: that it needs you or
 * finished, never in the agent's own words. A notification can be read
 * where the terminal cannot, on a shared screen or in the system's history,
 * and those words can hold anything the agent saw; what it waits on is
 * under its row, in Roer. */
export function notificationText(session: SessionInfo, who: string): string {
  const name = who ? who[0].toUpperCase() + who.slice(1) : who;
  if (session.state === "waiting") return `${name} needs you`;
  if (session.state === "done") return `${name} finished`;
  return `${name} is waiting for you`;
}

/** Where a live row goes in its group: what is held up on you, what has
 * finished and waits, what is at work, then the rest, each the most
 * recently opened first. */
export function liveRank(session: SessionInfo, waiting: ReadonlySet<string>): number {
  if (waiting.has(session.pane)) return needsYou(session) ? 0 : 1;
  return isWorking(session) ? 2 : 3;
}

/** The CLIs roer knows, by the command tmux reports for them. */
const AGENT_COMMANDS = new Set(["claude", "codex", "pi", "junie"]);

/** Who is running in the session, when that is known to be an agent: the one
 * roer started, which the shim names only while it runs, or a CLI started by
 * hand. `null` for anything else — a shell, an editor, a dev server —
 * nothing a prompt should ever be typed into. */
export function runningAgent(session: SessionInfo): string | null {
  if (session.agent) return session.agent;
  return AGENT_COMMANDS.has(session.command) ? session.command : null;
}


/** A live row's name: what the agent says it is doing, when it says, with
 * who is doing it beside it; otherwise just who. That is the agent roer
 * started, by the name it was saved under, while it runs — most agents never
 * title their pane, and a CLI runs as `node` as often as not — and the
 * command, named exactly as the terminal would show it, once only the shell
 * is left. The session's own name (`roer-2`) says only which directory it is
 * in, which the group headings show wherever there is more than one, so it
 * is left to the row's tooltip. */
export function LiveName({ session }: { session: SessionInfo }) {
  const who = runningAgent(session) ?? session.command;
  const label = paneLabel(session.title, session.command);
  return label && label !== who ? (
    <>
      <strong>{label}</strong>
      <span className="muted">{who}</span>
    </>
  ) : (
    <strong>{who}</strong>
  );
}

/** Live rows in the order they matter: waiting, working, the rest, each
 * the most recently opened first. Past conversations stay after them, as
 * they were. */
function byRank(items: SessionEntry[], waiting: ReadonlySet<string>): SessionEntry[] {
  const rank = (entry: SessionEntry) => (entry.kind === "live" ? liveRank(entry.session, waiting) : 4);
  const opened = (entry: SessionEntry) => (entry.kind === "live" ? (entry.session.opened ?? 0) : 0);
  return items
    .map((entry, index) => ({ entry, index }))
    .sort((a, b) => rank(a.entry) - rank(b.entry) || opened(b.entry) - opened(a.entry) || a.index - b.index)
    .map(({ entry }) => entry);
}

/** What tells one row from the next without opening it: the branch, what
 * is uncommitted on it, and when the session last printed anything. */
function RowMeta({
  session,
  stats,
  worktree,
}: {
  session: SessionInfo;
  stats: DirStats | undefined;
  worktree: string | null;
}) {
  const parts: ReactNode[] = [];
  // What the checkout is on now, read again every so often: a session can
  // switch branch. A detached one goes by its commit, never the word, which
  // on a row says nobody holds the session. A linked worktree's folder only
  // when there is neither, and nothing at all outside a repository.
  const head = checkoutLabel(stats, worktree);
  if (head) {
    parts.push(
      <span key="head" className={worktree ? "worktree" : undefined} title={head.title}>
        {head.text}
      </span>,
    );
  }
  if (stats && stats.files > 0) {
    parts.push(
      <span key="changes" className="counts" title={`${stats.files} ${stats.files === 1 ? "file" : "files"} changed`}>
        <span className="plus">+{stats.added}</span> <span className="minus">−{stats.deleted}</span>
      </span>,
    );
  }
  if (session.activity) parts.push(<span key="age">{relativeAge(session.activity)}</span>);
  return parts.length > 0 ? <span className="row-meta">{parts}</span> : null;
}

/** What a row names its checkout by: its branch, else its commit, else a
 * linked worktree's folder; `null` with none of them. */
export function checkoutLabel(
  stats: DirStats | undefined,
  worktree: string | null,
): { text: string; title: string } | null {
  const where = worktree ? ` in the worktree ${worktree}` : "";
  if (stats?.branch && stats.branch !== "(detached)") return { text: stats.branch, title: `On ${stats.branch}${where}` };
  if (stats?.commit) return { text: stats.commit, title: `No branch: at commit ${stats.commit}${where}` };
  if (worktree) return { text: worktree, title: `In the worktree ${worktree}` };
  return null;
}

/** A linked worktree's folder name, for a row grouped with the main
 * checkout's; `null` in the main checkout or outside a repository. */
function worktreeName(repo: Repo | undefined): string | null {
  if (!repo || repo.root === repo.main) return null;
  return repo.root.replace(/\/+$/, "").split("/").pop() ?? repo.root;
}

/** How long ago a past conversation was last updated, roughly. */
export function relativeAge(updatedAt: number): string {
  const seconds = Math.max(0, Math.floor(Date.now() / 1000) - updatedAt);
  if (seconds < 60) return "just now";
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}

/** A heading's worth of the list: a Project in view, or a repository (or
 * plain folder) outside them, and its checkouts with what is in each. */
interface Section {
  key: string;
  /** A Project in view's, rather than a repository's outside them. */
  project: boolean;
  /** The Project it is, for its heading's actions; not for the folder. */
  projectId?: string;
  heading: string;
  /** What the heading's tooltip shows. */
  path: string;
  checkouts: Array<{
    key: string;
    /** `null` outside a Project, where there is one checkout to a folder. */
    label: string | null;
    linked: boolean;
    entries: SessionEntry[];
  }>;
}

/**
 * The list in the sidebar's shape: by Project, then by checkout, with past
 * conversations beside the live sessions of the checkout they were had in.
 * What no Project in view holds is grouped by its repository, as before
 * there were Projects to go by.
 */
function sessionSections(
  projects: Project[],
  worktrees: Record<string, Worktree[]>,
  repos: Record<string, Repo>,
  roots: Record<string, string>,
  entries: SessionEntry[],
  waiting: ReadonlySet<string>,
  folder?: string,
): Section[] {
  const tree = buildTree(projects, worktrees, repos, entries, (entry) => workdirOf(entry.session), (list) => byRank(list, waiting), folder);
  // Every Project in view has its group, running anything or not: the list
  // is the Workspace's Projects, with what runs in each under it.
  const sections: Section[] = tree.projects
    .map((node) => ({
      key: `project-${node.project.id}`,
      project: true,
      projectId: node.project.id,
      heading: node.project.name,
      path: node.project.path,
      checkouts: node.checkouts
        .filter((checkout) => checkout.items.length > 0)
        .map((checkout) => ({
          key: checkout.worktree.path,
          label: checkoutName(checkout.worktree),
          linked: !checkout.worktree.main,
          entries: checkout.items,
        })),
    }));

  // The Workspace's own folder, after its Projects, as in the sidebar.
  if (folder && tree.inFolder.length > 0) {
    sections.push({
      key: `folder-${folder}`,
      project: true,
      heading: folderLabel(folder),
      path: folder,
      checkouts: [{ key: folder, label: "all projects", linked: false, entries: tree.inFolder }],
    });
  }

  const loose = new Map<string, SessionEntry[]>();
  for (const entry of tree.elsewhere) {
    const root = roots[workdirOf(entry.session)] ?? workdirOf(entry.session);
    loose.set(root, [...(loose.get(root) ?? []), entry]);
  }
  const labels = distinctLabels([...loose.keys()]);
  for (const [root, list] of loose) {
    sections.push({
      key: `root-${root}`,
      project: false,
      heading: labels.get(root) ?? root,
      path: root,
      checkouts: [{ key: root, label: null, linked: false, entries: list }],
    });
  }
  return sections;
}

/** One row in the merged list: a live tmux session or a resumable Claude
 * conversation, tagged so a single group can render either kind. */
type SessionEntry =
  | { kind: "live"; session: SessionInfo }
  | { kind: "resume"; session: ClaudeSession };

/**
 * The explicit-assignment path a session or conversation outside any
 * attached Project still needs: right-click to put it in a Workspace (or
 * take it out), the same interaction the Workspace/Project rows themselves
 * use for rename/delete.
 */
const BESIDE_WORDS: Record<SplitPlace, string> = { left: "To the left", right: "To the right", above: "Above", below: "Below" };

/** What opens a live session: attaching its pane. */
export const attachRequest = (session: SessionInfo): OpenRequest => ({
  args: ["attach", session.pane],
  cwd: session.cwd,
  title: session.session,
  pane: session.pane,
});

export function AssignMenu({
  sessionId,
  workspaces,
  assignedTo,
  handleAssign,
  onEnd,
  onBeside,
  onShowChanges,
  children,
}: {
  sessionId: string;
  workspaces: Workspace[];
  assignedTo: string | undefined;
  handleAssign: (sessionId: string, workspaceId: string | null) => void;
  /** A live session's End session; a past conversation has none. */
  onEnd?: () => void;
  /** A live session's Open beside: in a pane of its own, at a place of the
   * pane with the keyboard. Left out for the session that is on the stage. */
  onBeside?: (place: SplitPlace) => void;
  /** Changes about this session, wherever Changes is: see App's `showTabFor`. */
  onShowChanges?: () => void;
  children: ReactNode;
}) {
  if (workspaces.length === 0 && !assignedTo && !onEnd && !onBeside && !onShowChanges) return <>{children}</>;
  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>{children}</ContextMenuTrigger>
      <ContextMenuContent>
        {onShowChanges ? <ContextMenuItem onSelect={onShowChanges}>Show Changes for this session</ContextMenuItem> : null}
        {onBeside ? (
          <>
            <ContextMenuSub>
              <ContextMenuSubTrigger>Open beside</ContextMenuSubTrigger>
              <ContextMenuSubContent>
                {SPLIT_PLACES.map(({ place }) => (
                  <ContextMenuItem key={place} onSelect={() => onBeside(place)}>
                    {BESIDE_WORDS[place]}
                  </ContextMenuItem>
                ))}
              </ContextMenuSubContent>
            </ContextMenuSub>
          </>
        ) : null}
        {(onBeside || onShowChanges) && (workspaces.length > 0 || assignedTo || onEnd) ? <ContextMenuSeparator /> : null}
        {workspaces.map((workspace) => (
          <ContextMenuItem
            key={workspace.id}
            disabled={assignedTo === workspace.id}
            onSelect={() => handleAssign(sessionId, workspace.id)}
          >
            Assign to {workspace.name}
          </ContextMenuItem>
        ))}
        {workspaces.length > 0 && assignedTo ? <ContextMenuSeparator /> : null}
        {assignedTo ? (
          <ContextMenuItem onSelect={() => handleAssign(sessionId, null)}>
            Remove from {workspaces.find((workspace) => workspace.id === assignedTo)?.name ?? "Workspace"}
          </ContextMenuItem>
        ) : null}
        {onEnd ? (
          <>
            {workspaces.length > 0 || assignedTo ? <ContextMenuSeparator /> : null}
            <ContextMenuItem variant="destructive" onSelect={onEnd}>
              End session…
            </ContextMenuItem>
          </>
        ) : null}
      </ContextMenuContent>
    </ContextMenu>
  );
}

export type SessionBrowserProps = Pick<
  SessionBrowserState,
  | "status"
  | "workspaces"
  | "projects"
  | "assignments"
  | "selectedWorkspace"
  | "selectedWorkspaceProjects"
  | "handleAssign"
  | "openAddProject"
  | "handleAddProject"
  | "openNewInHome"
  | "handleDetachProject"
  | "handleRenameProject"
  | "openNewIn"
  | "openPickAgent"
  | "roots"
  | "repos"
  | "waiting"
  | "stats"
  | "handleEndSession"
  | "visibleSessions"
  | "visibleClaudeSessions"
  | "activePane"
  | "openClaudeSession"
  | "conversationCwds"
  | "refresh"
  | "projectsInView"
  | "folderInView"
  | "worktrees"
> & {
  onOpen: (request: OpenRequest) => void;
  /** Opens a live session in a pane of its own. */
  onOpenBeside?: (request: OpenRequest, place: SplitPlace) => void;
  /** Shows Changes about a live session. */
  onShowChanges?: (session: SessionInfo) => void;
};

/**
 * The right side: the sessions and Claude conversations the selected
 * Workspace (or Project) filters to, plus its attached Projects. What
 * extensions add is docked under it, in `WorkspaceSections`. Which Workspace is selected lives in the sidebar; this is
 * everything that selection changes.
 */
export function SessionBrowser({
  status,
  workspaces,
  projects,
  assignments,
  selectedWorkspace,
  selectedWorkspaceProjects,
  handleAssign,
  openAddProject,
  handleAddProject,
  openNewInHome,
  handleDetachProject,
  handleRenameProject,
  openNewIn,
  openPickAgent,
  roots,
  repos,
  waiting,
  stats,
  handleEndSession,
  visibleSessions,
  visibleClaudeSessions,
  activePane,
  openClaudeSession,
  conversationCwds,
  refresh,
  projectsInView,
  folderInView,
  worktrees,
  onOpen,
  onOpenBeside,
  onShowChanges,
}: SessionBrowserProps) {
  // What is running, by checkout. Past conversations are a timeline of
  // their own below: there can be hundreds, and they are come back to by
  // what and when more than by where.
  const entries: SessionEntry[] = visibleSessions.map((session): SessionEntry => ({ kind: "live", session }));
  const sections = sessionSections(projectsInView, worktrees, repos, roots, entries, waiting, folderInView);
  // Under a row that waits on you, or finished while you were away: what for, without opening it.
  const shownNote = (session: SessionInfo) =>
    session.pane !== activePane && waiting.has(session.pane) && !isWorking(session) && rowNote(session) !== null;
  // A Project's group is always two levels, Project then checkout, as the
  // sidebar's tree is. A repository outside the Projects in view needs a
  // heading only beside others.
  const headed = (section: Section) => section.project || sections.length > 1;
  const [folded, toggleFold] = useFolded("roer:folded-groups");

  /** A group's heading, folding what is under it. Folded, it says how much
   * is hidden and whether any of it waits on you. */
  const foldHead = (
    key: string,
    heading: ReactNode,
    inside: SessionEntry[],
    level: 3 | 4,
    className: string,
    title: string,
    actions?: ReactNode,
    /** Said after the heading, outside the button that folds it. */
    note?: string,
  ) => {
    const open = !folded.has(key);
    const Tag = level === 3 ? "h3" : "h4";
    const waits = inside.some((entry) => entry.kind === "live" && waiting.has(entry.session.pane));
    return (
      <div className={`fold-head level-${level}`}>
        <Tag className={className} title={title}>
          <button type="button" className="fold" aria-expanded={open} onClick={() => toggleFold(key)}>
            {open ? <ChevronDown size={12} aria-hidden="true" /> : <ChevronRight size={12} aria-hidden="true" />}
            {heading}
          </button>
        </Tag>
        {note ? <span className="group-path">{note}</span> : null}
        {open ? null : (
          <span className="fold-count" title={`${inside.length} hidden`}>
            {inside.length}
            {waits ? (
              <>
                <span className="fold-dot" aria-hidden="true" />
                <span className="sr-only">, one waiting</span>
              </>
            ) : null}
          </span>
        )}
        {actions}
      </div>
    );
  };

  // The Project whose heading is a name field for the moment.
  const [renaming, setRenaming] = useState<{ id: string; name: string } | null>(null);
  const submitRename = () => {
    const name = renaming?.name.trim();
    if (renaming && name) handleRenameProject(renaming.id, name);
    setRenaming(null);
  };

  /** What a Project's heading does to it: start a session there (with ⌥,
   * pick the agent), and the rest from its menu. */
  const projectActions = (section: Section) => {
    const project = projects.find((candidate) => candidate.id === section.projectId);
    if (!project) return null;
    return (
      <span className="group-actions">
        <button
          type="button"
          className="tree-action"
          aria-label={`Start a session in ${project.name}`}
          title={`Start a session in ${shorten(project.path, status?.home)} (with ⌥, pick the agent)`}
          onClick={(event) => (event.altKey ? openPickAgent(project.path) : openNewIn(project.path))}
        >
          <Plus size={13} aria-hidden="true" />
        </button>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button type="button" className="tree-action" aria-label={`More for ${project.name}`}>
              <Ellipsis size={13} aria-hidden="true" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem onSelect={() => openPickAgent(project.path)}>Start a session with…</DropdownMenuItem>
            <DropdownMenuItem onSelect={() => setRenaming({ id: project.id, name: project.name })}>Rename…</DropdownMenuItem>
            {selectedWorkspace ? (
              <>
                <DropdownMenuSeparator />
                <DropdownMenuItem variant="destructive" onSelect={() => handleDetachProject(project.id)}>
                  Detach from {selectedWorkspace.name}
                </DropdownMenuItem>
              </>
            ) : null}
          </DropdownMenuContent>
        </DropdownMenu>
      </span>
    );
  };

  // What no Project holds comes after them, under a heading of its own.
  const firstLoose = sections.findIndex((section) => !section.project);

  return (
    <nav className="sessions-view" aria-label="Workspace">
      {/* Without a project New session asks where to go. The Workspace is
        there once both are read, so this never flashes. */}
      {selectedWorkspace && projects.length === 0 ? (
        <FirstProject
          onClone={() => openAddProject({ workspaceId: selectedWorkspace.id, mode: "clone" })}
          onFolder={() => handleAddProject({ mode: "folder", workspaceId: selectedWorkspace.id, session: true })}
          onHome={openNewInHome}
          compact={visibleSessions.length > 0}
        />
      ) : selectedWorkspace && selectedWorkspaceProjects.length === 0 && !selectedWorkspace.folder ? (
        <p className="notice">
          {selectedWorkspace.name} has no project yet, so its new sessions have nowhere of their own to start.{" "}
          <button type="button" className="link" onClick={() => openAddProject({ workspaceId: selectedWorkspace.id })}>
            Add a project…
          </button>
        </p>
      ) : null}

      <h2>
        {sections.some((section) => section.projectId) ? "Projects" : "Sessions"}
        <span className="heading-actions">
          {/* Atop the list it adds to. */}
          {selectedWorkspace && projects.length > 0 ? (
            <button
              type="button"
              className="link"
              onClick={() => openAddProject({ workspaceId: selectedWorkspace.id })}
            >
              + Add project
            </button>
          ) : null}
          <button type="button" className="link" onClick={() => void refresh()}>
            Refresh
          </button>
        </span>
      </h2>

      {sections.length === 0 ? (
        <p className="muted">
          {selectedWorkspace ? (
            "Nothing running in this Workspace's projects yet."
          ) : (
            <>
              Nothing running yet. Start one here, or run <code>roer</code> in a terminal and
              teleport it over with the skill.
            </>
          )}
        </p>
      ) : (
        sections.map((section, index) => (
          <div key={section.key} className={section.project ? "project-group" : undefined}>
            {index === firstLoose && firstLoose > 0 ? <h2 className="elsewhere">Elsewhere</h2> : null}
            {renaming && renaming.id === section.projectId ? (
              <div className="fold-head level-3">
                <input
                  className="workspace-input group-rename"
                  aria-label="Project name"
                  value={renaming.name}
                  autoFocus
                  onChange={(event) => setRenaming({ ...renaming, name: event.target.value })}
                  onBlur={submitRename}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") submitRename();
                    if (event.key === "Escape") setRenaming(null);
                  }}
                />
              </div>
            ) : headed(section)
              ? foldHead(
                  section.key,
                  section.heading,
                  section.checkouts.flatMap((checkout) => checkout.entries),
                  3,
                  "group",
                  shorten(section.path, status?.home),
                  section.projectId ? projectActions(section) : undefined,
                  section.projectId ? shorten(section.path, status?.home) : undefined,
                )
              : null}
            {section.projectId && section.checkouts.length === 0 && !folded.has(section.key) ? (
              <p className="muted nothing-running">Nothing running</p>
            ) : null}
            {headed(section) && folded.has(section.key) ? null : section.checkouts.map((checkout) => {
            const key = `${section.key}|${checkout.key}`;
            return (
            <div key={checkout.key} className={checkout.label ? "checkout-group" : undefined}>
            {checkout.label
              ? foldHead(
                  key,
                  checkout.label,
                  checkout.entries,
                  4,
                  checkout.linked ? "checkout linked" : "checkout",
                  shorten(checkout.key, status?.home),
                )
              : null}
            {checkout.label && folded.has(key) ? null : (
            <ul>
              {checkout.entries.map((entry) =>
                entry.kind === "live" ? (
                  <li key={`live-${entry.session.pane}`}>
                    <AssignMenu
                      sessionId={entry.session.id}
                      workspaces={workspaces}
                      assignedTo={assignments[entry.session.id]}
                      handleAssign={handleAssign}
                      onEnd={() => handleEndSession(entry.session)}
                      onBeside={
                        onOpenBeside && entry.session.pane !== activePane
                          ? (place) => onOpenBeside(attachRequest(entry.session), place)
                          : undefined
                      }
                      onShowChanges={onShowChanges ? () => onShowChanges(entry.session) : undefined}
                    >
                      <span className="workspace-row">
                        <button
                          type="button"
                          className={[
                            "row",
                            entry.session.pane === activePane ? "active" : "",
                            shownNote(entry.session) ? "noted" : "",
                          ]
                            .filter(Boolean)
                            .join(" ")}
                          aria-current={entry.session.pane === activePane ? "true" : undefined}
                          title={`${entry.session.session} — ${shorten(entry.session.cwd, status?.home)}`}
                          onClick={() => onOpen(attachRequest(entry.session))}
                        >
                          <span className="row-line">
                          <LiveName session={entry.session} />
                          <RowMeta
                            session={entry.session}
                            stats={stats[workdirOf(entry.session)]}
                            worktree={worktreeName(repos[workdirOf(entry.session)])}
                          />
                          {entry.session.pane === activePane ? null : isWorking(entry.session) ? (
                            <span className="badge working">working</span>
                          ) : waiting.has(entry.session.pane) ? (
                            needsYou(entry.session) ? (
                              <span className="badge needs" title={entry.session.note || undefined}>
                                needs you
                              </span>
                            ) : (
                              <span className="badge waiting">waiting</span>
                            )
                          ) : null}
                          {/* Attaching takes a session over from whoever holds it,
                              which may be a terminal or another window of this app. */}
                          <span
                            className={
                              entry.session.pane === activePane
                                ? "badge here"
                                : entry.session.attached
                                  ? "badge held"
                                  : "badge free"
                            }
                          >
                            {entry.session.pane === activePane
                              ? "open here"
                              : entry.session.attached
                                ? "attached"
                                : "detached"}
                          </span>
                          </span>
                          {shownNote(entry.session) ? (
                            <span className="row-note" title={rowNote(entry.session) ?? undefined}>
                              {rowNote(entry.session)}
                            </span>
                          ) : null}
                        </button>
                      </span>
                    </AssignMenu>
                  </li>
                ) : (
                  <li key={`resume-${entry.session.id}`}>
                    <AssignMenu
                      sessionId={entry.session.id}
                      workspaces={workspaces}
                      assignedTo={assignments[entry.session.id]}
                      handleAssign={handleAssign}
                    >
                      <span className="workspace-row">
                        <button
                          type="button"
                          className="row"
                          onClick={() => openClaudeSession(entry.session)}
                        >
                          <strong>{entry.session.title}</strong>
                          {/* Named the same way live rows name themselves: the
                              agent that will run, not an icon for it. */}
                          <span className="muted">{entry.session.agent ?? "claude"}</span>
                          <span className="badge resume">{relativeAge(entry.session.updatedAt)}</span>
                      </button>
                    </span>
                    </AssignMenu>
                  </li>
                ),
              )}
            </ul>
            )}
            </div>
            );
            })}
          </div>
        ))
      )}

      <Conversations
        conversations={visibleClaudeSessions}
        cwds={conversationCwds}
        repos={repos}
        worktrees={worktrees}
        projects={projectsInView}
        home={status?.home}
        workspaces={workspaces}
        assignments={assignments}
        handleAssign={handleAssign}
        onOpen={openClaudeSession}
      />

    </nav>
  );
}
