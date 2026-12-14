/**
 * Typed bridge to the Rust worktree layer: a checkout of its own per task.
 * Git is the record of them, so the list is read afresh, never kept.
 */
import { invoke } from "./backend";

export interface Worktree {
  path: string;
  /** `null` when detached. */
  branch: string | null;
  /** The checked-out commit, abbreviated. */
  commit: string;
  /** The repository's main checkout, which is never removed from here. */
  main: boolean;
  /** What the branch was started from, when Roer started it. */
  base: string | null;
  locked: boolean;
  /** Its folder is not there: deleted by hand, or on a drive not mounted.
   * Git still knows it, and nothing here prunes it. */
  missing: boolean;
}

export interface CreatedWorktree {
  worktree: Worktree;
  /** The branch was already there and is only checked out. */
  existingBranch: boolean;
  /** What `.worktreeinclude` named that could not be copied. */
  warnings: string[];
}

/** What a cleanup shows of a linked worktree, read on asking: `listWorktrees` is polled and stays cheap. */
export interface WorktreeState {
  path: string;
  /** When its checked-out commit was made, in seconds since the epoch; 0 when unknown. */
  lastCommit: number;
  /** Uncommitted and untracked files, ignored ones not counted. */
  changed: number;
  /** What its branch is measured against: its recorded base, else the default branch. */
  target: string | null;
  /** Commits it has that `target` has not. */
  ahead: number;
  /** None of its commits is missing from `target`, by content: none of its own, or a rebase merge landed them. */
  merged: boolean;
  /** Its branch tracked a remote branch that has gone, as a merged pull request leaves it. */
  upstreamGone: boolean;
}

export type WorktreeRemoval =
  | { kind: "removed"; deletedBranch: string | null; unmergedBranch: string | null }
  | { kind: "dirty"; files: string[] };

/** Every worktree of the repository `cwd` is in, the main checkout first. */
export const listWorktrees = (cwd: string): Promise<Worktree[]> => invoke("worktree_list", { cwd });

/** A new worktree named `name`, its branch started from `base` (the
 * repository's default branch without one). */
export const createWorktree = (cwd: string, name: string, base?: string): Promise<CreatedWorktree> =>
  invoke("worktree_create", { cwd, name, base: base?.trim() || null });

/** Where `branch` can be checked out from to put a removed worktree back: itself, or a remote's of that name
 * (`origin/scroll`) when it was deleted with its worktree. Null when neither is left. */
export const restorableWorktree = (cwd: string, branch: string): Promise<string | null> =>
  invoke("worktree_restorable", { cwd, branch });

/** Puts back a removed worktree of the repository `cwd` is in, at `path` and on `branch`, as it was. */
export const restoreWorktree = (cwd: string, path: string, branch: string): Promise<CreatedWorktree> =>
  invoke("worktree_restore", { cwd, path, branch });

/** Removes a linked worktree. Without `force`, one with work in it is kept
 * and its files are handed back instead. */
export const removeWorktree = (path: string, force = false): Promise<WorktreeRemoval> =>
  invoke("worktree_remove", { path, force });

/** What removing it would lose: its uncommitted and untracked files. */
export const uncommittedInWorktree = (path: string): Promise<string[]> => invoke("worktree_uncommitted", { path });

/** Deletes a branch whatever it holds, once someone said its commits can go. */
export const deleteWorktreeBranch = (cwd: string, branch: string): Promise<void> =>
  invoke("worktree_delete_branch", { cwd, branch });

/** The state of every linked worktree of the repository `cwd` is in. */
export const worktreeStates = (cwd: string): Promise<WorktreeState[]> => invoke("worktree_states", { cwd });

/** Forgets a worktree of the repository `cwd` is in whose folder has gone, which `removeWorktree` cannot start from. */
export const forgetWorktree = (cwd: string, path: string): Promise<WorktreeRemoval> =>
  invoke("worktree_forget", { cwd, path });
