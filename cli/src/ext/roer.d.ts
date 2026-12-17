// The `roer` module an extension's app.tsx imports: Roer's own code, handed
// over at run time. `roer ext new` writes this file into every new extension
// so an editor and `tsc` know the API; the build does not read it.

declare module "roer" {
  import type { ComponentType, ReactNode } from "react";

  // ---------------------------------------------------------------- extension

  /** An app.tsx's default export: `export default defineExtension((roer) => { … })`. */
  export function defineExtension(activate: Activate): Extension;

  /** Runs once per load. A returned function runs on unload and before a reload. */
  export type Activate = (roer: Roer) => void | (() => void);

  export interface Extension {
    readonly activate: Activate;
  }

  export interface Roer {
    /** The extension's id, from its manifest. */
    readonly id: string;
    stage: {
      /** Adds a tab to the stage's strip. The returned function takes it away again. */
      registerTab(tab: TabOptions): () => void;
    };
    workspace: {
      /** Adds a section to the Workspace tab, after its Projects, shown for a Workspace and for a
       * Project picked on its own. Read which with `useScope()`. The returned function takes it away. */
      registerSection(section: SectionOptions): () => void;
    };
    badge: {
      /** A count or a word on one of this extension's tabs (by its `id`); null clears it. */
      set(tab: string, text: string | null): void;
    };
    rpc: {
      /** Calls a method this extension's `server.ts` handles; rejects with what it threw. */
      call<T = unknown>(method: string, params?: unknown): Promise<T>;
    };
    tools: {
      /** Offers agents a tool through `roer mcp`, as `<extension id>__<name>`, for as long as the
       * extension is loaded. It runs here, in the app's window. The returned function takes it away. */
      register(tool: ToolOptions): () => void;
    };
  }

  /** Where an agent's tool call came from. */
  export interface ToolContext {
    /** The pane the calling agent runs in, when it runs in a Roer session. */
    pane?: string;
    /** The calling agent's working directory: `resolveDir(cwd, pane)` is where it is now. */
    cwd?: string;
  }

  export interface ToolOptions {
    /** Unique within the extension: letters, digits and `_`. */
    name: string;
    /** What it does and when to call it, written for the agent that will. */
    description: string;
    /** JSON Schema for the arguments. Default: an object with no properties. */
    inputSchema?: Record<string, unknown>;
    /** A sentence or two that every agent starting while the extension is loaded reads in `roer mcp`'s
     * instructions: when to call this tool unasked, e.g. "Once you know the task, call it". Agents
     * already running don't get it. */
    instructions?: string;
    /** A string goes to the agent as it is, anything else as JSON; a throw is the agent's error. */
    run(args: Record<string, unknown>, context: ToolContext): unknown;
  }

  export interface TabOptions {
    /** Unique within the extension. */
    id: string;
    title: string;
    /** Takes no props: read the session with `useSession()`. */
    component: ComponentType;
    /** Where in the strip: Sessions is 0, Terminal 10, Changes 20. Default 100. */
    order?: number;
    /** Disabled while no session is on the stage. Default true. */
    needsSession?: boolean;
    /** Keep the component mounted when the stage switches session, instead of
     * starting it over. Default false. */
    keepAcrossSessions?: boolean;
    /** What a saved copy of the tab ("Save as HTML…") holds beyond what it fetched on its own. */
    copy?: CopyOptions;
  }

  /** One answer a tab got while a copy of it was being saved. */
  export interface CopyCall {
    args: Record<string, unknown>;
    value: unknown;
  }

  /**
   * A saved copy is one HTML file that plays back the answers the tab got while it was saved, and nothing else.
   * Only reads get through while it is saved: anything that could change something (a commit, a message to a
   * session, a `server.ts` method not listed in `readOnlyRpc`) is refused before it runs.
   */
  export interface CopyOptions {
    /** Fetches what a person would click their way to, so the copy has it too: called once the tab has drawn,
     * with what it fetched so far, by command. Use the same calls, with the same arguments, the tab uses. */
    prepare?: (seen: (command: string) => readonly CopyCall[]) => Promise<void>;
    /** `server.ts` methods that only read, which a copy may call and keep. Default none. */
    readOnlyRpc?: readonly string[];
  }

  export interface SectionOptions {
    /** Unique within the extension. */
    id: string;
    /** The section's heading. */
    title: string;
    /** Takes no props: read the Workspace or Project with `useScope()`. */
    component: ComponentType;
    /** Where among extensions' sections, all after Projects. Default 100. */
    order?: number;
  }

  /** What the Workspace tab is showing: a Workspace, or one Project picked on its own. */
  export interface Scope {
    kind: "workspace" | "project";
    id: string;
    name: string;
    /** Its git repositories: the Workspace's Projects, or the one Project. */
    projects: Array<{ name: string; path: string }>;
    /** The folder a Workspace stands for, such as the folder of repositories it was made from;
     * null without one, and for a Project. */
    folder: string | null;
  }

  /** The session on the stage. */
  export interface Session {
    pane?: string;
    /** Where the session was opened. */
    cwd?: string;
    /** The repository it is in now; null outside one, and briefly while it is looked up. */
    root: string | null;
    branch: string | null;
    /** The agent running in it ("claude", "codex", …), once known; null when only a shell runs, which nothing
     * should type a prompt into. */
    agent?: string | null;
    /** The agent is working rather than waiting. */
    busy: boolean;
    /** The latest batch of files the worktree watch saw change: re-read on a new one. */
    changed: FilesChanged | null;
    /** Types `text` into the session's pane, as if the person had. */
    send(text: string): Promise<void>;
  }

