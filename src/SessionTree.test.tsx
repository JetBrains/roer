import { act, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { resetAskAgent, useAskAgent } from "./lib/askAgent";
import { confirmAction } from "./lib/confirm";
import { gitChanges, gitRepo } from "./lib/git";
import { listProjects } from "./lib/projects";
import { killSession, listClaudeSessions, listPastSessions, listSessions, roerStatus, type SessionInfo } from "./lib/pty";
import { useSessionBrowser } from "./lib/useSessionBrowser";
import { listWorkspaces } from "./lib/workspaces";
import {
  deleteWorktreeBranch,
  forgetWorktree,
  listWorktrees,
  removeWorktree,
  uncommittedInWorktree,
  type Worktree,
} from "./lib/worktrees";
import type { OpenRequest } from "./SessionBrowser";
import { buildTree } from "./lib/checkouts";
import { byLiveRank, filterTree, orderTree, SessionTree } from "./SessionTree";

vi.mock("./lib/pty", () => ({
  killSession: vi.fn(),
  listSessions: vi.fn(),
  listPastSessions: vi.fn(),
  listClaudeSessions: vi.fn(),
  roerStatus: vi.fn(),
}));
vi.mock("./lib/confirm", () => ({ confirmAction: vi.fn() }));
vi.mock("./lib/git", () => ({ gitRepo: vi.fn(), gitChanges: vi.fn(), gitReposIn: vi.fn(async () => []) }));
vi.mock("./lib/notify", () => ({ notify: vi.fn(async () => undefined) }));
vi.mock("./lib/workspaces", () => ({
  listWorkspaces: vi.fn(async () => []),
  workspaceAssignments: vi.fn(async () => ({})),
  assignSession: vi.fn(),
  unassignSession: vi.fn(),
}));
vi.mock("./lib/projects", () => ({ listProjects: vi.fn(async () => []) }));
vi.mock("./lib/worktrees", () => ({
  listWorktrees: vi.fn(async () => []),
  createWorktree: vi.fn(),
  removeWorktree: vi.fn(),
  uncommittedInWorktree: vi.fn(async () => []),
  deleteWorktreeBranch: vi.fn(),
  forgetWorktree: vi.fn(),
}));

const project = { id: "p1", name: "roer", path: "/work/roer" };
const main: Worktree = { path: "/work/roer", branch: "main", commit: "abc1234", main: true, base: null, locked: false, missing: false };
const linked: Worktree = {
  path: "/Users/test/.roer/worktrees/roer/fix-login",
  branch: "fix-login",
  commit: "def5678",
  main: false,
  base: "origin/main",
  locked: false,
  missing: false,
};
const session = (pane: string, cwd: string, extra: Partial<SessionInfo> = {}): SessionInfo => ({
  id: pane,
  session: `s${pane}`,
  pane,
  attached: false,
  cwd,
  command: "zsh",
  ...extra,
});

describe("sorting sessions into checkouts", () => {
  it("puts each session under the checkout that holds it most closely", () => {
    // The worktree's folder is not under the main checkout here, but even
    // where it is, the nearer checkout wins.
    const nested: Worktree = { ...linked, path: "/work/roer/.wt/nested" };
    const tree = buildTree(
      [project],
      { [project.path]: [main, linked, nested] },
      {},
      [session("%1", "/work/roer/src"), session("%2", `${linked.path}/app`), session("%3", "/work/roer/.wt/nested")],
      (s) => s.cwd, byLiveRank(new Set()),
    );
    const panes = tree.projects[0].checkouts.map((checkout) => checkout.items.map((s) => s.pane));
    expect(panes).toEqual([["%1"], ["%2"], ["%3"]]);
    expect(tree.elsewhere).toEqual([]);
  });

  it("keeps what no checkout holds apart, and a Project git has not listed as its own folder", () => {
    const tree = buildTree([project], {}, {}, [session("%1", "/work/roer"), session("%2", "/tmp")], (s) => s.cwd, byLiveRank(new Set()));
    expect(tree.projects[0].checkouts.map((checkout) => checkout.worktree.path)).toEqual(["/work/roer"]);
    expect(tree.projects[0].checkouts[0].items.map((s) => s.pane)).toEqual(["%1"]);
    expect(tree.elsewhere.map((s) => s.pane)).toEqual(["%2"]);
  });

  it("lists what waits on you first", () => {
    const tree = buildTree(
      [project],
      { [project.path]: [main] },
      {},
      [session("%1", "/work/roer"), session("%2", "/work/roer", { state: "waiting" })],
      (s) => s.cwd, byLiveRank(new Set(["%2"])),
    );
    expect(tree.projects[0].checkouts[0].items.map((s) => s.pane)).toEqual(["%2", "%1"]);
  });

  it("keeps two Projects of one repository to their own checkouts, and leaves out missing ones", () => {
    const ux = { id: "p2", name: "roer-ux", path: "/work/roer-ux" };
    const uxCheckout: Worktree = { ...linked, path: "/work/roer-ux", branch: "ux" };
    const gone: Worktree = { ...linked, path: "/Volumes/usb/roer-old", branch: "old", missing: true };
    const listed = [main, uxCheckout, linked, gone];
    const tree = buildTree(
      [project, ux],
      { [project.path]: listed, [ux.path]: listed },
      {},
      [session("%1", "/work/roer-ux/src")],
      (s) => s.cwd,
      byLiveRank(new Set()),
    );
    expect(tree.projects[0].checkouts.map((c) => c.worktree.branch)).toEqual(["main", "fix-login"]);
    expect(tree.projects[1].checkouts.map((c) => c.worktree.branch)).toEqual(["ux"]);
    expect(tree.projects[1].checkouts[0].items.map((s) => s.pane)).toEqual(["%1"]);
  });

  it("goes by the worktrees the repository was found with until git's list is read", () => {
    const repo = { root: "/work/roer", main: "/work/roer", worktrees: ["/work/roer", "/work/roer-ux"] };
    const tree = buildTree([project], {}, { [project.path]: repo }, [session("%1", "/work/roer-ux/src")], (s) => s.cwd, byLiveRank(new Set()));
    expect(tree.projects[0].checkouts.map((checkout) => checkout.items.length)).toEqual([0, 1]);
    expect(tree.elsewhere).toEqual([]);
  });

  it("keeps what the Workspace's folder holds outside its Projects apart from what is elsewhere", () => {
    const tree = buildTree(
      [project],
      { [project.path]: [main] },
      {},
      [session("%1", "/work"), session("%2", "/work/roer/src"), session("%3", "/work/notes"), session("%4", "/tmp")],
      (s) => s.cwd,
      byLiveRank(new Set()),
      "/work",
    );
    expect(tree.projects[0].checkouts[0].items.map((s) => s.pane)).toEqual(["%2"]);
    expect(tree.inFolder.map((s) => s.pane)).toEqual(["%1", "%3"]);
    expect(tree.elsewhere.map((s) => s.pane)).toEqual(["%4"]);
  });
});

describe("ordering worktrees and finding sessions", () => {
  const wt = (branch: string): Worktree => ({ ...linked, path: `/work/wt/${branch}`, branch });
  const worktrees = [main, wt("old-idle"), wt("busy"), wt("empty"), wt("waits")];
  const sessions = [
    session("%1", "/work/wt/old-idle", { opened: 100 }),
    session("%2", "/work/wt/busy", { command: "claude", state: "working", opened: 50, title: "✳ Login fix" }),
    session("%3", "/work/wt/waits", { command: "claude", state: "waiting", opened: 10 }),
  ];
  const waiting = new Set(["%3"]);
  const tree = () => orderTree([project], { [project.path]: worktrees }, {}, sessions, waiting);

  it("puts the main checkout first, then worktrees waiting on you, then by the session opened last, then the empty ones", () => {
    expect(tree().projects[0].checkouts.map((c) => c.worktree.branch)).toEqual(["main", "waits", "old-idle", "busy", "empty"]);
    // An agent starting work moves nothing.
    const working = orderTree([project], { [project.path]: worktrees }, {}, sessions.map((s) => (s.pane === "%1" ? { ...s, state: "working" } : s)), waiting);
    expect(working.projects[0].checkouts.map((c) => c.worktree.branch)).toEqual(["main", "waits", "old-idle", "busy", "empty"]);
  });

  it("finds sessions by their name, their branch or their project, and empty worktrees by their branch", () => {
    const branches = (query: string) =>
      filterTree(tree(), query).projects.flatMap((node) => node.checkouts.map((c) => `${c.worktree.branch}:${c.items.map((s) => s.pane).join(",")}`));
    expect(branches("login")).toEqual(["busy:%2"]);
    expect(branches("EMP")).toEqual(["empty:"]);
    expect(branches("roer wait")).toEqual(["waits:%3"]);
    expect(branches("nothing-like-it")).toEqual([]);
    expect(filterTree(tree(), "  ")).toEqual(tree());
    // What runs in the Workspace's folder is found by the folder's name too.
    const withFolder = { ...tree(), inFolder: [session("%9", "/work", { title: "✳ Upgrade deps" })] };
    expect(filterTree(withFolder, "work upgrade", "work").inFolder.map((s) => s.pane)).toEqual(["%9"]);
    expect(filterTree(withFolder, "login", "work").inFolder).toEqual([]);
  });
});

function Harness({
  onOpen,
  token = "none",
  openCleanup = vi.fn(),
}: {
  onOpen: (request: OpenRequest) => void;
  token?: string;
  openCleanup?: (projectPath: string) => void;
}) {
  const browser = useSessionBrowser({ token, onOpen });
  return (
    <SessionTree
      status={browser.status}
      workspaces={browser.workspaces}
      assignments={browser.assignments}
      handleAssign={browser.handleAssign}
      handleEndSession={browser.handleEndSession}
      waiting={browser.waiting}
      repos={browser.repos}
      stats={browser.stats}
      visibleSessions={browser.visibleSessions}
      activePane={browser.activePane}
      worktrees={browser.worktrees}
      openNewWorktree={browser.openNewWorktree}
      openInWorktree={browser.openInWorktree}
      openPickAgent={browser.openPickAgent}
      handleRemoveWorktree={browser.handleRemoveWorktree}
      openCleanup={openCleanup}
      folderInView={browser.folderInView}
      treePick={browser.treePick}
      setTreePick={browser.setTreePick}
      projects={browser.projectsInView}
      onOpen={onOpen}
    />
  );
}

/** The tree with where a plain New session would start beside it. */
function WithNewSession({ onOpen }: { onOpen: (request: OpenRequest) => void }) {
  const browser = useSessionBrowser({ token: "none", onOpen });
  const openCleanup = browser.openCleanup;
  return (
    <>
      <output aria-label="New session starts in">{browser.newSessionCwd()}</output>
      <SessionTree
        status={browser.status}
        workspaces={browser.workspaces}
        assignments={browser.assignments}
        handleAssign={browser.handleAssign}
        handleEndSession={browser.handleEndSession}
        waiting={browser.waiting}
        repos={browser.repos}
        stats={browser.stats}
        visibleSessions={browser.visibleSessions}
        activePane={browser.activePane}
        worktrees={browser.worktrees}
        openNewWorktree={browser.openNewWorktree}
        openInWorktree={browser.openInWorktree}
        openPickAgent={browser.openPickAgent}
        handleRemoveWorktree={browser.handleRemoveWorktree}
      openCleanup={openCleanup}
        folderInView={browser.folderInView}
        treePick={browser.treePick}
        setTreePick={browser.setTreePick}
        projects={browser.projectsInView}
        onOpen={onOpen}
      />
    </>
  );
}

describe("the session tree", () => {
  beforeEach(() => {
    vi.mocked(listSessions).mockReset().mockResolvedValue([]);
    vi.mocked(listPastSessions).mockReset().mockResolvedValue([]);
    vi.mocked(listClaudeSessions).mockReset().mockResolvedValue([]);
    vi.mocked(gitRepo).mockReset().mockResolvedValue(null);
    vi.mocked(gitChanges).mockReset().mockRejectedValue(new Error("not a repository"));
    vi.mocked(roerStatus).mockReset().mockResolvedValue({ bin: "roer", available: true, home: "/Users/test" });
    vi.mocked(listWorkspaces).mockReset().mockResolvedValue([{ id: "w1", name: "Roer", projects: ["p1"] }]);
    vi.mocked(listProjects).mockReset().mockResolvedValue([project]);
    vi.mocked(listWorktrees).mockReset().mockResolvedValue([main, linked]);
  });

  it("shows each checkout, opens a session in place, and starts a new one in a worktree", async () => {
    vi.mocked(listSessions).mockResolvedValue([
      session("%3", `${linked.path}/src`, { command: "claude", title: "✳ Login fix", state: "waiting" }),
    ]);
    const onOpen = vi.fn();
    render(<Harness onOpen={onOpen} />);

    const tree = within(await screen.findByRole("region", { name: "Running sessions" }));
    expect(await tree.findByText("main")).toBeInTheDocument();
    const row = await tree.findByTitle(/^s%3 /);
    expect(row).toHaveTextContent("Login fix");
    fireEvent.click(row);
    expect(onOpen).toHaveBeenCalledWith(expect.objectContaining({ args: ["attach", "%3"], pane: "%3" }));

    fireEvent.click(tree.getByRole("button", { name: "Start a session in fix-login" }));
    expect(onOpen).toHaveBeenLastCalledWith(expect.objectContaining({ args: ["new"], cwd: linked.path }));
    // The Project's own +: its main checkout, without asking where.
    fireEvent.click(tree.getByRole("button", { name: "Start a session in roer" }));
    expect(onOpen).toHaveBeenLastCalledWith(expect.objectContaining({ args: ["new"], cwd: main.path }));
    // The main checkout is the Project itself: nothing to remove.
    expect(tree.queryByRole("button", { name: "Remove the worktree main" })).not.toBeInTheDocument();
  });

  it("lists the Workspace's folder after its projects, and starts a session across them there", async () => {
    vi.mocked(listWorkspaces).mockResolvedValue([{ id: "w1", name: "work", projects: ["p1"], folder: "/work" }]);
    vi.mocked(listSessions).mockResolvedValue([session("%1", "/work"), session("%2", "/tmp")]);
    const onOpen = vi.fn();
    render(<Harness onOpen={onOpen} />);

    const tree = within(await screen.findByRole("region", { name: "Running sessions" }));
    const folder = (await tree.findByText("all projects")).closest(".tree-project") as HTMLElement;
    expect(within(folder).getByTitle(/^s%1 /)).toBeInTheDocument();
    expect(within(folder).queryByTitle(/^s%2 /)).not.toBeInTheDocument();
    expect(tree.getByText("Elsewhere")).toBeInTheDocument();

    fireEvent.click(within(folder).getByRole("button", { name: "Start a session in all projects" }));
    expect(onOpen).toHaveBeenLastCalledWith(expect.objectContaining({ args: ["new"], cwd: "/work" }));
  });

  it("filters the tree as you type, through folds, and opens the picked session on Enter", async () => {
    localStorage.setItem("roer:folded-tree", JSON.stringify([`checkout-${linked.path}`]));
    vi.mocked(listSessions).mockResolvedValue([
      session("%3", `${linked.path}/src`, { command: "claude", title: "✳ Login fix" }),
      session("%4", "/work/roer", { command: "claude", title: "✳ Release notes" }),
    ]);
    const onOpen = vi.fn();
    render(<Harness onOpen={onOpen} />);
    const tree = within(await screen.findByRole("region", { name: "Running sessions" }));
    await tree.findByTitle(/^s%4 /);
    expect(tree.queryByTitle(/^s%3 /)).not.toBeInTheDocument();

    // Enter with nothing typed opens nothing.
    fireEvent.keyDown(tree.getByRole("searchbox", { name: "Find a session" }), { key: "Enter" });
    expect(onOpen).not.toHaveBeenCalled();

    // Typing on a row is a speed search.
    fireEvent.keyDown(tree.getByTitle(/^s%4 /), { key: "l" });
    const search = tree.getByRole("searchbox", { name: "Find a session" });
    expect(search).toHaveValue("l");
    expect(search).toHaveFocus();
    fireEvent.change(search, { target: { value: "login" } });
    expect(tree.getByTitle(/^s%3 /)).toBeInTheDocument();
    expect(tree.queryByTitle(/^s%4 /)).not.toBeInTheDocument();
    fireEvent.keyDown(search, { key: "Enter" });
    expect(onOpen).toHaveBeenCalledWith(expect.objectContaining({ args: ["attach", "%3"] }));
    expect(search).toHaveValue("");

    fireEvent.change(search, { target: { value: "zzz" } });
    expect(tree.getByText("Nothing matches “zzz”.")).toBeInTheDocument();
    fireEvent.keyDown(search, { key: "Escape" });
    expect(search).toHaveValue("");
    localStorage.removeItem("roer:folded-tree");
  });

  it("says a request waits for a session's agent, whichever session is on the stage", async () => {
    resetAskAgent();
    vi.mocked(listSessions).mockResolvedValue([
      session("%3", `${linked.path}/src`, { command: "claude", state: "working" }),
      session("%4", linked.path),
    ]);
    const { result } = renderHook(() => useAskAgent("%3", "working"));
    await act(() => result.current.ask("Make me a tab", "a tab that shows the weather"));
    render(<Harness onOpen={vi.fn()} />);

    const tree = within(await screen.findByRole("region", { name: "Running sessions" }));
    const row = await tree.findByTitle(/^s%3 /);
    expect(within(row).getByText("1 queued")).toHaveAttribute("title", expect.stringContaining("a tab that shows the weather"));
    expect(within(await tree.findByTitle(/^s%4 /)).queryByText(/queued/)).not.toBeInTheDocument();
    resetAskAgent();
  });

  it("folds a branch and a project, saying how much is hidden and that one waits", async () => {
    localStorage.removeItem("roer:folded-tree");
    vi.mocked(listSessions).mockResolvedValue([
      session("%3", `${linked.path}/src`, { command: "claude", state: "waiting" }),
      session("%4", linked.path),
    ]);
    render(<Harness onOpen={vi.fn()} />);

    const tree = within(await screen.findByRole("region", { name: "Running sessions" }));
    await tree.findByTitle(/^s%3 /);
    const head = (name: string) => tree.getByRole("button", { name }).parentElement as HTMLElement;
    // A branch with nothing in it has nothing to fold.
    expect(within(head("main")).queryByRole("button", { name: "Fold" })).not.toBeInTheDocument();

    // The name picks; the chevron folds.
    fireEvent.click(within(head("fix-login")).getByRole("button", { name: "Fold" }));
    expect(tree.queryByTitle(/^s%3 /)).not.toBeInTheDocument();
    expect(tree.getByTitle("2 hidden")).toHaveTextContent("2");

    fireEvent.click(within(head("roer")).getByRole("button", { name: "Fold" }));
    expect(tree.queryByText("fix-login")).not.toBeInTheDocument();
    expect(JSON.parse(localStorage.getItem("roer:folded-tree") ?? "[]")).toEqual([
      `checkout-${linked.path}`,
      "project-p1",
    ]);
    localStorage.removeItem("roer:folded-tree");
  });

  it("starts New session in a Project or a checkout picked by its name, and lets go when picked again", async () => {
    localStorage.removeItem("roer:folded-tree");
    vi.mocked(listSessions).mockResolvedValue([session("%3", `${linked.path}/src`, { command: "claude" })]);
    render(<WithNewSession onOpen={vi.fn()} />);
    const tree = within(await screen.findByRole("region", { name: "Running sessions" }));
    await tree.findByTitle(/^s%3 /);
    const where = screen.getByRole("status", { name: "New session starts in" });

    const roer = tree.getByRole("button", { name: "roer" });
    fireEvent.click(roer);
    expect(roer).toHaveAttribute("aria-pressed", "true");
    expect(where).toHaveTextContent(project.path);
    // Picking keeps what is folded as it was.
    expect(tree.getByTitle(/^s%3 /)).toBeInTheDocument();

    fireEvent.click(tree.getByRole("button", { name: "fix-login" }));
    expect(roer).toHaveAttribute("aria-pressed", "false");
    expect(where).toHaveTextContent(linked.path);

    fireEvent.click(tree.getByRole("button", { name: "fix-login" }));
    expect(tree.getByRole("button", { name: "fix-login" })).toHaveAttribute("aria-pressed", "false");
  });

  it("puts a session under the worktree its agent works in, though its process stays in the main checkout", async () => {
    vi.mocked(listSessions).mockResolvedValue([
      { ...session("%3", project.path, { command: "claude" }), worksIn: linked.path },
      session("%4", project.path),
    ]);
    render(<Harness onOpen={vi.fn()} />);
    const tree = within(await screen.findByRole("region", { name: "Running sessions" }));
    // Under no checkout until git's list of worktrees is read.
    await tree.findByRole("button", { name: "fix-login" });
    const checkoutOf = async (pane: string) => (await tree.findByTitle(new RegExp(`^s${pane} `))).closest(".tree-checkout");
    expect(within((await checkoutOf("%3")) as HTMLElement).getByRole("button", { name: "fix-login" })).toBeInTheDocument();
    expect(within((await checkoutOf("%4")) as HTMLElement).getByRole("button", { name: "main" })).toBeInTheDocument();
  });

  it("names a checkout by the branch it has switched to, without the stage changing", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      vi.mocked(listSessions).mockResolvedValue([session("%1", "/work/roer")]);
      render(<Harness onOpen={vi.fn()} />);
      const tree = within(await screen.findByRole("region", { name: "Running sessions" }));
      expect(await tree.findByRole("button", { name: "main" })).toBeInTheDocument();

      // `git switch -c test` in a terminal.
      vi.mocked(listWorktrees).mockResolvedValue([{ ...main, branch: "test" }, linked]);
      for (let poll = 0; poll < 10; poll += 1) await vi.advanceTimersByTimeAsync(3000);

      expect(await tree.findByRole("button", { name: "test" })).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it("asks once about everything removal loses, ends its sessions only then, and asks about commits", async () => {
    vi.mocked(listSessions).mockResolvedValue([session("%3", `${linked.path}/src`, { command: "claude" })]);
    vi.mocked(uncommittedInWorktree).mockReset().mockResolvedValue(["notes.md"]);
    vi.mocked(confirmAction).mockReset().mockResolvedValue(true);
    vi.mocked(killSession).mockReset().mockResolvedValue(undefined);
    vi.mocked(removeWorktree)
      .mockReset()
      .mockResolvedValue({ kind: "removed", deletedBranch: null, unmergedBranch: "fix-login" });
    vi.mocked(deleteWorktreeBranch).mockReset().mockResolvedValue(undefined);
    render(<Harness onOpen={vi.fn()} />);

    fireEvent.click(await screen.findByRole("button", { name: "Remove the worktree fix-login" }));
    await waitFor(() => expect(deleteWorktreeBranch).toHaveBeenCalledWith("/work/roer", "fix-login"));
    const asked = vi.mocked(confirmAction).mock.calls.map(([message]) => message);
    expect(asked).toHaveLength(2);
    expect(asked[0]).toMatch(/notes\.md/);
    expect(asked[0]).toMatch(/The session running in it ends/);
    expect(asked[1]).toMatch(/commits no other branch has/);
    expect(killSession).toHaveBeenCalledWith("%3");
    expect(removeWorktree).toHaveBeenCalledWith(linked.path, true);
  });

  it("says an agent working in a worktree from the main checkout keeps running when it is removed", async () => {
    vi.mocked(uncommittedInWorktree).mockReset().mockResolvedValue([]);
    vi.mocked(confirmAction).mockReset().mockResolvedValue(false);
    vi.mocked(killSession).mockReset();
    vi.mocked(listSessions).mockResolvedValue([{ ...session("%3", main.path, { command: "claude" }), worksIn: linked.path }]);
    render(<Harness onOpen={vi.fn()} />);

    fireEvent.click(await screen.findByRole("button", { name: "Remove the worktree fix-login" }));
    await waitFor(() => expect(confirmAction).toHaveBeenCalled());
    const [asked] = vi.mocked(confirmAction).mock.calls[0];
    expect(asked).toMatch(/The agent of a session working in it keeps running, outside it/);
    expect(asked).not.toMatch(/running in it ends/);
    expect(killSession).not.toHaveBeenCalled();
  });

  it("asks again about work written after the question, and leaves it when told to", async () => {
    vi.mocked(uncommittedInWorktree).mockReset().mockResolvedValue([]);
    vi.mocked(confirmAction).mockReset().mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    vi.mocked(removeWorktree).mockReset().mockResolvedValue({ kind: "dirty", files: ["late.md"] });
    render(<Harness onOpen={vi.fn()} />);

    fireEvent.click(await screen.findByRole("button", { name: "Remove the worktree fix-login" }));
    await waitFor(() => expect(confirmAction).toHaveBeenCalledTimes(2));
    expect(vi.mocked(confirmAction).mock.calls[1][0]).toMatch(/late\.md/);
    expect(removeWorktree).toHaveBeenCalledTimes(1);
    expect(removeWorktree).toHaveBeenCalledWith(linked.path, false);
  });

  it("keeps the newest worktree list when an older read answers last", async () => {
    let stale: (list: Worktree[]) => void = () => {};
    vi.mocked(listWorktrees)
      .mockReset()
      .mockImplementationOnce(() => new Promise<Worktree[]>((resolve) => (stale = resolve)))
      .mockResolvedValue([main, linked]);
    const { rerender } = render(<Harness onOpen={vi.fn()} />);
    await waitFor(() => expect(listWorktrees).toHaveBeenCalledTimes(1));
    // A newer read, as a stage change makes one, while the first is out.
    rerender(<Harness onOpen={vi.fn()} token="later" />);
    const tree = within(await screen.findByRole("region", { name: "Running sessions" }));
    expect(await tree.findByText("fix-login")).toBeInTheDocument();

    stale([main]);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(tree.getByText("fix-login")).toBeInTheDocument();
  });

  it("deletes a kept branch from the repository's main checkout before git's list is read", async () => {
    // Listing fails, so the tree draws the checkouts from the repository
    // its sessions were found in.
    vi.mocked(listWorktrees).mockReset().mockRejectedValue("not now");
    vi.mocked(listSessions).mockResolvedValue([session("%3", `${linked.path}/src`, { command: "claude" })]);
    const repo = { main: "/work/roer", worktrees: ["/work/roer", linked.path] };
    vi.mocked(gitRepo).mockImplementation(async (cwd: string) =>
      cwd.startsWith(linked.path)
        ? { ...repo, root: linked.path }
        : cwd.startsWith("/work/roer")
          ? { ...repo, root: "/work/roer" }
          : null,
    );
    vi.mocked(uncommittedInWorktree).mockReset().mockResolvedValue([]);
    vi.mocked(confirmAction).mockReset().mockResolvedValue(true);
    vi.mocked(killSession).mockReset().mockResolvedValue(undefined);
    vi.mocked(removeWorktree)
      .mockReset()
      .mockResolvedValue({ kind: "removed", deletedBranch: null, unmergedBranch: "fix-login" });
    vi.mocked(deleteWorktreeBranch).mockReset().mockResolvedValue(undefined);
    render(<Harness onOpen={vi.fn()} />);

    const name = linked.path.split("/").pop();
    fireEvent.click(await screen.findByRole("button", { name: `Remove the worktree ${name}` }));
    await waitFor(() => expect(deleteWorktreeBranch).toHaveBeenCalledWith("/work/roer", "fix-login"));
  });

  it("folds idle worktrees behind one row, opens it on asking, and offers the cleanup", async () => {
    const idle = (branch: string, extra: Partial<Worktree> = {}): Worktree => ({ ...linked, path: `/work/wt/${branch}`, branch, ...extra });
    vi.mocked(listWorktrees).mockResolvedValue([main, linked, idle("old-a"), idle("old-b")]);
    vi.mocked(listSessions).mockResolvedValue([session("%3", linked.path, { command: "claude" })]);
    const openCleanup = vi.fn();
    render(<Harness onOpen={vi.fn()} openCleanup={openCleanup} />);

    const tree = within(await screen.findByRole("region", { name: "Running sessions" }));
    const toggle = await tree.findByRole("button", { name: /2 idle worktrees/ });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    // The busy worktree stays in sight; the idle ones are behind the row.
    expect(tree.getByText("fix-login")).toBeInTheDocument();
    expect(tree.queryByText("old-a")).not.toBeInTheDocument();

    fireEvent.click(toggle);
    expect(tree.getByText("old-a")).toBeInTheDocument();
    expect(localStorage.getItem("roer:open-idle-worktrees")).toContain("idle-p1");
    fireEvent.click(toggle);
    expect(tree.queryByText("old-a")).not.toBeInTheDocument();

    // A search finds them where they are, without the row.
    fireEvent.change(tree.getByRole("searchbox", { name: "Find a session" }), { target: { value: "old-b" } });
    expect(tree.getByText("old-b")).toBeInTheDocument();
    expect(tree.queryByRole("button", { name: /idle worktrees/ })).not.toBeInTheDocument();
    fireEvent.change(tree.getByRole("searchbox", { name: "Find a session" }), { target: { value: "" } });

    fireEvent.click(tree.getByRole("button", { name: "Clean up…" }));
    expect(openCleanup).toHaveBeenCalledWith("/work/roer");
  });

  it("removes for the cleanup without asking: sessions end, branches go when told", async () => {
    vi.mocked(listSessions).mockResolvedValue([session("%3", `${linked.path}/src`, { command: "claude" })]);
    vi.mocked(confirmAction).mockReset();
    vi.mocked(killSession).mockReset().mockResolvedValue(undefined);
    vi.mocked(removeWorktree).mockReset().mockResolvedValue({ kind: "removed", deletedBranch: null, unmergedBranch: "fix-login" });
    vi.mocked(forgetWorktree).mockReset().mockResolvedValue({ kind: "removed", deletedBranch: "gone", unmergedBranch: null });
    vi.mocked(deleteWorktreeBranch).mockReset().mockResolvedValue(undefined);
    const { result } = renderHook(() => useSessionBrowser({ token: "none", onOpen: vi.fn() }));
    await waitFor(() => expect(result.current.worktrees["/work/roer"]).toHaveLength(2));
    await waitFor(() => expect(result.current.sessionsIn(linked)).toBe(1));

    let kept: unknown;
    await act(async () => {
      kept = await result.current.removeForCleanup("/work/roer", linked, false);
    });
    expect(kept).toEqual({ deletedBranch: null, keptBranch: "fix-login" });
    expect(killSession).toHaveBeenCalledWith("%3");
    expect(removeWorktree).toHaveBeenCalledWith(linked.path, true);
    expect(deleteWorktreeBranch).not.toHaveBeenCalled();

    let dropped: unknown;
    await act(async () => {
      dropped = await result.current.removeForCleanup("/work/roer", linked, true);
    });
    expect(dropped).toEqual({ deletedBranch: "fix-login", keptBranch: null });
    expect(deleteWorktreeBranch).toHaveBeenCalledWith("/work/roer", "fix-login");

    const gone = { ...linked, path: "/work/wt/gone", branch: "gone", missing: true };
    await act(async () => {
      await result.current.removeForCleanup("/work/roer", gone, true);
    });
    expect(forgetWorktree).toHaveBeenCalledWith("/work/roer", gone.path);
    expect(confirmAction).not.toHaveBeenCalled();

    // A branch Roer did not make stays, even when told to delete branches: `develop`, say, checked out in it.
    vi.mocked(removeWorktree).mockResolvedValue({ kind: "removed", deletedBranch: null, unmergedBranch: null });
    vi.mocked(deleteWorktreeBranch).mockClear();
    const theirs = { ...linked, path: "/work/wt/develop", branch: "develop", base: null };
    let left: unknown;
    await act(async () => {
      left = await result.current.removeForCleanup("/work/roer", theirs, true);
    });
    expect(left).toEqual({ deletedBranch: null, keptBranch: null });
    expect(deleteWorktreeBranch).not.toHaveBeenCalled();
  });

  it("removes nothing when the first question is declined", async () => {
    vi.mocked(listSessions).mockResolvedValue([session("%3", `${linked.path}/src`, { command: "claude" })]);
    vi.mocked(confirmAction).mockReset().mockResolvedValue(false);
    vi.mocked(removeWorktree).mockReset();
    vi.mocked(killSession).mockReset();
    render(<Harness onOpen={vi.fn()} />);

    fireEvent.click(await screen.findByRole("button", { name: "Remove the worktree fix-login" }));
    await waitFor(() => expect(confirmAction).toHaveBeenCalled());
    expect(removeWorktree).not.toHaveBeenCalled();
    // Its agent is left running.
    expect(killSession).not.toHaveBeenCalled();
  });
});

function NewSessionHarness({ onOpen, activePane }: { onOpen: (request: OpenRequest) => void; activePane?: string }) {
  const browser = useSessionBrowser({ token: "none", onOpen, activePane });
  return (
    <>
      <span data-testid="place">{browser.newSessionPlace()}</span>
      <button type="button" onClick={() => browser.openNew()}>
        New session
      </button>
    </>
  );
}

describe("a plain New session", () => {
  const site = { id: "p2", name: "site", path: "/work/site" };

  beforeEach(() => {
    localStorage.removeItem("roer:last-new-session-project");
    vi.mocked(listSessions).mockReset().mockResolvedValue([]);
    vi.mocked(listPastSessions).mockReset().mockResolvedValue([]);
    vi.mocked(listClaudeSessions).mockReset().mockResolvedValue([]);
    vi.mocked(gitRepo).mockReset().mockResolvedValue(null);
    vi.mocked(gitChanges).mockReset().mockRejectedValue(new Error("not a repository"));
    vi.mocked(roerStatus).mockReset().mockResolvedValue({ bin: "roer", available: true, home: "/Users/test" });
    vi.mocked(listWorkspaces).mockReset().mockResolvedValue([{ id: "w1", name: "Roer", projects: ["p1", "p2"] }]);
    vi.mocked(listProjects).mockReset().mockResolvedValue([project, site]);
    vi.mocked(listWorktrees).mockReset().mockImplementation(async (cwd: string) => (cwd === "/work/site" ? [] : [main, linked]));
  });

  it("starts beside the session on the stage, never asking which Project", async () => {
    vi.mocked(listSessions).mockResolvedValue([session("%3", `${linked.path}/src`, { command: "claude" })]);
    const repo = { main: "/work/roer", worktrees: ["/work/roer", linked.path] };
    vi.mocked(gitRepo).mockImplementation(async (cwd: string) =>
      cwd.startsWith(linked.path)
        ? { ...repo, root: linked.path }
        : cwd.startsWith("/work/roer")
          ? { ...repo, root: "/work/roer" }
          : null,
    );
    const onOpen = vi.fn();
    render(<NewSessionHarness onOpen={onOpen} activePane="%3" />);

    await waitFor(() => expect(screen.getByTestId("place")).toHaveTextContent("roer · fix-login"));
    fireEvent.click(screen.getByRole("button", { name: "New session" }));
    expect(onOpen).toHaveBeenCalledWith(expect.objectContaining({ args: ["new"], cwd: linked.path }));
  });

  it("with nothing on the stage, starts in the Project started in last", async () => {
    localStorage.setItem("roer:last-new-session-project", "/work/site");
    const onOpen = vi.fn();
    render(<NewSessionHarness onOpen={onOpen} />);

    await waitFor(() => expect(screen.getByTestId("place")).toHaveTextContent("site"));
    fireEvent.click(screen.getByRole("button", { name: "New session" }));
    expect(onOpen).toHaveBeenCalledWith(expect.objectContaining({ cwd: "/work/site" }));
    localStorage.removeItem("roer:last-new-session-project");
  });
});

