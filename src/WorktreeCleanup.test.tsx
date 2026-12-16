import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { worktreeStates, type Worktree, type WorktreeState } from "./lib/worktrees";
import { WorktreeCleanup, type CleanupOutcome } from "./WorktreeCleanup";

vi.mock("./lib/worktrees", () => ({ worktreeStates: vi.fn() }));

const DAY = 86400;
const now = Math.floor(Date.now() / 1000);
const wt = (branch: string, extra: Partial<Worktree> = {}): Worktree => ({
  path: `/Users/test/.roer/worktrees/roer/${branch}`,
  branch,
  commit: "abc1234",
  main: false,
  base: "main",
  locked: false,
  missing: false,
  ...extra,
});
const state = (worktree: Worktree, extra: Partial<WorktreeState> = {}): WorktreeState => ({
  path: worktree.path,
  lastCommit: now - DAY,
  changed: 0,
  target: "origin/main",
  ahead: 2,
  merged: false,
  upstreamGone: false,
  ...extra,
});

const main = wt("main", { path: "/work/roer", main: true });
const merged = wt("merged");
const stale = wt("stale");
const fresh = wt("fresh");
const dirty = wt("dirty");
const busy = wt("busy");
// A branch that was already there, only checked out: not Roer's to delete.
const gone = wt("gone", { missing: true, base: null });
const locked = wt("locked", { locked: true });
const all = [main, merged, stale, fresh, dirty, busy, gone, locked];

type Remove = (worktree: Worktree, dropBranch: boolean) => Promise<CleanupOutcome>;

function renderCleanup(onRemove = vi.fn<Remove>(async () => ({ deletedBranch: null, keptBranch: null }))) {
  const onDone = vi.fn();
  const onClose = vi.fn();
  render(
    <WorktreeCleanup
      projectName="roer"
      projectPath="/work/roer"
      worktrees={all}
      sessionsIn={(worktree) => (worktree === busy ? 2 : 0)}
      home="/Users/test"
      onRemove={onRemove}
      onDone={onDone}
      onClose={onClose}
    />,
  );
  return { onRemove, onDone, onClose };
}

const box = (name: string) => screen.getByRole("checkbox", { name });
const row = (name: string) => box(name).closest("li") as HTMLElement;

describe("the worktree cleanup", () => {
  beforeEach(() => {
    vi.mocked(worktreeStates).mockReset().mockResolvedValue([
      state(merged, { merged: true, lastCommit: now - 3 * DAY }),
      state(stale, { lastCommit: now - 30 * DAY }),
      // As the backend gives it: no commits of its own counts as merged.
      state(fresh, { ahead: 0, merged: true, lastCommit: now - DAY }),
      state(dirty, { changed: 3, merged: true, lastCommit: now - 40 * DAY }),
      state(busy, { upstreamGone: true }),
      state(gone, { lastCommit: now - 10 * DAY }),
      state(locked, { merged: true }),
    ]);
  });

  it("says what each holds, oldest first, with the ones plainly done with ticked", async () => {
    renderCleanup();
    await screen.findByRole("checkbox", { name: "merged" });
    const names = within(screen.getByRole("list", { name: "Worktrees" }))
      .getAllByRole("checkbox")
      .map((input) => input.getAttribute("aria-label"));
    // The main checkout is not offered; the oldest come first.
    expect(names).not.toContain("main");
    expect(names.slice(0, 2)).toEqual(["dirty", "stale"]);

    expect(row("merged")).toHaveTextContent("merged");
    expect(row("fresh")).toHaveTextContent("no new commits");
    expect(row("stale")).toHaveTextContent("2 commits unmerged");
    expect(row("dirty")).toHaveTextContent("3 uncommitted");
    expect(row("busy")).toHaveTextContent("2 sessions");
    expect(row("busy")).toHaveTextContent("remote deleted");
    expect(row("gone")).toHaveTextContent("folder gone");

    // Merged, untouched for weeks, or with no folder: nothing in them is lost.
    expect(box("merged")).toBeChecked();
    expect(box("stale")).toBeChecked();
    expect(box("gone")).toBeChecked();
    // Fresh, holding work, or in use: left for you to tick.
    expect(box("fresh")).not.toBeChecked();
    expect(box("dirty")).not.toBeChecked();
    expect(box("busy")).not.toBeChecked();
    expect(box("locked")).toBeDisabled();
    expect(screen.getByRole("button", { name: "Remove 3 worktrees" })).toBeEnabled();
  });

  it("selects by kind, and warns of what a pick would lose", async () => {
    renderCleanup();
    await screen.findByRole("checkbox", { name: "merged" });
    fireEvent.click(screen.getByRole("button", { name: "All clean (4)" }));
    expect(box("fresh")).toBeChecked();
    expect(box("dirty")).not.toBeChecked();

    fireEvent.click(screen.getByRole("button", { name: "All (6)" }));
    expect(screen.getByText(/1 worktree has uncommitted files, lost with it/)).toBeInTheDocument();
    expect(screen.getByText(/2 sessions running in them end/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("checkbox", { name: /Also delete the branches Roer made/ }));
    // Stale's commits are nowhere else; merged and landed ones do not count, nor gone's branch, which Roer
    // did not make and so never deletes.
    expect(screen.getByText(/1 branch has commits found on no other branch/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "None" }));
    expect(screen.getByRole("button", { name: "Remove" })).toBeDisabled();
  });

  it("removes the ticked ones in turn, marks each, and says what became of their branches", async () => {
    const onRemove = vi.fn<Remove>(async (worktree) =>
      worktree === stale
        ? { deletedBranch: null, keptBranch: "stale" }
        : worktree === gone
          ? Promise.reject(new Error("locked by another process"))
          : { deletedBranch: worktree.branch, keptBranch: null },
    );
    const { onDone } = renderCleanup(onRemove);
    await screen.findByRole("checkbox", { name: "merged" });

    fireEvent.click(screen.getByRole("button", { name: "Remove 3 worktrees" }));
    await waitFor(() => expect(onDone).toHaveBeenCalled());
    expect(onRemove.mock.calls.map(([worktree, drop]) => [worktree.branch, drop])).toEqual([
      ["stale", false],
      ["gone", false],
      ["merged", false],
    ]);
    expect(row("merged")).toHaveTextContent("Removed");
    expect(row("gone")).toHaveTextContent("Failed");
    expect(screen.getByRole("status")).toHaveTextContent(
      "Removed 2 worktrees. Deleted 1 branch. Kept 1 branch with unmerged commits: stale. 1 removal failed",
    );
    expect(screen.queryByRole("button", { name: /^Remove/ })).not.toBeInTheDocument();
  });

  it("passes on deleting branches when asked, and closes on Escape", async () => {
    const { onRemove, onClose } = renderCleanup();
    await screen.findByRole("checkbox", { name: "merged" });
    fireEvent.click(screen.getByRole("button", { name: "None" }));
    fireEvent.click(box("fresh"));
    fireEvent.click(screen.getByRole("checkbox", { name: /Also delete the branches Roer made/ }));
    fireEvent.click(screen.getByRole("button", { name: "Remove 1 worktree" }));
    await waitFor(() => expect(onRemove).toHaveBeenCalledWith(fresh, true));

    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    expect(onClose).toHaveBeenCalled();
  });
});