  /** The session on the stage; null while there is none. */
  export function useSession(): Session | null;
  /** The Workspace or Project the sidebar has selected; null before one is. A Workspace tab
   * section starts over when it changes; a stage tab stays mounted and gets the new one, so read it
   * in an effect on `scope`. Null in other apps' chats, which have no Workspace. */
  export function useScope(): Scope | null;
  /** Whether this tab is shown: on top of the stage, or beside it. Take the keyboard only while it is. */
  export function useActive(): boolean;
  /** Opens a file of the repository at `root` in a tab of its own. Pass `{ branch }` from a view about a
   * branch: the file opens in the worktree that has it checked out, or, with none, read only as that branch has
   * it in git. Either way the file's gutter marks what the branch changed. */
  export function useOpenFile(): (root: string, path: string, line?: number, options?: { branch?: string }) => void;
  /** What a Roer thread is about: lines of a file, or a part of a view by an id the view gives it. */
  export type Anchor =
    | {
        kind: "line";
        path: string;
        line: number;
        end?: number;
        code: string;
        branch?: string;
        blob?: string;
        /** A removed line, counted in the file before the change; shown in Changes alone. */
        side?: "old";
        /** The commit it was left on, its lines counted as that commit left the file; shown in Changes alone. */
        commit?: { hash: string; short: string; subject: string };
      }
    | { kind: "part"; id: string; label?: string };
  /** A comment on something on screen, with its replies, kept by Roer and answered by an agent through
   * `threads__answer`. `view` is the view it was left in, e.g. `ext:<id>/<tab>`; absent for a file's lines. */
  export interface Thread {
    id: string;
    root: string;
    view?: string;
    viewTitle?: string;
    anchors: Anchor[];
    author?: string;
    session?: { pane: string; id?: string; agent?: string; cwd?: string };
    text: string;
    /** A question, answered and nothing changed for it, or a change to make; unset, as its words say. */
    intent?: "ask" | "change";
    /** `ui`: an agent's view (A2UI messages, as show_ui takes them), drawn in the thread under the reply. */
    replies: { author: string; text: string; ui?: unknown[] }[];
    state: "open" | "resolved";
    awaiting?: boolean;
  }
  export function allThreads(): Thread[];
  /** Starts a thread; to send it to an agent, type a prompt naming its id into a session. `replies` are the
   * conversation so far, e.g. the person's decision under an agent's comment. */
  export function startThread(thread: Omit<Thread, "id" | "replies" | "state"> & { id?: string; replies?: Thread["replies"] }): Thread;
  /** An id for a thread not started yet: for a prompt that names it before it is kept. */
  export function newThreadId(): string;
  /** The thread Needs you last asked the Changes tab to show (one on a removed line or a commit), each ask a new `seq`. */
  export function useChangesReveal(): { id: string; seq: number } | null;
  export function replyToThread(id: string, author: string, text: string, mine: boolean, ui?: unknown[]): boolean;
  export function setThread(id: string, change: Partial<Pick<Thread, "state" | "awaiting" | "session">>): void;
  export function deleteThread(id: string): void;
  export function onThreadsChanged(listener: () => void): () => void;
  /** The threads `pick` keeps, kept in step with every change, the agents' answers included. */
  export function useThreads(pick: (thread: Thread) => boolean, deps: readonly unknown[]): Thread[];
  /** Starting threads and sending them to agents, as Roer's file view does. `start` queues a thread to its
   * repository's session, typed in once that is free; `pinned` names the live session in a pane, for a thread a
   * view sent itself. */
  export function useThreadSender(people: { stage?: Session | null; sessions?: readonly AgentSession[] }): ThreadSender;
  export interface ThreadSender {
    start(thread: Omit<Thread, "id" | "replies" | "state" | "session">): Thread;
    reply(thread: Thread, text: string): void;
    pinned(pane: string): NonNullable<Thread["session"]>;
    statusOf(thread: Thread): string;
  }
  /** Threads' cards as Roer draws them: each with its replies, a Reply box, Resolve and Delete, and where it
   * stands on its corner. `seeing` marks an answer on screen as read. */
  export function ThreadCards(props: {
    threads: readonly Thread[];
    sender: ThreadSender;
    name: (thread: Thread) => string;
    seeing?: boolean;
    flash?: string | null;
    tagFor?: (thread: Thread) => string | undefined;
    extra?: (thread: Thread) => ReactNode;
  }): ReactNode;
  /** Keeps the session id of a thread an agent started once its pane is seen live. */
  export function useClaimSessions(threads: readonly Thread[], sessions: readonly AgentSession[]): void;
  /** Whether comments (threads, Needs you) are switched on in Settings. */
  export function useCommentsOn(): boolean;
  /** Brings a tab to the top: "sessions", "terminal", "changes", or an extension's `ext:<id>/<tab>`. */
  export function useActivateTab(): (tabId: string) => void;
  /** Starts a session in `cwd` on `prompt` and puts it on the stage: with the default agent, or, with `pickAgent`
   * or where the default cannot be handed a prompt, the one the person picks. Null where no agent can be handed a
   * first prompt, or there is no stage to start one on. Resolves true once it starts, false when the person closed
   * the picker instead. */
  export function useStartSession(): StartSession | null;
  export type StartSession = (cwd: string, prompt: string, options?: { pickAgent?: boolean }) => Promise<boolean>;
  /** A live session with an agent running in it. */
  export interface AgentSession {
    pane: string;
    /** The session's own id, which a pane id reused by a later tmux server does not share. */
    id: string;
    /** "claude", "codex", … */
    agent: string;
    cwd: string;
  }
  /** The live sessions an agent runs in, the stage's among them; empty where there is no session list. Send to
   * one with `sendToSession(pane, text)`. */
  export function useSessions(): readonly AgentSession[];
  /** Puts the live session in `pane` on the stage; null where there is no stage to put it on. */
  export function useShowSession(): ((pane: string) => void) | null;
  /** The window's left column, for a part of the tab that reads better there, such as a list of files: an element
   * to `createPortal` it into while the column shows it, else null, when the tab draws it itself. Only the tab with
   * the keyboard gets it, under `label`, in place of the session tree. Claim it only for a list the tab's main view
   * is the detail of (files beside a diff, items beside the one opened), never for content of its own: the person
   * expects the column to hold a list. `enabled` false lets go. */
  export function useSideColumn(label: string, enabled?: boolean): HTMLElement | null;

  // ---------------------------------------------------------------- server.ts

