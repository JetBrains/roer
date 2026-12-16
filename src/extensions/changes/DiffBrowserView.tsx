import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import {
  DiffPane,
  gitBlob,
  gitBranchCommits,
  gitBranchDiff,
  gitBranches,
  gitChanges,
  gitCommitDiff,
  gitCommitFiles,
  gitCurrentBranch,
  gitDefaultBase,
  gitDiff,
  gitRoot,
  isNextCommit,
  isPrevCommit,
  isUntracked,
  resolveDir,
  shortcutLabel,
  splitPatch,
  useHotkey,
  type useStartSession,
  type BranchDiff,
  type Changes,
  type Commit,
  type FileChange,
  type FilesChanged,
  type DiffNote,
  type Thread,
  isSavedCopy,
} from "roer";
import { EmptyState, type NewNote, type NoteAnswer } from "roer/ui";

import { CommitBox } from "./CommitBox";
import { ReviewMenu } from "./ReviewMenu";
import { answered, commentNote, lineInFile, newCommentId, placeInDiff, reviewRequestPrompt, type LocalComment } from "./local";

/** A comment written in the diff, ready to be kept or asked: its line's code read from the slot's diff. */
export type WrittenComment = Omit<LocalComment, "id">;

/** How a comment written in the diff goes on, when the branch's comments are threads: kept for the review, or
 * asked now. */
const COMPOSE_ACTIONS = [
  { label: "Add to review", value: "review", title: "Keep it with the review: Send sends them all, as one task" },
  { label: "Ask", value: "ask", title: "Ask it now, as a question: the answer comes back in its thread, and no file is changed" },
];

export interface DiffBrowserViewProps {
  /** Where to put the base picker, Refresh and the commit stepper: the bar of the tab around it. Without it they
   * sit in a bar of the view's own. */
  toolbar?: HTMLElement | null;
  /** Where to draw the list of files instead of beside the diff: the window's left column. */
  treeTarget?: HTMLElement | null;
  /** The branch to show, picked by the tab around it, which then has the picker; without it the view has its own. */
  branch?: string;
  /** Directory the session was opened in; the repository is whatever holds it. */
  cwd?: string;
  /** The session's pane, so a `cd` inside it moves this view with it. */
  pane?: string;
  /** Whether the view is on top, which is when it takes the keyboard. */
  active: boolean;
  /** The threads on the branch's lines: drawn on the slot they belong to, as the comments are. */
  threads?: readonly Thread[];
  /** Draws a thread's card, and whether its line reads otherwise now. */
  renderThread?: (thread: Thread, outdated: boolean) => ReactNode;
  /** Asks a comment now, as a thread of its own; with it, a comment is kept for the review or asked. */
  onAsk?: (comment: WrittenComment) => void;
  /** The last thing a worktree watch reported, so the local-changes slot
   * does not have to be left and come back to before it moves. */
  changed?: FilesChanged | null;
  /** The branch's comments, to draw on the slot they belong to: a commit's on that commit, the rest on what is
   * not committed. Without `onComments` the view takes none. */
  comments?: readonly LocalComment[];
  onComments?: (update: (current: LocalComment[]) => LocalComment[]) => void;
  /** Who the comments go to, for the buttons on an agent's. */
  agent?: string;
  /** Types a prompt into the session, which is how the commit box asks the agent for a message. */
  send?: (text: string) => Promise<void>;
  /** Starts a new session in `cwd` on a prompt, for a review asked of a fresh one; absent where none can start. */
  startSession?: ReturnType<typeof useStartSession>;
  /** A review was asked for: of the stage's session, or of a new one, which is named the reviewer once it hands
   * its comments over. */
  onReviewAsked?: (by: "here" | "new") => void;
  /** A comment to show, by its id, each time `seq` changes: the slot it is on, then the comment itself. */
  showComment?: { id: string; seq: number };
  /** A prompt went to the session; show it. */
  onSent?: () => void;
  /** The local changes were committed; the new commit's short hash. */
  onCommitted?: (short: string) => void;
  /** Called once the view first has something whole to draw: the branch's commits and the files of the slot on
   * screen, or what went wrong. The tab keeps a loading screen up until then, rather than each part popping in. */
  onReady?: () => void;
  /** Kept mounted, loading, but not drawn: behind the tab's loading screen. */
  hidden?: boolean;
}

