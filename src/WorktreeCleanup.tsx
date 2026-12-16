import { useEffect, useRef, useState } from "react";

import { checkoutName } from "./lib/checkouts";
import { worktreeStates, type Worktree, type WorktreeState } from "./lib/worktrees";
import { relativeAge, shorten } from "./SessionBrowser";

/** Past this, a clean worktree nobody is in counts as left over. */
const STALE_DAYS = 7;

/** How one removal went, as the dialog lists it. */
export interface CleanupOutcome {
  deletedBranch: string | null;
  keptBranch: string | null;
}

type Progress = "removing" | "removed" | { error: string };

/** What a row says about a worktree, and whether it may go unasked. */
interface Row {
  worktree: Worktree;
  state: WorktreeState | undefined;
  sessions: number;
  /** Nothing in it would be lost: no sessions, no uncommitted files. */
  clean: boolean;
  /** Clean and plainly done with: merged, gone, or untouched for a while. */
  safe: boolean;
  /** Its branch has commits nothing else has, by content. */
  unmerged: boolean;
}

const plural = (count: number, one: string, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;

/** The rows, the longest left alone first: those are the ones to clear. */
function rowsOf(
  listed: Worktree[],
  states: Record<string, WorktreeState> | null,
  sessionsIn: (worktree: Worktree) => number,
): Row[] {
  const now = Date.now() / 1000;
  return listed
    .map((worktree) => {
      const state = states?.[worktree.path];
      const sessions = sessionsIn(worktree);
      const clean = sessions === 0 && !worktree.locked && (worktree.missing || (!!state && state.changed === 0));
      // Landed: commits of its own, all on its target. One with none may
      // have only just been made, so it counts as done with once stale.
      const landed = !!state && state.ahead > 0 && (state.merged || state.upstreamGone);
      const stale = !!state && state.lastCommit > 0 && now - state.lastCommit > STALE_DAYS * 86400;
      return {
        worktree,
        state,
        sessions,
        clean,
        safe: clean && (worktree.missing || landed || stale),
        unmerged: !!state && state.ahead > 0 && !landed,
      };
    })
    .sort((a, b) => (a.state?.lastCommit ?? 0) - (b.state?.lastCommit ?? 0));
}

/**
 * Worktrees left behind by earlier work, one Project's, to clear out in one
 * go: each with how long it has sat, what is in it git has not got, and
 * whether its branch landed. The ones plainly done with start ticked; the
 * list is the question, so nothing more is asked once Remove is pressed.
 */
export function WorktreeCleanup({
  projectName,
  projectPath,
  worktrees,
  sessionsIn,
  home,
  onRemove,
  onDone,
  onClose,
}: {
  projectName: string;
  projectPath: string;
  /** The Project's worktrees, the main checkout among them or not. */
  worktrees: Worktree[];
  /** How many live sessions run in a worktree, which end with it. */
  sessionsIn: (worktree: Worktree) => number;
  home?: string;
  onRemove: (worktree: Worktree, dropBranch: boolean) => Promise<CleanupOutcome>;
  /** Once a cleanup has run, for the lists to be read again. */
  onDone: () => void;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [states, setStates] = useState<Record<string, WorktreeState> | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [chosen, setChosen] = useState<ReadonlySet<string>>(new Set());
  const [dropBranches, setDropBranches] = useState(false);
  const [progress, setProgress] = useState<Record<string, Progress>>({});
  const [outcomes, setOutcomes] = useState<CleanupOutcome[] | null>(null);
  const running = Object.values(progress).includes("removing");

  // The list as it was when the dialog opened: a worktree removed here
  // stays on it, marked, rather than vanishing from under the pointer.
  const [listed] = useState(() => worktrees.filter((worktree) => !worktree.main));

  useEffect(() => {
    const back = document.activeElement;
    ref.current?.focus();
    return () => {
      if (back instanceof HTMLElement) back.focus();
    };
  }, []);

  useEffect(() => {
    let live = true;
    worktreeStates(projectPath)
      .then((found) => {
        if (!live) return;
        const read = Object.fromEntries(found.map((state) => [state.path, state]));
        setStates(read);
        // The plainly finished ones start ticked, once, as the states first draw them.
        setChosen(new Set(rowsOf(listed, read, sessionsIn).filter((row) => row.safe).map((row) => row.worktree.path)));
      })
      .catch((cause: unknown) => {
        if (!live) return;
        setFailure(String(cause));
        setStates({});
      });
    return () => {
      live = false;
    };
    // Read once, for the list as the dialog opened on it.
  }, [projectPath]);

  const rows = rowsOf(listed, states, sessionsIn);

  const removable = rows.filter((row) => !row.worktree.locked && progress[row.worktree.path] !== "removed");
  const picked = removable.filter((row) => chosen.has(row.worktree.path));
  const safe = removable.filter((row) => row.safe);
  const clean = removable.filter((row) => row.clean);
  const lostFiles = picked.filter((row) => (row.state?.changed ?? 0) > 0);
  const ending = picked.reduce((sum, row) => sum + row.sessions, 0);
  // Only the branches Roer made are deleted, so only theirs can lose commits.
  const unmerged = picked.filter((row) => row.unmerged && row.worktree.base !== null);

  const select = (paths: string[]) => setChosen(new Set(paths));
  const toggle = (path: string, on: boolean) =>
    setChosen((current) => {
      const next = new Set(current);
      if (on) next.add(path);
      else next.delete(path);
      return next;
    });

  const removeChosen = async () => {
    const done: CleanupOutcome[] = [];
    for (const row of picked) {
      const path = row.worktree.path;
      setProgress((current) => ({ ...current, [path]: "removing" }));
      try {
        done.push(await onRemove(row.worktree, dropBranches));
        setProgress((current) => ({ ...current, [path]: "removed" }));
      } catch (cause) {
        setProgress((current) => ({ ...current, [path]: { error: String(cause) } }));
      }
    }
    setChosen(new Set());
    setOutcomes(done);
    onDone();
  };

  const badges = (row: Row) => {
    const { worktree, state } = row;
    const out: { text: string; tone: string; title?: string }[] = [];
    if (worktree.locked) out.push({ text: "locked", tone: "muted", title: "Locked with git worktree lock: unlock it to remove it" });
    if (row.sessions > 0) out.push({ text: plural(row.sessions, "session"), tone: "live", title: "Running in it now: they end with it" });
    if (worktree.missing) {
      out.push({ text: "folder gone", tone: "muted", title: "Its folder was deleted or is on a drive not mounted; git still lists it" });
      return out;
    }
    if (!state) return out;
    if (state.changed > 0) out.push({ text: `${state.changed} uncommitted`, tone: "lost", title: "Files git does not have: lost with the folder" });
    if (state.ahead === 0) out.push({ text: "no new commits", tone: "done", title: `Nothing on it that ${state.target ?? "the default branch"} lacks` });
    else if (state.merged) out.push({ text: "merged", tone: "merged", title: `Its commits are on ${state.target}` });
    else if (state.upstreamGone) out.push({ text: "remote deleted", tone: "merged", title: "The branch it pushed to is gone, as a merged pull request leaves it" });
    else out.push({ text: `${plural(state.ahead, "commit")} unmerged`, tone: "warn", title: `Not on ${state.target ?? "the default branch"}: the branch keeps them unless it is deleted` });
    return out;
  };

  const status = (row: Row) => {
    const at = progress[row.worktree.path];
    if (at === "removing") return <span className="cleanup-progress">Removing…</span>;
    if (at === "removed") return <span className="cleanup-progress done">Removed</span>;
    if (at) return <span className="cleanup-progress failed" title={at.error}>Failed</span>;
    return null;
  };

  const deleted = outcomes?.flatMap((outcome) => (outcome.deletedBranch ? [outcome.deletedBranch] : [])) ?? [];
  const kept = outcomes?.flatMap((outcome) => (outcome.keptBranch ? [outcome.keptBranch] : [])) ?? [];
  const failed = Object.values(progress).filter((at) => typeof at === "object").length;

  return (
    <div className="popup-scrim" onMouseDown={(event) => event.target === event.currentTarget && !running && onClose()}>
      <div
        ref={ref}
        className="popup setup worktree-cleanup"
        role="dialog"
        aria-modal="true"
        aria-labelledby="worktree-cleanup-title"
        tabIndex={-1}
        onKeyDown={(event) => {
          if (event.key === "Escape" && !running) onClose();
        }}
      >
        <h2 id="worktree-cleanup-title">Clean up {projectName}'s worktrees</h2>
        <p>
          Removing a worktree deletes its folder. Its branch stays, so it can be opened again, unless
          it is a merged one Roer made{dropBranches ? ", or any Roer made, as you asked" : ""}. Branches Roer did not
          make always stay.
        </p>

        {!states ? (
          <p className="muted">Checking {plural(listed.length, "worktree")}…</p>
        ) : listed.length === 0 ? (
          <p className="muted">{projectName} has no worktrees besides its main checkout.</p>
        ) : (
          <>
            {failure ? <p className="setup-error">Could not read every worktree's state: {failure}</p> : null}
            <div className="cleanup-select" role="group" aria-label="Select">
              <span className="muted">Select:</span>
              <button type="button" className="link" disabled={running} onClick={() => select(safe.map((row) => row.worktree.path))}>
                Done with ({safe.length})
              </button>
              <button type="button" className="link" disabled={running} onClick={() => select(clean.map((row) => row.worktree.path))}>
                All clean ({clean.length})
              </button>
              <button type="button" className="link" disabled={running} onClick={() => select(removable.map((row) => row.worktree.path))}>
                All ({removable.length})
              </button>
              <button type="button" className="link" disabled={running} onClick={() => select([])}>
                None
              </button>
            </div>
            <ul className="cleanup-list" aria-label="Worktrees">
              {rows.map((row) => {
                const { worktree, state } = row;
                const gone = progress[worktree.path] === "removed";
                const name = checkoutName(worktree);
                return (
                  <li key={worktree.path} className={gone ? "cleanup-row removed" : "cleanup-row"}>
                    <label title={shorten(worktree.path, home)}>
                      <input
                        type="checkbox"
                        aria-label={name}
                        checked={chosen.has(worktree.path)}
                        disabled={running || gone || worktree.locked}
                        onChange={(event) => toggle(worktree.path, event.target.checked)}
                      />
                      <span className="cleanup-name">
                        <span className="cleanup-branch">{name}</span>
                        <span className="cleanup-path">{shorten(worktree.path, home)}</span>
                      </span>
                      <span className="cleanup-badges">
                        {status(row) ??
                          badges(row).map((badge) => (
                            <span key={badge.text} className={`cleanup-badge ${badge.tone}`} title={badge.title}>
                              {badge.text}
                            </span>
                          ))}
                      </span>
                      <span className="cleanup-age" title={state?.lastCommit ? new Date(state.lastCommit * 1000).toLocaleString() : undefined}>
                        {state?.lastCommit ? relativeAge(state.lastCommit) : ""}
                      </span>
                    </label>
                  </li>
                );
              })}
            </ul>

            {outcomes ? (
              <p role="status">
                Removed {plural(outcomes.length, "worktree")}.
                {deleted.length > 0 ? ` Deleted ${plural(deleted.length, "branch", "branches")}.` : ""}
                {kept.length > 0 ? ` Kept ${plural(kept.length, "branch", "branches")} with unmerged commits: ${kept.join(", ")}.` : ""}
                {failed > 0 ? ` ${plural(failed, "removal")} failed: point at Failed to see why.` : ""}
              </p>
            ) : (
              <>
                <label className="setup-option">
                  <input type="checkbox" checked={dropBranches} disabled={running} onChange={(event) => setDropBranches(event.target.checked)} />
                  <span>
                    Also delete the branches Roer made for them
                    {dropBranches && unmerged.length > 0 ? (
                      <span className="setup-error">
                        {plural(unmerged.length, "branch has", "branches have")} commits found on no other branch, lost with it.
                      </span>
                    ) : null}
                  </span>
                </label>
                {picked.length > 0 && (lostFiles.length > 0 || ending > 0) ? (
                  <p className="setup-error">
                    {lostFiles.length > 0 ? `${plural(lostFiles.length, "worktree has", "worktrees have")} uncommitted files, lost with ${lostFiles.length === 1 ? "it" : "them"}. ` : ""}
                    {ending > 0 ? `${plural(ending, "session")} running in them ${ending === 1 ? "ends" : "end"}.` : ""}
                  </p>
                ) : null}
              </>
            )}
          </>
        )}

        <div className="setup-actions">
          <button type="button" disabled={running} onClick={onClose}>
            {outcomes ? "Close" : "Cancel"}
          </button>
          {outcomes ? null : (
            <button type="button" className="primary danger" disabled={running || picked.length === 0} onClick={() => void removeChosen()}>
              {running ? "Removing…" : picked.length === 0 ? "Remove" : `Remove ${plural(picked.length, "worktree")}`}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