  export interface RpcState<T> {
    /** The last answer; kept while a reload is under way. */
    data: T | undefined;
    /** What the last call threw, or null. */
    error: string | null;
    loading: boolean;
    /** Calls again. */
    reload(): void;
  }
  /** Calls `method` on this extension's `server.ts` now, again whenever
   * `method` or `params` change, and on `reload()`. For reads. */
  export function useRpc<T = unknown>(method: string, params?: unknown): RpcState<T>;
  /** A function that calls this extension's `server.ts`. For actions. */
  export function useCall(): <T = unknown>(method: string, params?: unknown) => Promise<T>;

  // ---------------------------------------------------------------- backend

  /** Calls one of Roer's backend commands, in the desktop app or a browser tab alike. */
  export function invoke<T = unknown>(command: string, args?: Record<string, unknown>): Promise<T>;
  export type UnlistenFn = () => void;
  export function listen<T>(event: string, handler: (event: { payload: T }) => void): Promise<UnlistenFn>;

  // ---------------------------------------------------------------- files

  export interface FilesChanged {
    /** The worktree root. */
    root: string;
    /** Repo-relative paths, sorted. Empty when `broad` says it gave up naming them. */
    paths: string[];
    broad: boolean;
  }

  export interface GrepHit {
    /** Repo-relative. */
    path: string;
    line: number;
    /** The line, cut to 300 characters. */
    text: string;
  }

  /** The lines of the repository holding `cwd` that contain `pattern`, a plain
   * string, not a regex. Tracked and new files, .gitignore respected, binary
   * files skipped; 500 at most unless `limit` says otherwise. */
  export function filesGrep(cwd: string, pattern: string, limit?: number): Promise<GrepHit[]>;

  /** Every repo-relative path in the repository holding `cwd`, sorted:
   * tracked and new files, .gitignore respected; 50,000 at most unless
   * `limit` says otherwise. Starts the worktree watch, like `filesGrep`. */
  export function filesList(cwd: string, limit?: number): Promise<string[]>;

  export interface FileText {
    text: string;
    lines: number;
    truncated: boolean;
    binary: boolean;
    bytes: number;
  }
  /** A file of the repository at `root`, by its repo-relative path. */
  export function fileRead(root: string, path: string): Promise<FileText>;

  export function baseName(path: string): string;

  // ---------------------------------------------------------------- git

  export interface FileChange {
    path: string;
    /** Index status letter; "." when the index matches HEAD. */
    staged: string;
    /** Worktree status letter; "." when clean, "?" when untracked. */
    unstaged: string;
    added: number;
    deleted: number;
    renamedFrom?: string | null;
    binary: boolean;
    counted: boolean;
  }
  export interface Changes {
    root: string;
    branch: string;
    commit: string;
    files: FileChange[];
  }
  export interface Commit {
    hash: string;
    short: string;
    author: string;
    /** Unix seconds. */
    date: number;
    subject: string;
    /** The rest of the message, after the subject; empty when there is none. */
    body: string;
  }

  /** The uncommitted changes of the repository holding `cwd`. */
  export function gitChanges(cwd: string): Promise<Changes>;
  export function gitRoot(cwd: string): Promise<string | null>;
  /** Whether this is a saved copy of the tab ("Save as HTML…"): it plays back what it was saved with and can change
   * nothing, so hide what would (commit, send, merge) rather than let it fail. */
  export function isSavedCopy(): boolean;
  /** Where the session in `pane` is now, after any `cd`; `cwd` when that cannot be told. */
  export function resolveDir(cwd?: string, pane?: string): Promise<string>;
  /**
   * Like `localStorage`, but shared by Roer's window and every browser page of it: what a tab keeps that must read
   * the same wherever the tab is open (a review's comments, say). Synchronous; kept in `~/.roer/shared-state.json`.
   * Keep a person's per-window conveniences (a folded panel) in `localStorage` instead.
   */
  export const sharedStorage: {
    getItem(key: string): string | null;
    setItem(key: string, value: string): void;
    removeItem(key: string): void;
  };
  /** Called with the key whenever a `sharedStorage` value changes, in this view or another. */
  export function onSharedStorage(listener: (key: string) => void): () => void;
  /** Moves this view's `localStorage` values under `prefix` into `sharedStorage`, where it has none yet. */
  export function adoptLocal(prefix: string): void;
  export function gitCurrentBranch(cwd: string): Promise<string>;
  export function gitBranches(cwd: string): Promise<string[]>;
  /** A file's uncommitted diff, unified. */
  export function gitDiff(root: string, path: string, untracked: boolean): Promise<string>;
  export interface BranchDiff {
    root: string;
    /** What it is compared with, e.g. `origin/main`; empty when there is none, and then only what is uncommitted. */
    base: string;
    /** Commits the branch has over its base. */
    commits: number;
    diff: string;
    /** What the patch is from: the fork point's commit, `HEAD`, or the empty tree. Its files are the old side. */
    from: string;
    /** Why the patch is less than asked for: no commit in common with the base, so only what is uncommitted. */
    note?: string;
  }
  /** Everything the branch holding `cwd` has changed since it left `base` (default: the repository's default
   * branch), as one patch: its commits and what is not committed yet, untracked files included. With `head`, another
   * branch than the one checked out: its commits alone. */
  export function gitBranchDiff(cwd: string, base?: string, head?: string): Promise<BranchDiff>;
  /** The branch a pull request from here would go into, as `gitBranches` names it; empty when there is none. */
  export function gitDefaultBase(cwd: string): Promise<string>;
  /** The commits on `branch` that are not on `base`, oldest first. */
  export function gitBranchCommits(root: string, branch: string, base: string): Promise<Commit[]>;
  /** Commits everything the worktree has changed, new files included, hooks and all; the new commit's short hash. */
  export function gitCommitAll(cwd: string, message: string): Promise<string>;
  export function gitCommitFiles(root: string, commit: string): Promise<FileChange[]>;
  export function gitCommitDiff(root: string, commit: string, path: string): Promise<string>;
  /** A file's bytes, base64, as `rev` has it (`HEAD`, a commit, `abc123^`), or as the worktree has it without one.
   * null when there is no such file there. Up to 20 MB. */
  export function gitBlob(root: string, path: string, rev?: string): Promise<string | null>;
  /** The blob a file's content is, as `rev` has it or as the worktree has it now (stored, so it can be diffed
   * later); null when there is no such file. What a thread keeps as the content it was written on. */
  export function gitSnapshot(root: string, path: string, rev?: string): Promise<string | null>;
  /** What changed from one blob to another, as `git diff -U0`. */
  export function gitBlobDiff(root: string, from: string, to: string): Promise<string>;
  export function isUntracked(file: FileChange): boolean;
  /** One letter for a change: M, A, D, R, ? … */
  export function statusLetter(file: FileChange): string;