function when(seconds: number): string {
  return new Date(seconds * 1000).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

/** One step of the browser: the branch's whole change, what is not committed, or one commit. */
type Slot = { kind: "all" } | { kind: "local" } | { kind: "commit"; commit: Commit; n: number };

const slotKey = (slot: Slot): string => (slot.kind === "commit" ? slot.commit.hash : slot.kind);

/**
 * One browser for everything a branch has changed: all of it at once since it
 * left its base (what its pull request will show), then the worktree's own
 * uncommitted edits, then each of its commits, oldest first — rather than a
 * separate view for each. The branch as a whole comes first so the view
 * never opens on an empty slot when the work is all committed; it is left out
 * when there are no commits, since then it would be the uncommitted edits
 * twice. Those only show while `branch` is the one actually checked out:
 * they are relative to `HEAD`, so they mean nothing next to some other
 * branch's history you're just browsing, and only once there are some.
 */
export function DiffBrowserView({
  toolbar,
  treeTarget,
  branch: given,
  cwd,
  pane,
  active,
  changed,
  comments,
  onComments,
  threads,
  renderThread,
  onAsk,
  agent = "the agent",
  send,
  startSession,
  onReviewAsked,
  showComment,
  onSent,
  onCommitted,
  onReady,
  hidden,
}: DiffBrowserViewProps) {
  const [root, setRoot] = useState<string | null>(null);
  // Discovery found no repository at all, which has nothing to diff: said so
  // rather than left as an empty view.
  const [notRepo, setNotRepo] = useState(false);
  const [branches, setBranches] = useState<string[]>([]);
  const [own, setBranch] = useState("");
  const branch = given || own;
  const [base, setBase] = useState("");
  const [currentBranch, setCurrentBranch] = useState("");
  const [commits, setCommits] = useState<Commit[] | null>(null);
  const [commitsError, setCommitsError] = useState<string | null>(null);
  /** The slot picked, by its key; null is the first one. A key rather than a place, so a slot coming or going
   * (the edits being committed, say) does not move the view onto another. */
  const [picked, setPicked] = useState<string | null>(null);
  const [whole, setWhole] = useState<BranchDiff | null>(null);
  const [wholeError, setWholeError] = useState<string | null>(null);
  const [commitFiles, setCommitFiles] = useState<Changes["files"] | null>(null);
  // Which commit `commitFiles` are, so nothing is pointed into the last commit's for the moment after a switch.
  const [commitFilesOf, setCommitFilesOf] = useState<string | null>(null);
  const [commitFilesError, setCommitFilesError] = useState<string | null>(null);
  const [token, setToken] = useState(0);

  const [localChanges, setLocalChanges] = useState<Changes | null>(null);
  const [localError, setLocalError] = useState<string | null>(null);
  const [localToken, setLocalToken] = useState(0);

  const dir = useCallback(() => resolveDir(cwd, pane), [cwd, pane]);

  // The stage keeps this view mounted across session switches, and a `cd`
  // moves `pane` to a new directory without remounting anything — so a new
  // `cwd`/`pane` means the repository discovered below may no longer be the
  // right one. Clearing it here makes the discovery effect run again instead
  // of continuing to show the previous session's branches and commits.
  useEffect(() => {
    setRoot(null);
    setNotRepo(false);
    setBranches([]);
    setBranch("");
    setBase("");
    setCurrentBranch("");
    setCommits(null);
    setCommitsError(null);
    setPicked(null);
    setWhole(null);
  }, [cwd, pane]);

  // Discovers the repository once, along with its branches and the one the
  // session is on — the sensible default for "which branch" the first time
  // this comes on screen, and what the local-changes slot compares itself
  // against to decide whether it belongs in the list at all.
  useEffect(() => {
    if (!active || root) return;
    let cancelled = false;

    void dir()
      .then(async (at) => {
        const [rootDir, names, current, fallback] = await Promise.all([
          gitRoot(at),
          gitBranches(at),
          gitCurrentBranch(at),
          gitDefaultBase(at).catch(() => ""),
        ]);
        if (cancelled) return;
        if (!rootDir) {
          setNotRepo(true);
          return;
        }
        setRoot(rootDir);
        setBranches(names);
        setCurrentBranch(current);
        const branchToUse = given || current || names[0] || "";
        setBranch((existing) => existing || branchToUse);
        // The branch a pull request would go into, which need not be a
        // local one (a clone that only ever checked out its feature branch);
        // without one, `main`, or anything but the branch itself, since
        // diffing a branch against its own name is always empty.
        setBase(
          (existing) =>
            existing ||
            fallback ||
            (names.includes("main") ? "main" : names.find((name) => name !== branchToUse) ?? names[0] ?? ""),
        );
      })
      .catch((cause: unknown) => {
        if (cancelled) return;
        setCommitsError(String(cause));
      });

    return () => {
      cancelled = true;
    };
  }, [active, dir, root, given]);

  // Whether the worktree's own uncommitted edits belong in this list: only
  // when the picker is showing the branch actually checked out. Browsing
  // some other branch's history has nothing to do with what's sitting
  // uncommitted on disk right now. Branch discovery (for the commits list)
  // and the local-changes load are two separate round trips, so until both
  // branches are known this assumes local changes belong — the ordinary case
  // — rather than hiding them while discovery is still in flight.
  const hasLocal =
    localChanges !== null &&
    (branch === "" || currentBranch === "" || branch === currentBranch);

  // The commits `branch` has that `base` does not, whenever either changes —
  // or Refresh is asked for, since new commits may have landed since.
  useEffect(() => {
    if (!root || !branch || !base) return;
    let cancelled = false;

    void gitBranchCommits(root, branch, base)
      .then((next) => {
        if (cancelled) return;
        setCommits(next);
        setCommitsError(null);
        // Back to the first slot, which is the branch as a whole once there are commits.
        setPicked(null);
      })
      .catch((cause: unknown) => {
        if (cancelled) return;
        setCommits(null);
        setCommitsError(String(cause));
      });

    return () => {
      cancelled = true;
    };
  }, [root, branch, base, currentBranch, token]);

  // Another branch than the one checked out is diffed as its commits alone.
  const head = currentBranch && branch && branch !== currentBranch ? branch : undefined;

  // The branch's whole change since its base, uncommitted edits included, read again after every edit: what
  // the first slot shows.
  useEffect(() => {
    if (!active || !root || !branch || !base) return;
    let cancelled = false;
    void gitBranchDiff(root, base, head)
      .then((next) => {
        if (cancelled) return;
        setWhole(next);
        setWholeError(null);
      })
      .catch((cause: unknown) => {
        if (cancelled) return;
        setWhole(null);
        setWholeError(String(cause));
      });
    return () => {
      cancelled = true;
    };
    // `localToken` too: an edit changes the whole as much as the uncommitted part.
  }, [active, root, branch, base, head, token, localToken]);

  const localCount = localChanges?.files.length ?? 0;
  const slots = useMemo((): Slot[] => {
    const list: Slot[] = [];
    const n = commits?.length ?? 0;
    if (n > 0) list.push({ kind: "all" });
    if (hasLocal && (localCount > 0 || n === 0)) list.push({ kind: "local" });
    (commits ?? []).forEach((one, i) => list.push({ kind: "commit", commit: one, n: i }));
    return list;
  }, [commits, hasLocal, localCount]);
  const count = slots.length;
  const at = Math.max(0, slots.findIndex((one) => slotKey(one) === picked));
  const slot: Slot | undefined = slots[at];
  const isLocalSelected = slot?.kind === "local";
  const isAll = slot?.kind === "all";
  const commit = slot?.kind === "commit" ? slot.commit : undefined;
  const commitIndex = slot?.kind === "commit" ? slot.n : 0;

  // The files one commit touched, against its own parent. Skipped for the
  // local-changes slot, which already has its own files from the load below.
  useEffect(() => {
    if (!root || !commit) {
      setCommitFiles(null);
      return;
    }
    // Cleared up front, not just on failure: without this, `DiffPane` briefly
    // renders the previous commit's files under the new commit's title while
    // this request is in flight.
    setCommitFiles(null);
    setCommitFilesError(null);
    let cancelled = false;

    void gitCommitFiles(root, commit.hash)
      .then((next) => {
        if (cancelled) return;
        setCommitFiles(next);
        setCommitFilesOf(commit.hash);
        setCommitFilesError(null);
      })
      .catch((cause: unknown) => {
        if (cancelled) return;
        setCommitFiles(null);
        setCommitFilesError(String(cause));
      });

    return () => {
      cancelled = true;
    };
  }, [root, commit]);

  // Everything below mirrors what a standalone "local changes" view does —
  // reload on arrival, reload on a worktree watch, never more than one
  // reload queued behind a running one — just aimed at `localChanges`
  // instead of a view of its own.
  const shownLocalRoot = useRef<string | null>(null);
  const loadingLocal = useRef(false);
  const pendingLocal = useRef(false);
  const handledLocal = useRef<FilesChanged | null>(null);

  useEffect(() => {
    if (!active) {
      loadingLocal.current = false;
      pendingLocal.current = false;
      return;
    }
    let cancelled = false;
    loadingLocal.current = true;

    void dir()
      .then(gitChanges)
      .then((next) => {
        if (cancelled) return;
        shownLocalRoot.current = next.root;
        setLocalChanges(next);
        setLocalError(null);
      })
      .catch((cause: unknown) => {
        if (cancelled) return;
        setLocalChanges(null);
        setLocalError(String(cause));
      })
      .finally(() => {
        if (cancelled) return;
        loadingLocal.current = false;
        if (pendingLocal.current) {
          pendingLocal.current = false;
          setLocalToken((one) => one + 1);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [active, dir, localToken]);

  useEffect(() => {
    if (!changed || changed === handledLocal.current) return;
    handledLocal.current = changed;
    if (!active) return;
    if (loadingLocal.current) {
      pendingLocal.current = true;
      return;
    }
    if (shownLocalRoot.current === null || changed.root !== shownLocalRoot.current) return;
    setLocalToken((one) => one + 1);
  }, [active, changed]);

  const wholeFiles = useMemo(() => (whole ? splitPatch(whole.diff) : null), [whole]);
  // As the file tree wants them: what git did to each file, and how much.
  const wholeChanges = useMemo(
    (): FileChange[] | null =>
      wholeFiles?.map((file) => ({
        path: file.path,
        staged: ".",
        unstaged: file.status,
        added: file.added,
        deleted: file.deleted,
        renamedFrom: file.renamedFrom ?? null,
        binary: file.binary,
        counted: !file.binary,
      })) ?? null,
    [wholeFiles],
  );

  const loadDiff = useCallback(
    (path: string, untracked: boolean) => {
      if (isAll) {
        const file = wholeFiles?.find((one) => one.path === path);
        return file ? Promise.resolve(file.text) : Promise.reject(new Error(`${path} is not in the branch's diff`));
      }
      if (isLocalSelected) {
        const at = localChanges?.root;
        if (!at) return Promise.reject(new Error("no repository loaded yet"));
        return gitDiff(at, path, untracked);
      }
      if (!root || !commit) return Promise.reject(new Error("no commit selected"));
      return gitCommitDiff(root, commit.hash, path);
    },
    [isAll, wholeFiles, isLocalSelected, root, localChanges, commit],
  );

  // A file whole, on either side of the slot's diff: for a picture, and for Markdown read rendered.
  const loadFile = useCallback(
    (path: string, side: "old" | "new"): Promise<string | null> => {
      if (isLocalSelected) {
        const at = localChanges?.root;
        return at ? gitBlob(at, path, side === "old" ? "HEAD" : undefined) : Promise.resolve(null);
      }
      if (!root) return Promise.resolve(null);
      if (isAll) return whole ? gitBlob(root, path, side === "old" ? whole.from : head) : Promise.resolve(null);
      if (!commit) return Promise.resolve(null);
      return gitBlob(root, path, side === "old" ? `${commit.hash}^` : commit.hash);
    },
    [isLocalSelected, localChanges, root, isAll, whole, head, commit],
  );

  // The comments of the slot on screen. Lines are counted where the slot counts them: a commit's as it left the
  // file, the rest in the file as it is now.
  const notes = useMemo(
    () =>
      (comments ?? [])
        .filter((c) => (isLocalSelected || isAll ? !c.commit : !!commit && c.commit?.hash === commit.hash))
        .map((c) => commentNote(c, agent, true)),
    [comments, isLocalSelected, isAll, commit, agent],
  );

  // Asked of what the slot shows: the branch as a whole, uncommitted work included, or what is not committed alone.
  // Not of another branch than the one checked out: the agent reads its own.
  const reviewable = !head && (isAll || isLocalSelected);
  // No base asks for `git diff HEAD`, what is not committed and nothing else.
  const reviewBase = isLocalSelected ? "" : whole?.base;
  const canReview = isLocalSelected ? !!localChanges && localChanges.files.length > 0 : !!whole?.diff;

  const files = isAll ? wholeChanges : isLocalSelected ? localChanges?.files ?? null : commitFiles;

  // Whole once the commits are read and the slot on screen has its files, or there is nothing, or an error to say.
  const slotError = isAll ? wholeError : isLocalSelected ? localError : commitFilesError;
  const ready = notRepo || !!commitsError || (commits !== null && (count === 0 || files !== null || !!slotError));
  const onReadyRef = useRef(onReady);
  onReadyRef.current = onReady;
  useEffect(() => {
    if (ready) onReadyRef.current?.();
  }, [ready]);

  // The threads of the slot on screen, as the comments are: a commit's on that commit, the rest on the code as it is.
  const slotThreads = useMemo(
    () =>
      (threads ?? []).filter((t) => {
        const a = t.anchors[0];
        if (a?.kind !== "line") return false;
        return isLocalSelected || isAll ? !a.commit : !!commit && a.commit?.hash === commit.hash;
      }),
    [threads, isLocalSelected, isAll, commit],
  );
  // Each found again on the slot's diff by its code: the agent's edits move the lines under a thread.
  const [placed, setPlaced] = useState<ReadonlyMap<string, { line: number; outdated: boolean }>>(new Map());
  const placing = slotThreads
    .map((t) => {
      const a = t.anchors[0] as Extract<Thread["anchors"][number], { kind: "line" }>;
      return `${t.id}\0${a.path}\0${a.line}\0${a.side ?? ""}\0${a.code}`;
    })
    .join("\n");
  useEffect(() => {
    let gone = false;
    const byPath = new Map<string, Thread[]>();
    for (const t of slotThreads) {
      const a = t.anchors[0] as Extract<Thread["anchors"][number], { kind: "line" }>;
      if (files?.some((f) => f.path === a.path)) byPath.set(a.path, [...(byPath.get(a.path) ?? []), t]);
    }
    void Promise.all(
      [...byPath].map(async ([path, list]) => {
        const file = files?.find((f) => f.path === path);
        const text = await loadDiff(path, file ? isUntracked(file) : false).catch(() => null);
        return list.map((t) => {
          const a = t.anchors[0] as Extract<Thread["anchors"][number], { kind: "line" }>;
          return [t.id, text === null ? { line: a.line, outdated: false } : placeInDiff(text, a.code, a.line, a.side ?? "new")] as const;
        });
      }),
    ).then((all) => !gone && setPlaced(new Map(all.flat())));
    return () => {
      gone = true;
    };
    // `placing` is what of the threads moves them; their replies do not.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [placing, files, loadDiff]);

  const threadNotes = useMemo(
    () =>
      slotThreads.flatMap((t): DiffNote[] => {
        const a = t.anchors[0] as Extract<Thread["anchors"][number], { kind: "line" }>;
        // Only on a file the slot changed: one it did not is not on screen to be pointed at.
        if (!files?.some((f) => f.path === a.path)) return [];
        return [
          {
            id: t.id,
            path: a.path,
            line: placed.get(t.id)?.line ?? a.line,
            ...(a.side === "old" ? { side: "old" as const } : {}),
            author: t.author ?? "You",
            text: t.text,
            replies: t.replies,
            ...(t.state === "resolved" ? { folded: "resolved" } : {}),
          },
        ];
      }),
    [slotThreads, placed, files],
  );
  const allNotes = useMemo(() => [...notes, ...threadNotes], [notes, threadNotes]);
  const renderNote = useCallback(
    (note: DiffNote) => {
      const thread = note.id ? slotThreads.find((t) => t.id === note.id) : undefined;
      return thread && renderThread ? renderThread(thread, placed.get(thread.id)?.outdated ?? false) : undefined;
    },
    [slotThreads, renderThread, placed],
  );


  // A comment asked for from outside: its slot first, its commit's or the branch as a whole, then the comment, once
  // that slot's own files are in.
  const [toReveal, setToReveal] = useState<{
    slot: string;
    reveal: { path: string; line: number; side: "old" | "new"; seq: number; note: string };
  } | null>(null);
  // A thread asked for the same way, from Needs you: where it was written, as a comment says it.
  const shownSeq = useRef<number | null>(null);
  useEffect(() => {
    if (!showComment || shownSeq.current === showComment.seq) return;
    const comment = comments?.find((one) => one.id === showComment.id);
    const thread = comment ? undefined : threads?.find((one) => one.id === showComment.id);
    const a = thread?.anchors[0]?.kind === "line" ? thread.anchors[0] : undefined;
    const at = comment ?? (a ? { path: a.path, line: a.line, side: a.side ?? ("new" as const), commit: a.commit, id: thread!.id } : undefined);
    if (!at) return;
    // A commit's comes up on that commit, once the commits are in: until then, it waits.
    if (at.commit && commits === null) return;
    shownSeq.current = showComment.seq;
    const own = at.commit && slots.some((one) => slotKey(one) === at.commit?.hash) ? at.commit.hash : null;
    const slot = own ?? (slots.some((one) => one.kind === "all") ? "all" : "local");
    setPicked(slot);
    setToReveal({ slot, reveal: { path: at.path, line: at.line, side: at.side, seq: showComment.seq, note: at.id } });
    // Asked again (a new `seq`) is still a request; the rest is what it waits for.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [showComment?.seq, commits, threads]);
  const reveal =
    toReveal && slot && slotKey(slot) === toReveal.slot && files && (slot.kind !== "commit" || commitFilesOf === slot.commit.hash)
      ? toReveal.reveal
      : undefined;
  const addComment = useCallback(
    ({ action, ...note }: NewNote) => {
      if (!onComments) return;
      const file = files?.find((f) => f.path === note.path);
      const on = isLocalSelected || isAll || !commit ? undefined : { hash: commit.hash, short: commit.short, subject: commit.subject };
      // The words on the line, read from its diff, are how the agent finds it once numbers move.
      void loadDiff(note.path, file ? isUntracked(file) : false)
        .then((text) => lineInFile(text, note.line, note.side))
        .catch(() => "")
        .then((code) => {
          const written: WrittenComment = { ...note, code, ...(on ? { commit: on } : {}) };
          if (action === "ask" && onAsk) onAsk(written);
          else onComments((current) => [...current, { id: newCommentId(), ...written }]);
        });
    },
    [onComments, onAsk, files, isLocalSelected, isAll, commit, loadDiff],
  );
  const answer = useCallback(
    (one: NoteAnswer) => onComments?.((current) => answered(current, one)),
    [onComments],
  );

  const title = useMemo((): ReactNode => {
    if (isAll) {
      return (
        <>
          <span className="badge here">All</span> {branch}
          <span className="muted changes-since">
            {" "}
            since {whole?.base || base}
            {head ? "" : ", uncommitted included"}
          </span>
        </>
      );
    }
    if (isLocalSelected) {
      return (
        <>
          <span className="badge here">Local</span> {localChanges?.branch ?? "Local changes"}
        </>
      );
    }
    if (!commit) return "Branch diff";
    return <code>{commit.short}</code>;
  }, [isAll, branch, whole, base, head, isLocalSelected, localChanges, commit]);

  // The slots are read when the key lands, not when the handler was made: a handler only takes over in an
  // effect, after the render that changed them, and a key pressed in between (the list of commits just arrived,
  // Next already enabled on screen) would otherwise step against the old list and go nowhere.
  const slotsRef = useRef(slots);
  slotsRef.current = slots;
  const pickedRef = useRef(picked);
  pickedRef.current = picked;
  const step = useCallback((delta: 1 | -1) => {
    const list = slotsRef.current;
    const from = Math.max(0, list.findIndex((one) => slotKey(one) === pickedRef.current));
    const next = list[Math.min(list.length - 1, Math.max(0, from + delta))];
    if (next) setPicked(slotKey(next));
  }, []);

  const [asked, setAsked] = useState<string | null>(null);
  // Each slot asks for its own review, so what one was asked does not stay on screen under another.
  useEffect(() => setAsked(null), [picked]);
  const askForReview = () => {
    if (!send || reviewBase === undefined) return;
    setAsked(null);
    void send(reviewRequestPrompt(reviewBase))
      .then(() => {
        onReviewAsked?.("here");
        setAsked(`Asked ${agent} for a review: its comments will show here.`);
        onSent?.();
      })
      .catch((cause: unknown) => setAsked(String(cause)));
  };
  // Started in this checkout, so the new session's comments are filed under the same branch.
  const reviewInNewSession = async (pickAgent = false) => {
    if (!startSession || reviewBase === undefined || !root) return;
    setAsked(null);
    if (!(await startSession(root, reviewRequestPrompt(reviewBase), { pickAgent }))) return;
    onReviewAsked?.("new");
    setAsked("Started a new session on the review: its comments will show here.");
  };

  // `Cmd+Left`/`Cmd+Right` (`Alt` off macOS) step through the whole list — the branch as a whole, local
  // changes when there are some, then the commits — the same way the Prev/Next buttons do.
  // Gated on `active` in the match itself, not just the handler:
  // this view stays mounted on other tabs, and a match that ignored `active`
  // would still swallow the keystroke there (Cmd+Left/Right moves a cursor to
  // the start/end of a line in a native text field).
  useHotkey(
    useCallback((event: KeyboardEvent) => active && isPrevCommit(event), [active]),
    useCallback(() => step(-1), [step]),
  );
  useHotkey(
    useCallback((event: KeyboardEvent) => active && isNextCommit(event), [active]),
    useCallback(() => step(1), [step]),
  );

  if (notRepo) {
    return (
      <div className="branch-diff" aria-label="Changes" hidden={hidden}>
        <p className="muted pad">This session's folder is not a git repository, so it has no changes to show.</p>
      </div>
    );
  }

  const controls = (
    <div className={toolbar === undefined ? "branch-diff-pickers" : "branch-diff-pickers inline"}>
      {given ? null : (
        <label>
          Branch
          <select value={branch} onChange={(e) => setBranch(e.target.value)}>
            {!branches.includes(branch) && branch ? <option value={branch}>{branch}</option> : null}
            {branches.map((name) => (
              <option key={name} value={name}>
                {name}
              </option>
            ))}
          </select>
        </label>
      )}
      <label>
        vs.
        <select aria-label="Base" value={base} onChange={(e) => setBase(e.target.value)}>
          {!branches.includes(base) ? <option value={base}>{base}</option> : null}
          {branches.map((name) => (
            <option key={name} value={name}>
              {name}
            </option>
          ))}
        </select>
      </label>
      <button
        type="button"
        className={toolbar === undefined ? "link" : "link icon-refresh"}
        aria-label="Refresh"
        title="Read the branch and its commits again"
        onClick={() => {
          setToken((n) => n + 1);
          setLocalToken((n) => n + 1);
        }}
      >
        {/* In the tab's bar, where room is short, the arrow alone. */}
        {toolbar === undefined ? "Refresh" : "↻"}
      </button>
      {count > 0 ? (
        <div className="seg" role="group" aria-label="Commit">
          <button
            type="button"
            aria-label="Previous commit"
            title={`Previous commit (${shortcutLabel.prevCommit()})`}
            disabled={at <= 0}
            onClick={() => step(-1)}
          >
            {shortcutLabel.prevCommit()}
          </button>
          {isAll ? (
            <span className="badge here" title="Everything the branch has changed since it left its base">
              All changes
            </span>
          ) : isLocalSelected ? (
            <span className="badge here">Local changes</span>
          ) : (
            <span className="muted">
              commit {commitIndex + 1} of {commits?.length ?? 0}
            </span>
          )}
          <button
            type="button"
            aria-label="Next commit"
            title={`Next commit (${shortcutLabel.nextCommit()})`}
            disabled={at >= count - 1}
            onClick={() => step(1)}
          >
            {shortcutLabel.nextCommit()}
          </button>
        </div>
      ) : null}
    </div>
  );

  return (
    <div className="branch-diff" aria-label="Changes" hidden={hidden}>
      {toolbar === undefined ? controls : toolbar && active ? createPortal(controls, toolbar) : null}

      {commitsError ? <p className="error">{commitsError}</p> : null}

      {/* Until the branch's commits are read: a loading screen, not a blank stage. */}
      {!commits && !commitsError ? <EmptyState variant="loading" text="Loading changes…" /> : null}

      {commits && commits.length === 0 ? (
        <p className="muted pad">
          {branch} has no commits {base} does not already have.
        </p>
      ) : null}
      {/* No pane to draw the files: the left column says why rather than standing empty. */}
      {treeTarget && active && count === 0
        ? createPortal(
            <div className="side-files">
              <p className="muted pad">{commits ? `Nothing on ${branch} that ${base} lacks.` : "Loading changes…"}</p>
            </div>,
            treeTarget,
          )
        : null}

      {count > 0 ? (
        <DiffPane
          files={files}
          treeTarget={active ? treeTarget : undefined}
          error={isAll ? wholeError : isLocalSelected ? localError : commitFilesError}
          active={active}
          loadDiff={loadDiff}
          loadFile={loadFile}
          resetKey={isAll ? `all:${root ?? ""}` : isLocalSelected ? `local:${localChanges?.root ?? ""}` : (commit?.hash ?? "")}
          refreshToken={isLocalSelected ? localToken : undefined}
          reveal={reveal}
          title={title}
          headerExtra={
            reviewable && (send || startSession) && !isSavedCopy() ? (
              <ReviewMenu
                agent={agent}
                onHere={send ? askForReview : undefined}
                onNew={startSession && root ? () => void reviewInNewSession() : undefined}
                onNewWith={startSession && root ? () => void reviewInNewSession(true) : undefined}
                disabled={!canReview}
              />
            ) : undefined
          }
          banner={
            isAll ? (
              whole?.note || asked ? (
                <>
                  {whole?.note ? <p className="notice">{whole.note}</p> : null}
                  {asked ? <p className="notice">{asked}</p> : null}
                </>
              ) : undefined
            ) : isLocalSelected ? (
              localChanges && localChanges.files.length > 0 && !isSavedCopy() ? (
                <>
                  {asked ? <p className="notice">{asked}</p> : null}
                  <CommitBox
                    root={localChanges.root}
                    pane={pane}
                    send={send}
                    agent={agent}
                    unsent={(comments ?? []).filter((c) => !c.commit).length}
                    onSent={onSent}
                    onCommitted={(short) => {
                      // The new commit joins the list, and what was uncommitted is gone from the first slot.
                      setToken((n) => n + 1);
                      setLocalToken((n) => n + 1);
                      onCommitted?.(short);
                    }}
                  />
                </>
              ) : undefined
            ) : commit ? (
              <CommitMessage key={commit.hash} commit={commit} />
            ) : undefined
          }
          emptyMessage={
            isAll
              ? "Nothing has changed on this branch yet."
              : isLocalSelected
              ? "No local changes. The worktree matches HEAD."
              : "This commit touched no files."
          }
          defaultLayout={isLocalSelected ? "split" : undefined}
          notes={onComments ? allNotes : undefined}
          onNoteAnswer={onComments ? answer : undefined}
          onAddNote={onComments ? addComment : undefined}
          composeActions={onComments && onAsk ? COMPOSE_ACTIONS : undefined}
          renderNote={renderThread ? renderNote : undefined}
          data-testid="changes"
          aria-label="Diff"
        />
      ) : null}
    </div>
  );
}

/** A commit message past this many lines of body is cut there until it is asked for in full. */
const BODY_LINES = 4;

/**
 * A commit's whole message above its diff: the subject in full however long,
 * the body under it (an agent's can run long, so past a few lines it waits to
 * be opened), and who made it when.
 */
function CommitMessage({ commit }: { commit: Commit }) {
  const [open, setOpen] = useState(false);
  const lines = commit.body ? commit.body.split("\n") : [];
  const long = lines.length > BODY_LINES;
  return (
    <div className="commit-message">
      <p className="commit-subject">{commit.subject}</p>
      {commit.body ? (
        <p className="commit-body">{long && !open ? `${lines.slice(0, BODY_LINES).join("\n")}…` : commit.body}</p>
      ) : null}
      <p className="commit-meta muted">
        {commit.author}, {when(commit.date)}
        {long ? (
          <button type="button" className="link" onClick={() => setOpen((was) => !was)}>
            {open ? "Show less" : `Show all ${lines.length} lines`}
          </button>
        ) : null}
      </p>
    </div>
  );
}