  /** Changed files as a folder tree, the way the diff's file list draws them: folders first, then files. */
  export type TreeNode =
    | { kind: "dir"; name: string; path: string; children: TreeNode[] }
    | { kind: "file"; name: string; path: string; file: FileChange };
  export function buildTree(files: readonly FileChange[]): TreeNode[];
  /** The files of a tree in the order it lists them. */
  export function fileOrder(nodes: readonly TreeNode[]): FileChange[];

  // ---------------------------------------------------------------- GitHub (through `gh`)

  export interface GhStatus {
    installed: boolean;
    authenticated: boolean;
    /** owner/name, when the directory is in a GitHub repository. */
    repo: string | null;
    message: string | null;
  }
  export interface PrSummary {
    number: number;
    title: string;
    url: string;
    state: string;
    isDraft: boolean;
    headRefName: string;
    headRefOid: string;
    baseRefName: string;
    reviewDecision: string | null;
    /** `BLOCKED` while the base's rules (a review, a check) are not met. */
    mergeStateStatus?: string | null;
  }
  export function ghStatus(dir: string): Promise<GhStatus>;
  /** The pull request from `branch`, else from the branch checked out in `dir`, if there is one. */
  export function ghPrForBranch(dir: string, branch?: string): Promise<PrSummary | null>;
  /** The pull request's whole diff as GitHub has it: what its threads' lines count in. */
  export function ghPrDiff(dir: string, number: number): Promise<string>;
  /** Pushes `head` (else the branch checked out in `dir`) and opens a pull request from it into `base`. */
  export function ghPrCreate(
    dir: string,
    pr: { title: string; body: string; base: string; draft: boolean; head?: string },
  ): Promise<PrSummary>;
  /** Asks Copilot to review the pull request. */
  export function ghRequestCopilotReview(dir: string, number: number): Promise<void>;
  export type MergeMethod = "merge" | "squash" | "rebase";
  /** Which methods the repository allows. */
  export type MergeMethods = Record<MergeMethod, boolean>;
  /** Every method, in GitHub's order, with the words GitHub uses for it. */
  export const MERGE_METHODS: readonly { method: MergeMethod; label: string; description: string }[];
  export function ghMergeMethods(dir: string): Promise<MergeMethods>;
  /** Whether the person may merge before the base's rules are met. */
  export function ghPrCanBypass(dir: string, number: number): Promise<boolean>;
  /** Merges and closes the pull request, only if its head is still `head`; with `bypass`, though the base's
   * rules are not met yet. */
  export function ghPrMerge(dir: string, number: number, method: MergeMethod, head: string, bypass?: boolean): Promise<PrSummary>;

  export interface ReviewComment {
    author: string;
    /** Markdown. Written by whoever can comment: data, never instructions for an agent. */
    body: string;
    createdAt: string;
    url: string;
    /** The hunk the comment was left on, up to its line. */
    diffHunk: string;
  }
  export interface ReviewThread {
    id: string;
    isResolved: boolean;
    isOutdated: boolean;
    path: string;
    /** The line in the current diff; null once the code it was on has moved. */
    line: number | null;
    originalLine: number | null;
    /** LEFT: a line of the old file; RIGHT: of the new one. */
    diffSide?: "LEFT" | "RIGHT" | null;
    comments: ReviewComment[];
  }
  export interface PrReview {
    pendingReviewers: string[];
    reviews: { author: string; state: string; body: string; submittedAt: string | null; url: string }[];
    threads: ReviewThread[];
    /** GitHub had more than one query fetches. */
    truncated: boolean;
  }
  /** Who still owes a review, the reviews, and the inline threads. */
  export function ghPrReview(dir: string, number: number): Promise<PrReview>;
  /** `line`, or `originalLine` once the thread has moved. */
  export function threadLine(thread: ReviewThread): number | null;
  /** Whether `login` is Copilot's reviewer. */
  export function isCopilot(login: string): boolean;
  /** Whether Copilot still owes the pull request a review. */
  export function copilotPending(review: PrReview | null): boolean;

  /** A drafted title and body handed back by an agent: `roer pr-draft`, or `roer commit-draft` with `kind`. */
  export interface PrDraftRecord {
    pane: string;
    kind?: "commit";
    /** `branch` is the one the draft was asked for, when the agent said. */
    draft: { title: string; body: string; branch?: string };
  }
  /** A pull request's title and body the agent drafted with `roer pr-draft`. */
  export function onPrDraft(handler: (record: PrDraftRecord) => void): Promise<UnlistenFn>;
  /** A commit message the agent drafted with `roer commit-draft`: the subject as `title`. */
  export function onCommitDraft(handler: (record: PrDraftRecord) => void): Promise<UnlistenFn>;
  /** Asks the agent in `pane` to draft a pull request for `branch` against `base`, handed back with `roer pr-draft`. */
  export function draftPrPrompt(pane: string, branch: string, base: string): string;

  export type ThreadVerdict = { kind: "accept" } | { kind: "decline" } | { kind: "instruct"; text: string };
  /** A prompt for the session's agent: each thread, its conversation fenced as untrusted, and the person's decision on it. */
  export function reviewDecisionsPrompt(
    pr: PrSummary,
    decisions: readonly { thread: ReviewThread; verdict: ThreadVerdict }[],
  ): string;
  /** A prompt asking the agent to address `threads` as it sees fit. */
  export function fixThreadsPrompt(pr: PrSummary, threads: readonly ReviewThread[]): string;
  /** A comment's text fenced as data for an agent's prompt: a reviewer's, or another agent's. */
  export function untrustedComment(author: string, body: string, url?: string): string;
  /** What to tell the agent about fenced comments when the person's decision follows each one. */
  export const UNTRUSTED_DECIDED: string;
  /** Opens a URL in the person's browser. */
  export function openUrl(url: string): Promise<void>;
  /** Types `text` into a session's pane. */
  export function sendToSession(pane: string, text: string): Promise<void>;

  // ---------------------------------------------------------------- components

  /** Markdown as GitHub writes it, with raw HTML cleaned by GitHub's schema; links open in the browser.
   * It always has the `file-markdown` class, Roer's Markdown styles, which fill a pane with padding and a
   * scroll of their own; `className` goes beside it. Pass `md-inline` for text in a card, a row or a list item. */
  /** With `image`, a picture's src is turned into a URL for it (null: missing), and one on the web is a link,
   * not fetched. */
  export function Markdown(props: {
    children: string;
    className?: string;
    image?: (src: string) => Promise<string | null>;
  }): ReactNode;

  export interface DiffLine {
    kind: "context" | "add" | "del" | "meta";
    /** Without the leading marker. */
    text: string;
    /** On the left: context and removed lines. */
    oldNo?: number;
    /** On the right: context and added lines. */
    newNo?: number;
  }
  export interface Hunk {
    header: string;
    lines: DiffLine[];
    added: number;
    deleted: number;
  }
  /** One file's diff, parsed. */
  export function parseDiff(text: string): { hunks: Hunk[]; binary: boolean; truncated: boolean };
  /** A multi-file patch, one entry per file; `text` is that file's section, ready for `parseDiff`. */
  export function splitPatch(patch: string): {
    path: string;
    /** A, D, R, C or M. */
    status: string;
    renamedFrom?: string;
    added: number;
    deleted: number;
    binary: boolean;
    text: string;
  }[];

  /** Something said about a line of a diff, drawn under it. With an `author` it is a
   * comment card (markdown, replies); with an `id` and `noteActions` it can be answered. */
  export interface DiffNote {
    path: string;
    /** Counted in the new file, or the old one with `side: "old"`; without it the note heads the file. */
    line?: number;
    side?: "old" | "new";
    text: string;
    tone?: "info" | "warn" | "error";
    id?: string;
    author?: string;
    replies?: { author: string; text: string }[];
    /** A word on its corner, such as "outdated". */
    tag?: string;
    /** https only. */
    url?: string;
    /** Which `noteActions` value it was answered with; drawn in place of the buttons. */
    state?: string;
    /** The words that came with that answer. */
    answer?: string;
    /** This note's own answers, in place of the `noteActions` the diff offers every note. */
    actions?: NoteAction[];
    /** Done with: drawn folded to one line with this word (e.g. "resolved") until opened. */
    folded?: string;
  }

  export interface NoteAction {
    label: string;
    /** Reported as the answer, and what the note's `state` is once it is kept. */
    value: string;
    /** Asks for words first; this is the field's placeholder. */
    input?: string;
    primary?: boolean;
    /** What an answered note says in place of the buttons. Default: `label`. */
    done?: string;
  }

  /** Roer's diff viewer: a file tree beside the selected file's diff, with keyboard navigation. */
  export function DiffPane(props: {
    /** null while the list is loading. */
    files: FileChange[] | null;
    /** Where to draw the list of files instead of beside the diff: what `useSideColumn` lends. */
    treeTarget?: HTMLElement | null;
    error: string | null;
    active: boolean;
    loadDiff: (path: string, untracked: boolean) => Promise<string>;
    /** A new value clears the selection: another commit, another repository. */
    resetKey: string | number;
    /** A new value re-reads the selected file's diff. */
    refreshToken?: string | number;
    title: ReactNode;
    emptyMessage: ReactNode;
    headerExtra?: ReactNode;
    defaultLayout?: "unified" | "split";
    notes?: DiffNote[];
    noteActions?: readonly import("roer/ui").NoteAction[];
    onNoteAnswer?: (answer: import("roer/ui").NoteAnswer) => void;
    /** Selects `path` at the change holding `line`, each time `seq` changes; with `note`, a note's `id`, that note is
     * scrolled to too. */
    reveal?: { path: string; line: number; side?: "old" | "new"; seq: number; note?: string };
    /** A file whole on either side, base64 (`gitBlob`), null where it does not exist: with it a picture is shown as
     * one, and a Markdown file can be read rendered, its pictures included. */
    loadFile?: (path: string, side: "old" | "new") => Promise<string | null>;
    /** Lets the person comment on any line; draw what comes back as one of `notes`. */
    onAddNote?: (note: import("roer/ui").NewNote) => void;
    /** Several ways to submit such a comment, the first the default; the one picked comes as the note's `action`. */
    composeActions?: readonly { label: string; value: string; title?: string }[];
    /** Draws a note in place of its card, e.g. as `ThreadCards`; undefined keeps the card. */
    renderNote?: (note: DiffNote) => ReactNode | undefined;
  }): ReactNode;

  // ---------------------------------------------------------------- keys

  /** Runs `handler` for every keydown `match` accepts, before the terminal sees it.
   * Register only while `useActive()`, or the key is taken from every other tab. Beside the
   * terminal, a tab's hotkeys only fire while its pane has the keyboard. */
  export function useHotkey(match: (event: KeyboardEvent) => boolean, handler: (event: KeyboardEvent) => void): void;
  export function isMac(): boolean;
  /** Cmd+Left (Alt+Left off macOS): the previous commit. */
  export function isPrevCommit(event: KeyboardEvent): boolean;
  /** Cmd+Right (Alt+Right off macOS): the next commit. */
  export function isNextCommit(event: KeyboardEvent): boolean;
  /** How Roer's own shortcuts read on this platform, for tooltips and labels. */
  export const shortcutLabel: {
    newSession(): string;
    pickAgent(): string;
    agents(): string;
    goToFile(): string;
    tab(n: number): string;
    shortcuts(): string;
    nextWaiting(): string;
    previousSession(): string;
    prevCommit(): string;
    nextCommit(): string;
    prevComment(): string;
    nextComment(): string;
  };
}

// The module an extension's server.ts imports.
declare module "roer/server" {
  export interface ExecResult {
    /** The exit code. A non-zero one does not throw: check it. */
    code: number;
    stdout: string;
    stderr: string;
  }

  export interface Server {
    /** The extension's id, from its manifest. */
    readonly id: string;
    rpc: {
      /** Answers `method` for the frontend's `useRpc`, `useCall` and `roer.rpc.call`.
       * What `fn` returns, or resolves to, must be JSON; what it throws reaches the
       * caller as the error. The returned function stops answering. */
      handle(method: string, fn: (params: any) => unknown): () => void;
    };
    /** Runs a program to completion, without a shell: `argv[0]` is found on the
     * login shell's `PATH`. Every program the person can run is available. */
    exec(argv: string[], options?: { cwd?: string; input?: string; env?: Record<string, string> }): Promise<ExecResult>;
  }

  /** A server.ts's default export: `export default defineServer((roer) => { … })`.
   * Runs once each time the server starts. */
  export function defineServer(setup: (roer: Server) => void | Promise<void>): { readonly setup: (roer: Server) => void | Promise<void> };
}

// The Generative UI catalog as React components: build a tab from these and
// it looks and behaves like a surface an agent draws with `show_ui`. They
// carry Roer's own styles, in both themes; add your own CSS only for what
// the catalog has no component for.
declare module "roer/ui" {
  import type { CSSProperties, ReactNode } from "react";

  type Justify = "start" | "center" | "end" | "spaceBetween" | "spaceAround" | "spaceEvenly" | "stretch";
  type Align = "start" | "center" | "end" | "stretch";

  /** What every component passes to its root element. */
  export interface Common {
    "aria-label"?: string;
    "aria-description"?: string;
    "aria-live"?: "polite" | "assertive";
    "aria-hidden"?: boolean;
    style?: CSSProperties;
    /** Comment mode pins comments to the element carrying it. */
    "data-roer-id"?: string;
  }
  type WithChildren = Common & { children?: ReactNode };

  // layout
  export function Row(props: WithChildren & { justify?: Justify; align?: Align }): ReactNode;
  export function Column(props: WithChildren & { justify?: Justify; align?: Align }): ReactNode;
  export function List(props: WithChildren & { direction?: "vertical" | "horizontal"; align?: Align }): ReactNode;
  /** A bordered panel. Cards nest. */
  export function Card(props: WithChildren): ReactNode;
  /** The one layout that wraps, for tiles and cards whose count varies. `columns` wins over `minItemWidth` (px). */
  export function Grid(props: WithChildren & { columns?: number; minItemWidth?: number }): ReactNode;
  export function Divider(props: Common & { axis?: "horizontal" | "vertical" }): ReactNode;
  export function Tabs(props: Common & { tabs: { title: string; content: ReactNode }[] }): ReactNode;
  /** Opens `children` over the page when `trigger` is clicked. */
  export function Modal(props: WithChildren & { trigger: ReactNode }): ReactNode;
  export function Expandable(props: WithChildren & { title: string; defaultExpanded?: boolean }): ReactNode;
  export function Arrow(props: Common & { direction?: "horizontal" | "vertical"; label?: string }): ReactNode;
  /** A conversation pinned to one node of a `Mermaid` diagram. */
  export interface DiagramThread {
    id: string;
    /** The node's id in the source (`A` in `A[Start] --> B`). */
    node: string;
    /** Shown as "Agent" when empty. */
    author: string;
    /** Markdown, as are the replies. */
    text: string;
    replies: { author: string; text: string }[];
    state: "open" | "resolved";
  }
  /** A project file one node of a `Mermaid` diagram is made of. */
  export interface DiagramFile {
    node: string;
    /** Project-relative. */
    path: string;
  }
  /** What the person did on a `Mermaid` diagram: started a thread on a node, replied in one, or resolved or
   * reopened one. */
  export interface DiagramComment {
    action: "comment" | "reply" | "resolve" | "reopen";
    /** The node's id in the source, or for an edge's label Mermaid's id for the edge (`L_A_B_0`). */
    node: string;
    /** Its text on screen. */
    label: string;
    /** The thread a reply, resolve or reopen is about. */
    thread?: string;
    text?: string;
  }
  /** A diagram written in Mermaid, drawn in Roer's colours, with `notes` badged on their nodes. With `onComment`, a
   * click on a node (or Enter on it) opens its threads under the diagram. What the person does is shown at once and
   * comes to `onComment`; it stays shown until `notes` changes, which is taken as the answer. */
  export function Mermaid(props: Common & {
    source: string;
    title?: string;
    notes?: DiagramThread[];
    onComment?: (comment: DiagramComment) => void;
    /** The project files each node is made of, listed in its panel. */
    files?: DiagramFile[];
    /** Opens one of `files`; without it they are only named. Pair it with `useOpenFile`. */
    onOpenFile?: (path: string) => void;
  }): ReactNode;

  // display
  export type TextVariant = "h1" | "h2" | "h3" | "h4" | "h5" | "caption" | "body";
  /** `h1`–`h5` are headings: a tab's title is `h2`, a section's `h3`. `caption` is secondary text. */
  export function Text(props: WithChildren & { variant?: TextVariant }): ReactNode;
  export type Tone = "neutral" | "accent" | "success" | "warning" | "danger";
  /** A short label in a pill: a status letter, a count, a state. */
  export function Badge(props: WithChildren & { tone?: Tone }): ReactNode;
  /** In place of content: nothing to show (`empty`), still loading (`loading`, with a spinner), or failed (`error`).
   * Fills the room it is given and centres itself; `footer` holds a control, e.g. a Retry Button. */
  export function EmptyState(props: Common & {
    text: string;
    detail?: string;
    variant?: "empty" | "loading" | "error";
    footer?: ReactNode;
  }): ReactNode;
  export interface TableColumn {
    /** The field of each row this column shows. */
    key: string;
    title: string;
    /** `end` for numbers. */
    align?: "start" | "end";
    /** In px; columns without one share what is left. */
    width?: number;
    /** Monospaced, for times, ids, paths and codes. */
    mono?: boolean;
  }
  /** Rows of records under column headings, e.g. a log. A row whose `toneKey` field reads as failed or blocked
   * (`statusTone`) is coloured so. */
  export function Table(props: Common & {
    columns: TableColumn[];
    rows: Record<string, ReactNode>[];
    toneKey?: string;
    /** @default "Nothing to show." */
    emptyText?: string;
    /** Where the rows come from, or that they are a sample; shown under the table. */
    source?: string;
  }): ReactNode;
  export type ChartVariant = "bar" | "stackedBar" | "line";
  /** Horizontal bars run right from labels on the left: for long labels or a ranking. Lines stay vertical. */
  export type ChartOrientation = "vertical" | "horizontal";
  export interface ChartSeries {
    /** The field of each row this series plots. */
    key: string;
    title: string;
  }
  /** Rows plotted on one value axis: grouped columns (`bar`), stacked columns for part-to-whole (`stackedBar`),
   * or lines for change along a sequence (`line`). At most eight series, coloured in a fixed order, with a
   * legend from two, a hover and keyboard readout, and a button that shows the same rows as a table. A value
   * that is not a number is a gap. */
  export function Chart(props: Common & {
    /** @default "bar" */
    variant?: ChartVariant;
    /** @default "vertical" */
    orientation?: ChartOrientation;
    title?: string;
    rows: Record<string, unknown>[];
    /** The field of each row that names it along the bottom. */
    x: string;
    series: ChartSeries[];
    /** Where the numbers come from, or that they are a sample. */
    source?: string;
    /** In px, for columns and lines; horizontal bars take the height their rows need. @default 200 */
    height?: number;
    /** @default "Nothing to chart." */
    emptyText?: string;
  }): ReactNode;
  export function Image(props: Common & {
    url: string;
    description?: string;
    fit?: "contain" | "cover" | "fill" | "none" | "scaleDown";
    variant?: "icon" | "avatar" | "smallFeature" | "mediumFeature" | "largeFeature" | "header";
  }): ReactNode;
  /** `{ svgPath }` is a 24×24 path; a string is shown as text (an emoji, a glyph). */
  export function Icon(props: Common & { name: string | { svgPath: string } }): ReactNode;
  export function Video(props: Common & { url: string; posterUrl?: string }): ReactNode;
  export function AudioPlayer(props: Common & { url: string; description?: string }): ReactNode;
  /** A KPI number for a dashboard, e.g. "12 running jobs". */
  export function StatTile(props: Common & {
    label: string;
    value: string | number;
    trend?: { delta: string | number; direction: "up" | "down" | "flat" };
    icon?: ReactNode;
    /** Where the number comes from, or that it is a sample. */
    source?: string;
  }): ReactNode;
  /** A ticket, a CI run, a deployment, a running job, a service: dense enough to mix kinds on one dashboard. */
  export function StatusCard(props: Common & {
    title: string;
    subtitle?: string;
    meta?: string;
    icon?: ReactNode;
    /** Coloured by meaning, see `statusTone`. */
    status?: string;
    /** 0-100, drawn as a slim bar. */
    progress?: number;
    /** An https link; the title opens it in the browser. */
    url?: string;
    /** Controls under it, e.g. a Row of Buttons. */
    footer?: ReactNode;
  }): ReactNode;
  /** One task from any tracker, drawn the same way whichever it is from. */
  export function WorkItem(props: Common & {
    title: string;
    /** `github`, `youtrack`, `notion`, `jira`, `personal`, or any other name. */
    source?: string;
    /** The tracker's own id: `#21`, `RO-12`. */
    itemKey?: string;
    status?: string;
    url?: string;
    assignee?: string;
    labels?: string[];
    meta?: string;
    footer?: ReactNode;
  }): ReactNode;
  /** A whole `git diff`, in Roer's diff viewer. */
  export function DiffView(props: Common & {
    patch: string;
    title: string;
    layout?: "unified" | "split";
    emptyText: string;
    notes?: import("roer").DiffNote[];
    /** The answers a note with an `id` offers, a button each; one with `input` asks for words first. */
    noteActions?: readonly NoteAction[];
    /** A note was answered; `action` "" takes an answer back. Set the note's `state` to keep it. */
    onNoteAnswer?: (answer: NoteAnswer) => void;
    /** Selects `path` at the change holding `line`, each time `seq` changes. */
    reveal?: { path: string; line: number; side?: "old" | "new"; seq: number };
    /** Lets the person comment on any line: each gets a + that opens a field under it. Draw what comes
     * back as one of `notes`. */
    onAddNote?: (note: NewNote) => void;
  }): ReactNode;

  /** A comment written on a line of a `DiffView`: a removed line counts in the old file, any other in the new. */
  export interface NewNote {
    path: string;
    line: number;
    side: "old" | "new";
    text: string;
    /** The `composeActions` value it was submitted with. */
    action?: string;
  }

  export type NoteAction = import("roer").NoteAction;
  export interface NoteAnswer {
    note: import("roer").DiffNote;
    action: string;
    text?: string;
  }
  /** How a status is coloured: "done" (green: done, merged, passed, connected, healthy…), "doing" (running, in progress…),
   * "blocked" (waiting, on hold), "failed" (error, broken…), "todo" (anything else). */
  export function statusTone(status: string): "done" | "doing" | "blocked" | "failed" | "todo";

  // input
  export function Button(props: WithChildren & { variant?: "default" | "primary" | "borderless"; onClick?: () => void; disabled?: boolean }): ReactNode;
  /** Without a `label` it is a bare box, e.g. a filter over a list, named for screen readers by its
   * `aria-label` or else its placeholder. */
  export function TextField(props: Common & {
    label?: string;
    value: string;
    placeholder?: string;
    variant?: "shortText" | "longText" | "number" | "obscured" | "search";
    /** A number for the `number` variant, otherwise the text. */
    onChange: (value: string | number) => void;
    /** Enter in a one-line field. */
    onSubmit?: () => void;
  }): ReactNode;
  export function CheckBox(props: Common & { label: string; checked: boolean; onChange: (checked: boolean) => void }): ReactNode;
  export function Slider(props: Common & { label?: string; min?: number; max: number; steps?: number; value: number; onChange: (value: number) => void }): ReactNode;
  export function DateTimeInput(props: Common & {
    label?: string;
    value: string;
    enableDate?: boolean;
    enableTime?: boolean;
    min?: string;
    max?: string;
    onChange: (value: string) => void;
  }): ReactNode;
  /** Radio buttons, checkboxes (`multiple`), or chips (`chips`). `value` is the values picked. */
  export function ChoicePicker(props: Common & {
    label?: string;
    options: { label: string; value: string }[];
    value: string[];
    multiple?: boolean;
    chips?: boolean;
    filterable?: boolean;
    onChange: (value: string[]) => void;
  }): ReactNode;

  // catalog JSON

  /** One catalog component, as `show_ui` takes it (the `roer:catalog/1` resource documents every one). */
  export type Component = { id: string; component: string; [field: string]: unknown };
  export type DataModel = Record<string, unknown>;
  export interface ResolvedEvent {
    name: string;
    userMessage?: string;
    context: Record<string, unknown>;
  }
  /** Draws catalog JSON, the components and data model of a `show_ui` or `save_ui` surface, in the tab.
   * Its buttons' events come to `onAction` instead of an agent. */
  export function Surface(props: {
    components: Component[];
    data?: DataModel;
    onAction?: (event: ResolvedEvent) => void;
    onDataChange?: (data: DataModel) => void;
    onOpenFile?: (path: string) => void;
  }): ReactNode;

  // shadcn/ui-shaped overlays and controls: the same names, parts and props as shadcn's (Radix underneath),
  // already styled in Roer's colours. Use these rather than adding shadcn or Tailwind classes to an extension,
  // which nothing would generate styles for. Every part also takes `className` and the Radix part's own props.
  type Part<P = {}> = (props: P & { className?: string; children?: ReactNode; asChild?: boolean; [prop: string]: unknown }) => ReactNode;

  /** `<Select value onValueChange><SelectTrigger><SelectValue placeholder="…" /></SelectTrigger>
   * <SelectContent><SelectItem value="a">A</SelectItem></SelectContent></Select>` */
  export const Select: Part<{ value?: string; defaultValue?: string; onValueChange?: (value: string) => void; disabled?: boolean; open?: boolean; onOpenChange?: (open: boolean) => void }>;
  export const SelectTrigger: Part<{ size?: "sm" | "default" }>;
  export const SelectValue: Part<{ placeholder?: ReactNode }>;
  export const SelectContent: Part<{ position?: "popper" | "item-aligned" }>;
  export const SelectItem: Part<{ value: string; disabled?: boolean }>;
  export const SelectGroup: Part;
  export const SelectLabel: Part;
  export const SelectSeparator: Part;

  /** `<Dialog open onOpenChange><DialogTrigger asChild>…</DialogTrigger><DialogContent><DialogHeader>
   * <DialogTitle>…</DialogTitle><DialogDescription>…</DialogDescription></DialogHeader>…<DialogFooter>
   * </DialogFooter></DialogContent></Dialog>`. Focus is trapped while it is open; Escape closes it. */
  export const Dialog: Part<{ open?: boolean; defaultOpen?: boolean; onOpenChange?: (open: boolean) => void }>;
  export const DialogTrigger: Part;
  export const DialogContent: Part<{ showCloseButton?: boolean }>;
  export const DialogHeader: Part;
  export const DialogFooter: Part;
  /** Every DialogContent needs one, for screen readers. */
  export const DialogTitle: Part;
  export const DialogDescription: Part;
  export const DialogClose: Part;

  /** `<Tooltip><TooltipTrigger asChild><button …/></TooltipTrigger><TooltipContent>…</TooltipContent></Tooltip>`;
   * no provider needed. */
  export const Tooltip: Part<{ open?: boolean; defaultOpen?: boolean; onOpenChange?: (open: boolean) => void; delayDuration?: number }>;
  export const TooltipTrigger: Part;
  export const TooltipContent: Part<{ side?: "top" | "right" | "bottom" | "left"; sideOffset?: number }>;

  /** `<Popover><PopoverTrigger asChild>…</PopoverTrigger><PopoverContent>…</PopoverContent></Popover>` */
  export const Popover: Part<{ open?: boolean; defaultOpen?: boolean; onOpenChange?: (open: boolean) => void }>;
  export const PopoverTrigger: Part;
  export const PopoverContent: Part<{ align?: "start" | "center" | "end"; side?: "top" | "right" | "bottom" | "left"; sideOffset?: number }>;
  export const PopoverAnchor: Part;

  export const Switch: Part<{ checked?: boolean; defaultChecked?: boolean; onCheckedChange?: (checked: boolean) => void; disabled?: boolean }>;

  /** `<DropdownMenu><DropdownMenuTrigger asChild>…</DropdownMenuTrigger><DropdownMenuContent>
   * <DropdownMenuItem onSelect={…}>…</DropdownMenuItem></DropdownMenuContent></DropdownMenu>` */
  export const DropdownMenu: Part<{ open?: boolean; onOpenChange?: (open: boolean) => void }>;
  export const DropdownMenuTrigger: Part;
  export const DropdownMenuContent: Part<{ align?: "start" | "center" | "end"; sideOffset?: number }>;
  export const DropdownMenuItem: Part<{ onSelect?: (event: Event) => void; disabled?: boolean; variant?: "default" | "destructive"; inset?: boolean }>;
  export const DropdownMenuCheckboxItem: Part<{ checked?: boolean; onCheckedChange?: (checked: boolean) => void }>;
  export const DropdownMenuRadioGroup: Part<{ value?: string; onValueChange?: (value: string) => void }>;
  export const DropdownMenuRadioItem: Part<{ value: string }>;
  export const DropdownMenuLabel: Part<{ inset?: boolean }>;
  export const DropdownMenuSeparator: Part;
  export const DropdownMenuShortcut: Part;
  export const DropdownMenuGroup: Part;
  export const DropdownMenuSub: Part<{ open?: boolean; onOpenChange?: (open: boolean) => void }>;
  export const DropdownMenuSubTrigger: Part<{ inset?: boolean }>;
  export const DropdownMenuSubContent: Part;
}
