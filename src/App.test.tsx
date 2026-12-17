import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { useCallback, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { App } from "./App";
import { defineExtension } from "./extensions/api";
import { useActivateTab, useScope, useSession, useSideColumn, useTabHotkey } from "./extensions/context";
import { createPortal } from "react-dom";
import { registry } from "./extensions/registry";
import { fileRead, filesSearch } from "./lib/files";
import {
  ackHandoff,
  claimHandoff,
  closePty,
  failHandoff,
  listClaudeSessions,
  listSessions,
  pendingHandoffs,
  spawnPty,
} from "./lib/pty";
import type { Handoff, PtyEvent } from "./lib/pty";
import { claudeSetupStatus } from "./lib/claudeSetup";
import { attachProject, listWorkspaces } from "./lib/workspaces";
import { createProject, listProjects } from "./lib/projects";
import { pickFolder } from "./lib/folderPicker";
import { reportPluginUiReceipt } from "./lib/pluginUi";
import { message } from "@tauri-apps/plugin-dialog";
import { announceStage, copyBrowserLink, openTabInBrowser, startBrowserServer, type StageAction } from "./lib/browserServer";
import { gitReposIn, gitRoot } from "./lib/git";
import { openUrl } from "./lib/github";
import { removeExtension, setExtensionEnabled } from "./extensions/loader";
import { confirmAction } from "./lib/confirm";

// Shared between the test body and the hoisted module mock below.
const mocks = vi.hoisted(() => ({
  // What a tab opened in a browser asks of the stage, as the app was handed it.
  stageAction: { current: undefined as undefined | ((action: import("./lib/browserServer").StageAction) => void) },
  handoffHandlers: [] as Array<(handoff: unknown) => void>,
  // The same, for what a worktree watch reports.
  changedHandlers: [] as Array<(changed: unknown) => void>,
  // The onEvent callback the component handed to spawnPty, so a test can
  // push PTY output through it.
  emit: { current: undefined as undefined | ((event: unknown) => void) },
  // The handler the web-links addon was given, for plain URLs in the output.
  webLinks: { current: undefined as undefined | ((event: MouseEvent, uri: string) => void) },
  // What Tauri's file drag-and-drop is reported to.
  fileDrag: { current: undefined as undefined | ((drag: unknown) => void) },
  // What the menu's "Agent Integrations…" is heard with.
  setupMenu: { current: undefined as undefined | (() => void) },
  // The last terminal made, so a test can see what it was told to look like.
  terminal: {
    current: undefined as undefined | { options: { theme?: { background?: string } }; focus: () => void },
  },
  // What the plugin-UI watcher delivers records to.
  pluginUi: { current: undefined as undefined | ((record: unknown) => void) },
  // The terminal's OSC handlers by number, so a test can play `roer` saying
  // which pane it attached.
  osc: new Map<number, (data: string) => boolean>(),
}));

vi.mock("./lib/pluginUi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./lib/pluginUi")>()),
  onPluginUi: vi.fn(async (handler: (record: unknown) => void) => {
    mocks.pluginUi.current = handler;
    return () => {};
  }),
  reportPluginUiReceipt: vi.fn(async () => undefined),
}));

// xterm.js measures real glyphs, which jsdom cannot do, so the terminal
// itself is stubbed; these tests cover the React shell around it.
vi.mock("@xterm/xterm", () => ({
  Terminal: class {
    cols = 80;
    rows = 24;
    options: { theme?: unknown };
    constructor(options: { theme?: unknown }) {
      this.options = { ...options };
      mocks.terminal.current = this as never;
    }
    loadAddon = vi.fn();
    paste = vi.fn();
    unicode = { activeVersion: "6" };
    open = vi.fn();
    focus = vi.fn();
    write = vi.fn();
    writeln = vi.fn();
    dispose = vi.fn();
    onData = vi.fn(() => ({ dispose: vi.fn() }));
    onKey = vi.fn(() => ({ dispose: vi.fn() }));
    onResize = vi.fn(() => ({ dispose: vi.fn() }));
    attachCustomWheelEventHandler = vi.fn();
    modes = { mouseTrackingMode: "none" };
    parser = {
      registerCsiHandler: vi.fn(() => ({ dispose: vi.fn() })),
      registerEscHandler: vi.fn(() => ({ dispose: vi.fn() })),
      registerOscHandler: vi.fn((ident: number, handler: (data: string) => boolean) => {
        mocks.osc.set(ident, handler);
        return { dispose: vi.fn() };
      }),
    };
  },
}));
vi.mock("./extensions/loader", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./extensions/loader")>()),
  setExtensionEnabled: vi.fn().mockResolvedValue(undefined),
  removeExtension: vi.fn().mockResolvedValue("Removed."),
}));
vi.mock("./lib/confirm", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./lib/confirm")>()),
  confirmAction: vi.fn(async (message: string) => window.confirm(message)),
}));
vi.mock("./lib/backend", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./lib/backend")>()),
  // As in Roer's own window, where a tab's menu offers a browser page.
  inDesktop: () => true,
  onFileDrag: vi.fn(async (handler: (drag: unknown) => void) => {
    mocks.fileDrag.current = handler;
    return () => undefined;
  }),
}));
vi.mock("@xterm/addon-web-links", () => ({
  WebLinksAddon: class {
    constructor(handler: (event: MouseEvent, uri: string) => void) {
      mocks.webLinks.current = handler;
    }
  },
}));
vi.mock("./lib/github", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./lib/github")>()),
  openUrl: vi.fn(async () => undefined),
}));
vi.mock("@xterm/addon-unicode11", () => ({
  Unicode11Addon: class {},
}));
vi.mock("@xterm/addon-fit", () => ({
  FitAddon: class {
    fit = vi.fn();
  },
}));

vi.mock("@tauri-apps/plugin-dialog", () => ({
  message: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("./lib/browserServer", async () => ({
  startBrowserServer: vi.fn().mockResolvedValue(undefined),
  copyBrowserLink: vi.fn().mockResolvedValue(undefined),
  onBrowserServerMenu: vi.fn().mockResolvedValue(() => undefined),
  openTabInBrowser: vi.fn().mockResolvedValue(undefined),
  announceStage: vi.fn().mockResolvedValue(undefined),
  stageActionDone: vi.fn().mockResolvedValue(undefined),
  tabPagePath: (await vi.importActual<typeof import("./lib/browserServer")>("./lib/browserServer")).tabPagePath,
  onStageAction: vi.fn(async (handler: (action: StageAction) => void) => {
    mocks.stageAction.current = handler;
    return () => undefined;
  }),
}));

vi.mock("./lib/pty", () => ({
  spawnPty: vi.fn(
    async (
      _args: readonly string[],
      _cwd: string | undefined,
      _size: unknown,
      onEvent: (event: unknown) => void,
    ) => {
      mocks.emit.current = onEvent;
      return "pty-1";
    },
  ),
  writePty: vi.fn(async () => undefined),
  resizePty: vi.fn(async () => undefined),
  closePty: vi.fn(async () => undefined),
  decodeOutput: vi.fn(() => new Uint8Array([0x68, 0x69])),
  listSessions: vi.fn(async () => []),
  // No key has answered a waiting session in these tests.
  keyedSince: vi.fn(() => false),
  listPastSessions: vi.fn(async () => []),
  listClaudeSessions: vi.fn(async () => []),
  searchClaudeSessions: vi.fn(async () => []),
  readClaudeTranscript: vi.fn(async () => ({ messages: [{ role: "user", text: "Look at the importer" }], earlier: 0, read: 1, unchanged: false })),
  roerStatus: vi.fn(async () => ({
    bin: "roer",
    available: true,
    home: "/Users/test",
  })),
  pendingHandoffs: vi.fn(async () => []),
  // The backend renames the record; the frontend only passes the new path on.
  claimHandoff: vi.fn(async (record: string) => `${record}.claimed`),
  ackHandoff: vi.fn(async () => undefined),
  failHandoff: vi.fn(async () => undefined),
  onHandoff: vi.fn(async (handler: (handoff: unknown) => void) => {
    mocks.handoffHandlers.push(handler);
    return () => undefined;
  }),
}));

// Nothing to ask about unless a test says so.
vi.mock("./lib/claudeSetup", () => ({
  claudeSetupStatus: vi.fn(async () => ({
    claudeCode: true,
    skills: false,
    sharedSkills: false,
    mcp: false,
    shouldPrompt: false,
  })),
  applyClaudeSetup: vi.fn(),
  dismissClaudeSetup: vi.fn(),
  onClaudeSetupMenu: vi.fn(async (handler: () => void) => {
    mocks.setupMenu.current = handler;
    return () => undefined;
  }),
}));

// No Workspaces unless a test gives some: with one, the sidebar selects it
// and filters every session list down to what it covers.
vi.mock("./lib/workspaces", () => ({
  listWorkspaces: vi.fn(async () => []),
  createWorkspace: vi.fn(),
  renameWorkspace: vi.fn(),
  deleteWorkspace: vi.fn(),
  attachProject: vi.fn(),
  detachProject: vi.fn(),
  workspaceAssignments: vi.fn(async () => ({})),
  assignSession: vi.fn(),
  unassignSession: vi.fn(),
}));

vi.mock("./lib/folderPicker", () => ({ pickFolder: vi.fn(async () => null) }));

// One Project, at home: with none, New session asks for a folder first,
// which only the tests of that want.
vi.mock("./lib/projects", () => ({
  listProjects: vi.fn(async () => [{ id: "home", name: "test", path: "/Users/test" }]),
  createProject: vi.fn(),
  renameProject: vi.fn(),
  deleteProject: vi.fn(),
}));

// Go to File has tests of its own; here it only has to answer.
vi.mock("./lib/files", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./lib/files")>()),
  filesSearch: vi.fn(async () => ({
    root: "/Users/test/project",
    generation: 1,
    indexing: false,
    total: 2,
    matched: 1,
    line: null,
    hits: [{ path: "src/App.tsx", nameAt: 4, score: 10, at: [4, 5, 6] }],
  })),
  fileRead: vi.fn(async () => ({
    text: "export function App() {\n  return null;\n}\n",
    lines: 3,
    truncated: false,
    binary: false,
    bytes: 41,
  })),
  onFilesChanged: vi.fn(async (handler: (changed: unknown) => void) => {
    mocks.changedHandlers.push(handler);
    return () => undefined;
  }),
}));

// The changes view has tests of its own; here it only has to mount without
// reaching for a backend.
vi.mock("./lib/git", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./lib/git")>()),
  gitChanges: vi.fn(async () => ({
    root: "/Users/test/project",
    branch: "main",
    files: [],
  })),
  gitDiff: vi.fn(async () => ""),
  gitRoot: vi.fn(async () => null),
  gitReposIn: vi.fn(async () => []),
}));

const handoff: Handoff = {
  args: ["attach", "%3"],
  cwd: "/Users/test/project",
  label: "roer",
  record: "/Users/test/.roer/handoffs/20260101T000000-1.json",
};

/** What the app holds after claiming a record: the renamed path. */
const claimed = (record: Handoff = handoff) => `${record.record}.claimed`;

/** Deliver a batch the way a worktree watch would. */
async function watchSaw(paths: string[], broad = false) {
  await waitFor(() => expect(mocks.changedHandlers.length).toBeGreaterThan(0));
  await act(async () => {
    for (const handler of mocks.changedHandlers)
      handler({ root: "/Users/test/project", paths, broad });
  });
}

/** Deliver a handoff the way the backend watcher would. */
async function teleport(record: Handoff = handoff) {
  await waitFor(() => expect(mocks.handoffHandlers.length).toBeGreaterThan(0));
  await act(async () => {
    for (const handler of mocks.handoffHandlers) handler(record);
  });
}

/** Push one PTY event to the mounted terminal. */
async function emit(event: PtyEvent) {
  await waitFor(() => expect(mocks.emit.current).toBeDefined());
  await act(async () => {
    mocks.emit.current?.(event);
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.handoffHandlers.length = 0;
  mocks.osc.clear();
  mocks.changedHandlers.length = 0;
  mocks.emit.current = undefined;
  mocks.setupMenu.current = undefined;
  mocks.terminal.current = undefined;
  delete document.documentElement.dataset.theme;
  // The sidebar's collapsed state persists here across renders on purpose;
  // it must not persist across tests too.
  localStorage.clear();
});

describe("App", () => {
  it("asks about agent integrations on a launch with nothing decided, and only then", async () => {
    vi.mocked(claudeSetupStatus).mockResolvedValueOnce({
      claudeCode: true,
      skills: false,
      sharedSkills: false,
      mcp: false,
      shouldPrompt: true,
    });
    const { unmount } = render(<App />);
    expect(await screen.findByRole("dialog", { name: /Agent Integrations/ })).toBeInTheDocument();
    unmount();

    render(<App />);
    await waitFor(() => expect(claudeSetupStatus).toHaveBeenCalledTimes(2));
    expect(screen.queryByRole("dialog", { name: /Agent Integrations/ })).not.toBeInTheDocument();
  });

  it("tells the Workspace tab with no project yet what one is, and adds one", async () => {
    vi.mocked(listProjects).mockResolvedValueOnce([]);
    vi.mocked(listWorkspaces).mockResolvedValue([{ id: "w1", name: "Default", projects: [] }]);
    vi.mocked(pickFolder).mockResolvedValueOnce("/Users/test/roer");
    vi.mocked(gitRoot).mockResolvedValueOnce("/Users/test/roer");
    const project = { id: "p1", name: "roer", path: "/Users/test/roer" };
    vi.mocked(createProject).mockResolvedValueOnce(project);
    vi.mocked(attachProject).mockResolvedValueOnce({ id: "w1", name: "Default", projects: ["p1"] });
    render(<App />);

    const first = await screen.findByRole("region", { name: "Add your first project" });
    // Once, though the empty stage behind the tab would say it too.
    expect(screen.getAllByRole("region", { name: "Add your first project" })).toHaveLength(1);
    // And the sidebar, where the sessions will be.
    expect(screen.getByRole("button", { name: "Add your first project" })).toBeInTheDocument();

    fireEvent.click(within(first).getByRole("button", { name: "Open a folder…" }));
    await waitFor(() => expect(attachProject).toHaveBeenCalledWith("w1", "p1"));
    expect(createProject).toHaveBeenCalledWith("roer", "/Users/test/roer");
    // Started in it, as the first thing anyone does with a project.
    await waitFor(() => expect(spawnPty).toHaveBeenCalled());
    await waitFor(() => expect(screen.queryByRole("region", { name: "Add your first project" })).not.toBeInTheDocument());
    expect(screen.queryByRole("button", { name: "Add your first project" })).not.toBeInTheDocument();
  });

  it("offers the next project under the sidebar's projects and atop the Workspace tab", async () => {
    vi.mocked(listProjects).mockResolvedValue([{ id: "p1", name: "roer", path: "/Users/test/roer" }]);
    vi.mocked(listWorkspaces).mockResolvedValue([{ id: "w1", name: "Default", projects: ["p1"] }]);
    render(<App />);

    // Not the first-project card: there is one.
    fireEvent.click(await screen.findByRole("button", { name: "Add project…" }));
    let dialog = await screen.findByRole("dialog", { name: "Add a project" });
    expect(within(dialog).getByRole("radio", { name: "Clone" })).toHaveAttribute("aria-checked", "true");
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());

    fireEvent.click(screen.getByRole("button", { name: "+ Add project" }));
    dialog = await screen.findByRole("dialog", { name: "Add a project" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("region", { name: "Add your first project" })).not.toBeInTheDocument();
    vi.mocked(listProjects).mockResolvedValue([{ id: "home", name: "test", path: "/Users/test" }]);
    vi.mocked(listWorkspaces).mockResolvedValue([]);
  });

  it("clones the first project from the card, through the dialog", async () => {
    vi.mocked(listProjects).mockResolvedValueOnce([]);
    vi.mocked(listWorkspaces).mockResolvedValue([{ id: "w1", name: "Default", projects: [] }]);
    render(<App />);

    const first = await screen.findByRole("region", { name: "Add your first project" });
    fireEvent.click(within(first).getByRole("button", { name: "Clone a repository…" }));

    const dialog = await screen.findByRole("dialog", { name: "Add a project" });
    expect(within(dialog).getByRole("radio", { name: "Clone" })).toHaveAttribute("aria-checked", "true");
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
  });

  describe("before there is any project", () => {
    beforeEach(() => {
      vi.mocked(listProjects).mockResolvedValue([]);
      vi.mocked(listWorkspaces).mockResolvedValue([{ id: "w1", name: "Default", projects: [] }]);
    });

    afterEach(() => {
      vi.mocked(listProjects).mockResolvedValue([{ id: "home", name: "test", path: "/Users/test" }]);
      vi.mocked(listWorkspaces).mockResolvedValue([]);
      vi.mocked(gitRoot).mockResolvedValue(null);
    });

    it("asks for a folder on New session rather than starting in home", async () => {
      render(<App />);
      fireEvent.click(await screen.findByRole("button", { name: "Open a folder…" }));
      await waitFor(() => expect(pickFolder).toHaveBeenCalled());

      fireEvent.keyDown(window, { key: "t", code: "KeyT", metaKey: true });
      await waitFor(() => expect(pickFolder).toHaveBeenCalledTimes(2));
      // Both dismissed: nothing started.
      expect(spawnPty).not.toHaveBeenCalled();
      expect(screen.getByTitle(/^New session in a folder you pick/)).toBeInTheDocument();
    });

    it("starts in the repository picked, as the first project", async () => {
      vi.mocked(pickFolder).mockResolvedValueOnce("/Users/test/roer");
      vi.mocked(gitRoot).mockImplementation(async (dir) => (dir.startsWith("/Users/test/roer") ? "/Users/test/roer" : null));
      vi.mocked(createProject).mockResolvedValueOnce({ id: "p1", name: "roer", path: "/Users/test/roer" });
      vi.mocked(attachProject).mockResolvedValueOnce({ id: "w1", name: "Default", projects: ["p1"] });
      render(<App />);

      fireEvent.click(await screen.findByRole("button", { name: "Open a folder…" }));

      await waitFor(() => expect(spawnPty).toHaveBeenCalled());
      expect(vi.mocked(spawnPty).mock.calls[0]?.[1]).toBe("/Users/test/roer");
      expect(attachProject).toHaveBeenCalledWith("w1", "p1");
    });

    it("offers a folder of repositories as a workspace of them", async () => {
      vi.mocked(pickFolder).mockResolvedValueOnce("/Users/test/work");
      vi.mocked(gitReposIn).mockResolvedValueOnce(["/Users/test/work/api", "/Users/test/work/web"]);
      render(<App />);

      fireEvent.click(await screen.findByRole("button", { name: "Open a folder…" }));

      const dialog = await screen.findByRole("dialog", { name: "work holds 2 git repositories" });
      expect(dialog).toHaveTextContent("api");
      expect(screen.getByRole("button", { name: "Add to Default" })).toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Select none" }));
      expect(screen.getByRole("button", { name: "Add to Default" })).toBeDisabled();
      fireEvent.click(screen.getByRole("button", { name: "Select all" }));
      expect(screen.getAllByRole("checkbox").every((box) => (box as HTMLInputElement).checked)).toBe(true);
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      expect(screen.queryByRole("dialog", { name: /git repositories/ })).not.toBeInTheDocument();
      expect(spawnPty).not.toHaveBeenCalled();
    });

    it("still opens a terminal, in the home folder and without an agent, for the one who asks", async () => {
      render(<App />);
      fireEvent.click(await screen.findByRole("button", { name: "open a terminal" }));
      await waitFor(() => expect(spawnPty).toHaveBeenCalled());
      expect(vi.mocked(spawnPty).mock.calls[0]?.[1]).toBe("/Users/test");
      expect(vi.mocked(spawnPty).mock.calls[0]?.[0]).toContain("--shell");
      expect(pickFolder).not.toHaveBeenCalled();
    });
  });

  it("says nothing about projects once there is one", async () => {
    vi.mocked(listProjects).mockResolvedValueOnce([{ id: "p1", name: "roer", path: "/Users/test/roer" }]);
    render(<App />);
    await waitFor(() => expect(listProjects).toHaveBeenCalled());
    await screen.findByText(/Pick a session/);
    expect(screen.queryByText(/until you add a project/)).not.toBeInTheDocument();
  });

  it("opens agent integrations from the menu, showing what is set up", async () => {
    render(<App />);
    await waitFor(() => expect(mocks.setupMenu.current).toBeDefined());
    vi.mocked(claudeSetupStatus).mockResolvedValueOnce({
      claudeCode: true,
      skills: true,
      sharedSkills: true,
      mcp: false,
      shouldPrompt: false,
    });

    act(() => mocks.setupMenu.current?.());

    expect(await screen.findByRole("checkbox", { name: /Claude Code skills/ })).toBeChecked();
    expect(screen.getByRole("checkbox", { name: /Roer authoring guidance for Codex/ })).toBeChecked();
    expect(screen.getByRole("checkbox", { name: /MCP server/ })).not.toBeChecked();
    expect(screen.getByRole("button", { name: "Cancel" })).toBeInTheDocument();
  });

  it("collapses and reopens the sidebar, remembering the choice", async () => {
    render(<App />);

    const toggle = screen.getByRole("button", { name: "Hide sidebar" });
    expect(screen.getByLabelText("Workspaces")).not.toHaveClass("collapsed");

    fireEvent.click(toggle);
    expect(screen.getByLabelText("Workspaces")).toHaveClass("collapsed");
    expect(localStorage.getItem("roer:sidebar-collapsed")).toBe("1");

    fireEvent.click(screen.getByRole("button", { name: "Show sidebar" }));
    expect(screen.getByLabelText("Workspaces")).not.toHaveClass("collapsed");
    expect(localStorage.getItem("roer:sidebar-collapsed")).toBe("0");
  });

  it("drags the sidebar's edge to resize it, within bounds, remembering the width", async () => {
    render(<App />);
    const sidebar = screen.getByLabelText("Workspaces");
    const handle = document.querySelector(".sidebar-resize-handle")!;
    expect(sidebar).toHaveStyle({ flexBasis: "240px" });

    fireEvent.pointerDown(handle, { button: 2, clientX: 240 });
    expect(sidebar).not.toHaveClass("resizing");

    fireEvent.pointerDown(handle, { button: 0, clientX: 240 });
    expect(sidebar).toHaveClass("resizing");
    fireEvent.pointerMove(window, { clientX: 300 });
    expect(sidebar).toHaveStyle({ flexBasis: "300px" });
    fireEvent.pointerMove(window, { clientX: 20 });
    expect(sidebar).toHaveStyle({ flexBasis: "180px" });
    fireEvent.pointerMove(window, { clientX: 340 });
    fireEvent.pointerUp(window);
    expect(sidebar).not.toHaveClass("resizing");
    expect(localStorage.getItem("roer:sidebar-width")).toBe("340");

    fireEvent.doubleClick(handle);
    expect(sidebar).toHaveStyle({ flexBasis: "240px" });

    fireEvent.click(screen.getByRole("button", { name: "Hide sidebar" }));
    expect(document.querySelector(".sidebar-resize-handle")).toBeNull();
  });

  it("steps the theme from the title bar, remembering it and repainting the terminal", async () => {
    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: /new session/i }));
    expect(mocks.terminal.current?.options.theme?.background).toBe("#1e1e1e");

    fireEvent.click(screen.getByRole("button", { name: "Theme: system" }));
    expect(document.documentElement.dataset.theme).toBe("light");
    expect(localStorage.getItem("roer:theme")).toBe("light");
    expect(mocks.terminal.current?.options.theme?.background).toBe("#ffffff");

    fireEvent.click(screen.getByRole("button", { name: "Theme: light" }));
    expect(document.documentElement.dataset.theme).toBe("dark");
    expect(mocks.terminal.current?.options.theme?.background).toBe("#1e1e1e");

    // Back to the system, which jsdom cannot ask, so dark.
    fireEvent.click(screen.getByRole("button", { name: "Theme: dark" }));
    expect(screen.getByRole("button", { name: "Theme: system" })).toBeInTheDocument();
    expect(localStorage.getItem("roer:theme")).toBe("system");
  });

  it("opens the keyboard shortcuts from the title bar's gear, and closes them again", async () => {
    render(<App />);
    const gear = await screen.findByRole("button", { name: "Settings" });
    fireEvent.click(gear);
    expect(screen.getByRole("dialog", { name: "Settings" })).toBeInTheDocument();
    expect(gear).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(gear);
    expect(screen.queryByRole("dialog", { name: "Settings" })).not.toBeInTheDocument();
  });

  it("turns notifications off and on from the title bar, remembering it", async () => {
    render(<App />);
    const toggle = await screen.findByRole("button", { name: "Notifications" });
    expect(toggle).toHaveAttribute("aria-pressed", "true");

    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-pressed", "false");
    expect(localStorage.getItem("roer:notifications")).toBe("off");

    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-pressed", "true");
    expect(localStorage.getItem("roer:notifications")).toBe("on");
  });

  it("opens the session in a browser from the title bar", async () => {
    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: "Open this session in a browser" }));
    expect(startBrowserServer).toHaveBeenCalled();
  });

  it("copies a browser link from the browser button's right-click menu", async () => {
    render(<App />);
    fireEvent.contextMenu(await screen.findByRole("button", { name: "Open this session in a browser" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Copy Browser Link" }));
    await waitFor(() =>
      expect(message).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ title: "Browser link copied" })),
    );
    expect(copyBrowserLink).toHaveBeenCalled();
    expect(startBrowserServer).not.toHaveBeenCalled();
  });

  it("opens on the launcher rather than a terminal", async () => {
    render(<App />);

    expect(screen.getByLabelText("Roer session")).toBeInTheDocument();
    expect(
      await screen.findByRole("button", { name: /new session/i }),
    ).toBeInTheDocument();
    expect(screen.queryByTestId("terminal")).not.toBeInTheDocument();
  });

  it("mode 1: starts a new session through the roer shim", async () => {
    render(<App />);

    fireEvent.click(
      await screen.findByRole("button", { name: /new session/i }),
    );

    expect(screen.getByTestId("terminal")).toBeInTheDocument();
    await waitFor(() => expect(spawnPty).toHaveBeenCalled());
    const [args, cwd] = vi.mocked(spawnPty).mock.calls[0] ?? [];
    // `new`, not `shell`: `shell` reuses the session for a directory, so the
    // launcher would hand back the session from the last click.
    expect(args).toEqual(["new"]);
    // The app's own working directory is an accident of how it was launched,
    // so a new session starts at home rather than there.
    expect(cwd).toBe("/Users/test");
  });

  it("opens a clicked link: a web page in the browser, a file in Roer", async () => {
    vi.mocked(gitRoot).mockImplementation(async (dir) => (dir.startsWith("/Users/test/project") ? "/Users/test/project" : null));
    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: /new session/i }));
    await waitFor(() => expect(mocks.terminal.current).toBeDefined());
    const osc8 = (mocks.terminal.current as unknown as { options: { linkHandler: { activate: (e: MouseEvent, uri: string) => void } } })
      .options.linkHandler;
    const box = screen.getByTestId("terminal");
    // The terminal has the keyboard, as it does while you work in it.
    const keys = document.createElement("textarea");
    box.append(keys);
    keys.focus();
    const at = (x: number, init: MouseEventInit = {}) => new MouseEvent("click", { clientX: x, clientY: 10, ...init });
    const press = (x = 10) => fireEvent.mouseDown(box, { clientX: x, clientY: 10 });
    const wait = () => act(() => new Promise((done) => setTimeout(done, 350)));

    // Cmd+click opens at once.
    press();
    osc8.activate(at(10, { metaKey: true }), "https://github.com/JetBrains/roer");
    expect(openUrl).toHaveBeenCalledWith("https://github.com/JetBrains/roer");

    // A plain click opens once it is plainly not half of a double-click.
    press();
    mocks.webLinks.current?.(at(11), "http://localhost:3000");
    expect(openUrl).not.toHaveBeenCalledWith("http://localhost:3000/");
    await wait();
    expect(openUrl).toHaveBeenCalledWith("http://localhost:3000/");
    vi.mocked(openUrl).mockClear();

    // Not a drag, a double-click, Shift+click, or a scheme that isn't a web page.
    press(10);
    mocks.webLinks.current?.(at(60), "https://example.com/dragged");
    press();
    mocks.webLinks.current?.(at(10), "https://example.com/double");
    press();
    press();
    osc8.activate(at(10, { shiftKey: true }), "https://example.com/shift");
    press();
    osc8.activate(at(10, { metaKey: true }), "javascript:alert(1)");
    await wait();
    expect(openUrl).not.toHaveBeenCalled();

    // Nor the click that only brings the terminal into focus.
    keys.blur();
    press();
    mocks.webLinks.current?.(at(10), "https://example.com/focus");
    await wait();
    expect(openUrl).not.toHaveBeenCalled();
    keys.focus();

    press();
    act(() => osc8.activate(at(10, { metaKey: true }), "file:///Users/test/project/src/main.ts#L7"));
    expect(await screen.findByTitle("src/main.ts")).toBeInTheDocument();

    // git names the repository by its resolved path, the link by another:
    // the file still opens, under its own folder.
    vi.mocked(gitRoot).mockResolvedValue("/private/Users/test/project");
    press();
    act(() => osc8.activate(at(10, { metaKey: true }), "file:///Users/test/project/README.md"));
    expect(await screen.findByTitle("README.md")).toBeInTheDocument();
    vi.mocked(gitRoot).mockReset();
    vi.mocked(gitRoot).mockResolvedValue(null);
  });

  it("types the paths of files dropped on the terminal, and shows where they will land", async () => {
    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: /new session/i }));
    await waitFor(() => expect(mocks.fileDrag.current).toBeDefined());
    const terminal = mocks.terminal.current as unknown as { paste: ReturnType<typeof vi.fn> };
    const box = screen.getByTestId("terminal");

    // jsdom lays nothing out, so the terminal's box is the point 0,0.
    act(() => mocks.fileDrag.current?.({ type: "over", x: 0, y: 0 }));
    expect(box).toHaveClass("terminal-drop-target");
    act(() => mocks.fileDrag.current?.({ type: "leave" }));
    expect(box).not.toHaveClass("terminal-drop-target");

    act(() => mocks.fileDrag.current?.({ type: "drop", x: 300, y: 300, paths: ["/elsewhere.png"] }));
    expect(terminal.paste).not.toHaveBeenCalled();
    act(() => mocks.fileDrag.current?.({ type: "drop", x: 0, y: 0, paths: ["/Users/test/My Shot.png"] }));
    expect(terminal.paste).toHaveBeenCalledWith("/Users/test/My\\ Shot.png ");
    expect(box).not.toHaveClass("terminal-drop-target");
  });

  it("puts the keyboard in a session as soon as it opens", async () => {
    render(<App />);

    fireEvent.click(await screen.findByRole("button", { name: /new session/i }));

    await waitFor(() => expect(mocks.terminal.current?.focus).toHaveBeenCalled());
  });

  it("gives each new session its own terminal", async () => {
    render(<App />);
    const button = await screen.findByRole("button", { name: /new session/i });

    fireEvent.click(button);
    await waitFor(() => expect(spawnPty).toHaveBeenCalledTimes(1));
    // Same args and same directory as the first click, so nothing but the
    // request's own identity can tell the stage that this is another session.
    fireEvent.click(button);
    await waitFor(() => expect(spawnPty).toHaveBeenCalledTimes(2));

    // The first terminal is gone rather than left running behind the second.
    expect(closePty).toHaveBeenCalledTimes(1);
    expect(screen.getAllByTestId("terminal")).toHaveLength(1);
  });

  it("mode 2: a teleported session runs the args the shim supplied", async () => {
    render(<App />);
    await teleport();

    expect(screen.getByTestId("terminal")).toBeInTheDocument();
    await waitFor(() => expect(spawnPty).toHaveBeenCalled());
    const [args, cwd] = vi.mocked(spawnPty).mock.calls[0] ?? [];
    expect(args).toEqual(["attach", "%3"]);
    expect(cwd).toBe("/Users/test/project");
  });

  it("opens a resume handoff without knowing what resume means", async () => {
    render(<App />);
    await teleport({
      args: ["resume", "3f389702-8e8a-4248-a30c-57552ff208a1"],
      cwd: "/Users/test/project",
      label: "resume 3f389702",
      record: "/Users/test/.roer/handoffs/20260101T000001-2.json",
    });

    await waitFor(() => expect(spawnPty).toHaveBeenCalled());
    expect(vi.mocked(spawnPty).mock.calls[0]?.[0]).toEqual([
      "resume",
      "3f389702-8e8a-4248-a30c-57552ff208a1",
    ]);
  });

  it("releases the waiting terminal only once the session renders", async () => {
    render(<App />);
    await teleport();

    // Nothing has been acked on spawn alone, so the terminal is still
    // holding the session.
    await waitFor(() => expect(spawnPty).toHaveBeenCalled());
    expect(ackHandoff).not.toHaveBeenCalled();

    await emit({ kind: "output", data: "aGk=" });
    await waitFor(() => expect(ackHandoff).toHaveBeenCalledWith(claimed()));
  });

  it("claims a handoff before attaching anything", async () => {
    render(<App />);
    await teleport();

    // The claim is what makes the two sides agree: the shim cancels by
    // renaming the same path, so attaching before claiming could evict a
    // terminal that had already been told nothing moved.
    await waitFor(() =>
      expect(claimHandoff).toHaveBeenCalledWith(handoff.record),
    );
    expect(vi.mocked(claimHandoff).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(spawnPty).mock.invocationCallOrder[0] ?? Infinity,
    );
  });

  it("ignores a handoff the waiting terminal has given up on", async () => {
    vi.mocked(claimHandoff).mockRejectedValueOnce(new Error("no such file"));
    render(<App />);
    await teleport();

    // The shim timed out and renamed the record away, so it still holds the
    // session. Attaching now would take a session off a terminal that has
    // been told it kept it.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(spawnPty).not.toHaveBeenCalled();
    expect(screen.queryByTestId("terminal")).not.toBeInTheDocument();
  });

  it("keeps the terminal holding the session when the attach dies on arrival", async () => {
    render(<App />);
    await teleport();

    // A failed attach prints its error and exits. Acking on that output would
    // detach the terminal from a session nothing is holding, and the ack
    // cannot be taken back — so the record goes back instead, which tells the
    // shim at once that nothing moved.
    await emit({ kind: "output", data: "aGk=" });
    await emit({ kind: "exit", code: 1 });

    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(ackHandoff).not.toHaveBeenCalled();
    expect(failHandoff).toHaveBeenCalledWith(claimed());
  });

  it("says why roer would not open a session, when it gives up before attaching", async () => {
    render(<App />);
    await teleport();

    // What it printed went with its terminal; the stage says it instead.
    await emit({ kind: "output", data: "aGk=" });
    await emit({ kind: "exit", code: 2 });

    expect(await screen.findByText("Could not open it: hi")).toBeInTheDocument();
  });

  it("picks up a handoff that arrived while it was starting", async () => {
    // The ordinary cold start: the shim writes the record, runs `open -a
    // Roer` and waits. Nothing was listening when the watcher saw it.
    vi.mocked(pendingHandoffs).mockResolvedValueOnce([handoff]);
    render(<App />);

    await waitFor(() => expect(spawnPty).toHaveBeenCalled());
    expect(vi.mocked(spawnPty).mock.calls[0]?.[0]).toEqual(["attach", "%3"]);
  });

  it("makes a second handoff wait until the first has been answered", async () => {
    render(<App />);
    await teleport();

    // Another terminal hands over while the first is still waiting to hear
    // that its session is on screen. Showing this one now would evict that
    // session and leave its terminal reporting that nothing moved.
    const second: Handoff = {
      args: ["attach", "%7"],
      cwd: "/Users/test/other",
      label: "other",
      record: "/Users/test/.roer/handoffs/20260101T000003-4.json",
    };
    await teleport(second);
    expect(vi.mocked(spawnPty).mock.calls).toHaveLength(1);

    // The first session proves itself, its terminal is released, and the
    // queued handoff takes the stage.
    await emit({ kind: "output", data: "aGk=" });
    await waitFor(() => expect(ackHandoff).toHaveBeenCalledWith(claimed()));
    await waitFor(() => expect(spawnPty).toHaveBeenCalledTimes(2));
    expect(vi.mocked(spawnPty).mock.calls[1]?.[0]).toEqual(["attach", "%7"]);
  });

  it("answers a handoff for the session already on the stage", async () => {
    render(<App />);
    await teleport();
    await emit({ kind: "output", data: "aGk=" });
    await waitFor(() => expect(ackHandoff).toHaveBeenCalledWith(claimed()));

    // `roer` in a terminal for the session Roer is already showing. The stage
    // does not change, so no terminal remounts and no output arrives — and
    // waiting for output that will never come leaves the terminal blocked
    // until it times out and reports that nothing moved.
    const again = {
      ...handoff,
      record: "/Users/test/.roer/handoffs/20260101T000002-3.json",
    };
    await teleport(again);

    await waitFor(() =>
      expect(ackHandoff).toHaveBeenCalledWith(claimed(again)),
    );
    // Acked without tearing down the session that was already running.
    expect(spawnPty).toHaveBeenCalledTimes(1);
    expect(closePty).not.toHaveBeenCalled();
  });

  it("acks a record once, however much output arrives", async () => {
    render(<App />);
    await teleport();
    await emit({ kind: "output", data: "aGk=" });
    await emit({ kind: "output", data: "aGk=" });

    await waitFor(() => expect(ackHandoff).toHaveBeenCalledTimes(1));
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(ackHandoff).toHaveBeenCalledTimes(1);
  });

  it("shows the session list over the terminal on its own tab", async () => {
    render(<App />);
    await teleport();

    // A session on the stage is what the list was opened to find, so
    // finding one puts the terminal in front of it, not beside it.
    expect(
      screen.queryByRole("navigation", { name: "Workspace" }),
    ).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("tab", { name: "Workspace" }));

    // Covers the terminal rather than replacing it: nothing about the PTY
    // changes just from looking at the list again.
    expect(
      await screen.findByRole("navigation", { name: "Workspace" }),
    ).toBeInTheDocument();
    expect(screen.getByTestId("terminal")).toBeInTheDocument();
    expect(closePty).not.toHaveBeenCalled();
  });

  it("marks the session on the stage instead of offering it again", async () => {
    vi.mocked(listSessions).mockResolvedValue([
      {
        id: "1",
        session: "roer",
        pane: "%3",
        attached: true,
        cwd: "/Users/test/project",
        command: "claude",
      },
      {
        id: "2",
        session: "other",
        pane: "%9",
        attached: false,
        cwd: "/Users/test/other",
        command: "zsh",
      },
    ]);
    render(<App />);
    await teleport();
    fireEvent.click(await screen.findByRole("tab", { name: "Workspace" }));

    const list = within(await screen.findByRole("navigation", { name: "Workspace" }));
    const rows = await list.findAllByRole("button", { current: false });
    expect(rows.some((row) => row.title.startsWith("other "))).toBe(true);
    const open = await list.findByRole("button", { current: true });
    expect(open).toHaveAttribute("title", expect.stringMatching(/^roer /));
    expect(open).toHaveTextContent("open here");
  });

  it("returns to the launcher when a terminal takes the session back", async () => {
    // The session is still there, now held by the terminal that took it.
    vi.mocked(listSessions).mockResolvedValue([
      {
        id: "1",
        session: "roer",
        pane: "%3",
        attached: true,
        cwd: "/Users/test/project",
        command: "claude",
      },
    ]);
    render(<App />);
    await teleport();
    await emit({ kind: "exit", code: 0 });

    expect(screen.queryByTestId("terminal")).not.toBeInTheDocument();
    expect(
      await screen.findByText(/still running with no client/i),
    ).toBeInTheDocument();
  });

  it("finds the pane tmux made for a session started here", async () => {
    // `roer new` names and creates the session itself, so there is nothing to
    // look it up by until it exists — and without its pane the app cannot say
    // which row is live, or which directory the session is in now.
    render(<App />);
    fireEvent.click(
      await screen.findByRole("button", { name: /new session/i }),
    );

    vi.mocked(listSessions).mockResolvedValue([
      {
        id: "1",
        session: "test-1a2b",
        pane: "%7",
        attached: true,
        cwd: "/Users/test",
        command: "zsh",
      },
    ]);
    await emit({ kind: "output", data: "aGk=" });

    fireEvent.click(screen.getByRole("tab", { name: "Workspace" }));
    const list = within(await screen.findByRole("navigation", { name: "Workspace" }));
    const open = await list.findByRole("button", { current: true });
    expect(open).toHaveAttribute("title", expect.stringContaining("test-1a2b"));
    expect(open).toHaveTextContent("open here");
  });

  it("leaves the pane unknown when two sessions appear at once", async () => {
    // The wrong pane is worse than none: every view keyed on it would be
    // about somebody else's session.
    render(<App />);
    fireEvent.click(
      await screen.findByRole("button", { name: /new session/i }),
    );

    vi.mocked(listSessions).mockResolvedValue([
      {
        id: "1",
        session: "test-1a2b",
        pane: "%7",
        attached: true,
        cwd: "/Users/test",
        command: "zsh",
      },
      {
        id: "2",
        session: "other",
        pane: "%8",
        attached: true,
        cwd: "/Users/test/other",
        command: "zsh",
      },
    ]);
    await emit({ kind: "output", data: "aGk=" });

    await waitFor(() => expect(listSessions).toHaveBeenCalled());
    expect(
      screen.queryByRole("button", { current: true }),
    ).not.toBeInTheDocument();
  });

  describe("answers for every plugin UI message, since a dropped one is silent on screen", () => {
    const record = (pane: string) => ({
      id: `r-${pane}`,
      pane,
      message: { version: "v1.0", deleteSurface: { surfaceId: "s" } },
    });
    const deliver = (pane: string) => act(() => mocks.pluginUi.current?.(record(pane)));
    // From nothing running, so the new session's pane is the one not seen before.
    beforeEach(() => vi.mocked(listSessions).mockResolvedValue([]));
    const newSessionAppears = async (
      sessions: Array<{ pane: string; session: string }>,
      // What roer says in the terminal before attaching, if anything.
      said?: string,
    ) => {
      fireEvent.click(await screen.findByRole("button", { name: /new session/i }));
      if (said) {
        await waitFor(() => expect(mocks.osc.get(7717)).toBeDefined());
        act(() => {
          mocks.osc.get(7717)?.(said);
        });
      }
      vi.mocked(listSessions).mockResolvedValue(
        sessions.map(({ pane, session }, n) => ({
          id: String(n),
          session,
          pane,
          attached: true,
          cwd: "/Users/test",
          command: "zsh",
        })),
      );
      await emit({ kind: "output", data: "aGk=" });
      await waitFor(() => expect(listSessions).toHaveBeenCalled());
    };

    it("with no session on screen", async () => {
      render(<App />);
      await waitFor(() => expect(mocks.pluginUi.current).toBeDefined());
      deliver("%7");
      expect(reportPluginUiReceipt).toHaveBeenCalledWith("r-%7", "nothing-on-screen", undefined);
    });

    it("for the session on screen, and for another one", async () => {
      render(<App />);
      await newSessionAppears([{ pane: "%7", session: "test-1a2b" }]);
      await waitFor(() => {
        deliver("%7");
        expect(reportPluginUiReceipt).toHaveBeenCalledWith("r-%7", "shown", "%7");
      });
      deliver("%9");
      expect(reportPluginUiReceipt).toHaveBeenCalledWith("r-%9", "other-pane", "%7");
    });

    it("for a session started here, by the pane its roer said it attached", async () => {
      // Two sessions appearing at once would leave the guess with nothing to
      // go on; what roer says in the terminal is not a guess.
      render(<App />);
      await newSessionAppears(
        [
          { pane: "%7", session: "test-1a2b" },
          { pane: "%8", session: "other" },
        ],
        "pane=%8",
      );
      deliver("%8");
      expect(reportPluginUiReceipt).toHaveBeenCalledWith("r-%8", "shown", "%8");
    });

    it("when the session on screen never learned its pane", async () => {
      render(<App />);
      await newSessionAppears([
        { pane: "%7", session: "test-1a2b" },
        { pane: "%8", session: "other" },
      ]);
      deliver("%7");
      expect(reportPluginUiReceipt).toHaveBeenCalledWith("r-%7", "pane-unknown", undefined);
    });
  });

  it("falls back to Terminal when a tab asks for one the strip doesn't have", async () => {
    function Asker() {
      const activate = useActivateTab();
      return (
        <button type="button" onClick={() => activate("ext:nowhere/main")}>
          Go nowhere
        </button>
      );
    }
    registry.load(
      "asker",
      defineExtension((roer) => void roer.stage.registerTab({ id: "main", title: "Asker", component: Asker, needsSession: false })),
    );
    try {
      render(<App />);
      fireEvent.click(await screen.findByRole("tab", { name: "Asker" }));
      fireEvent.click(await screen.findByRole("button", { name: "Go nowhere" }));
      // A typo in the id would otherwise leave nothing on the stage.
      await waitFor(() => expect(screen.getByRole("tab", { name: "Terminal" })).toHaveAttribute("aria-selected", "true"));
    } finally {
      registry.unload("asker");
    }
  });

  it("shows an extension's section on the Workspace tab, about the workspace selected", async () => {
    function Repos() {
      const scope = useScope();
      return <p>{scope?.projects.map((project) => project.path).join(", ")}</p>;
    }
    vi.mocked(listWorkspaces).mockResolvedValueOnce([{ id: "w1", name: "Default", projects: ["home"] }]);
    registry.load("repos", defineExtension((roer) => void roer.workspace.registerSection({ id: "list", title: "Folders", component: Repos })));
    try {
      render(<App />);
      const section = await screen.findByRole("region", { name: "Folders" });
      expect(section).toHaveTextContent("/Users/test");
      // The way to a section of one's own, from where they show.
      fireEvent.click(screen.getByRole("button", { name: "Add a section…" }));
      expect(await screen.findByRole("dialog", { name: "New section" })).toBeInTheDocument();
    } finally {
      registry.unload("repos");
    }
  });

  it("lends the left column to the tab on top, in place of the session tree", async () => {
    function Lister() {
      const column = useSideColumn("Files");
      return column ? createPortal(<p>listed in the column</p>, column) : <p>listed in the tab</p>;
    }
    registry.load("lister", defineExtension((roer) => void roer.stage.registerTab({ id: "main", title: "Lister", component: Lister, needsSession: false })));
    try {
      render(<App />);
      const sidebar = screen.getByLabelText("Workspaces");
      expect(within(sidebar).queryByRole("heading", { name: "Files" })).toBeNull();

      fireEvent.click(await screen.findByRole("tab", { name: "Lister" }));
      expect(await within(sidebar).findByText("listed in the column")).toBeInTheDocument();
      expect(within(sidebar).getByRole("heading", { name: "Files" })).toBeInTheDocument();
      expect(within(sidebar).getByRole("region", { name: "Running sessions", hidden: true })).not.toBeVisible();
      // The Workspace picker only picks what the tree shows, and the tree is gone.
      expect(within(sidebar).queryByRole("button", { name: "Switch Workspace or Project" })).toBeNull();

      // Another tab on top lets go; coming back lends it again.
      fireEvent.click(screen.getByRole("tab", { name: "Terminal" }));
      await waitFor(() => expect(within(sidebar).queryByRole("heading", { name: "Files" })).toBeNull());
      expect(within(sidebar).getByRole("region", { name: "Running sessions" })).toBeVisible();
      expect(within(sidebar).getByRole("button", { name: "Switch Workspace or Project" })).toBeVisible();
      fireEvent.click(screen.getByRole("tab", { name: "Lister" }));
      expect(await within(sidebar).findByText("listed in the column")).toBeInTheDocument();

      // A hidden sidebar lends nothing.
      fireEvent.click(screen.getByRole("button", { name: "Hide sidebar" }));
      expect(await screen.findByText("listed in the tab")).toBeInTheDocument();
    } finally {
      registry.unload("lister");
    }
  });

  it("tells a stage tab which workspace the sidebar has selected", async () => {
    function Scoped() {
      const scope = useScope();
      return <p data-testid="scoped">{scope ? `${scope.kind} ${scope.name}` : "none"}</p>;
    }
    vi.mocked(listWorkspaces).mockResolvedValueOnce([{ id: "w1", name: "Default", projects: ["home"] }]);
    registry.load("scoped", defineExtension((roer) => void roer.stage.registerTab({ id: "main", title: "Scoped", component: Scoped, needsSession: false })));
    try {
      render(<App />);
      fireEvent.click(await screen.findByRole("tab", { name: "Scoped" }));
      await waitFor(() => expect(screen.getByTestId("scoped")).toHaveTextContent("workspace Default"));
    } finally {
      registry.unload("scoped");
    }
  });

  describe("the strip's layout", () => {
    const Plain = () => <p>plain</p>;
    beforeEach(() => {
      for (const id of ["one", "two"])
        registry.load(id, defineExtension((roer) => void roer.stage.registerTab({ id: "main", title: id, component: Plain, needsSession: false })));
    });
    afterEach(() => ["one", "two"].forEach((id) => registry.unload(id)));
    const order = () =>
      screen.getAllByRole("tab").map((tab) => tab.textContent).filter((name) => name === "one" || name === "two");

    it("moves Terminal too, though it offers no hiding", async () => {
      render(<App />);
      fireEvent.contextMenu(await screen.findByRole("tab", { name: "Terminal" }));
      expect(screen.queryByRole("menuitem", { name: /Hide in this/ })).not.toBeInTheDocument();
      fireEvent.click(await screen.findByRole("menuitem", { name: "Move left" }));
      expect(screen.getAllByRole("tab").slice(0, 2).map((tab) => tab.textContent)).toEqual(["Terminal", "Workspace"]);
    });

    it("moves a tab right from its menu, and keeps the order", async () => {
      const { unmount } = render(<App />);
      fireEvent.contextMenu(await screen.findByRole("tab", { name: "one" }));
      fireEvent.click(await screen.findByRole("menuitem", { name: "Move right" }));
      expect(order()).toEqual(["two", "one"]);
      expect(
        (JSON.parse(localStorage.getItem("roer:tab-order") ?? "[]") as string[]).filter((id) => id.startsWith("ext:")),
      ).toEqual(["ext:two/main", "ext:one/main"]);
      unmount();
      render(<App />);
      await screen.findByRole("tab", { name: "one" });
      expect(order()).toEqual(["two", "one"]);
    });

    it("opens a tab that needs no session in a browser, and acts on what that page asks", async () => {
      render(<App />);
      fireEvent.contextMenu(await screen.findByRole("tab", { name: "one" }));
      fireEvent.click(await screen.findByRole("menuitem", { name: "Open in Browser" }));
      await waitFor(() => expect(openTabInBrowser).toHaveBeenCalledWith("/?tab=ext%3Aone%2Fmain"));

      await waitFor(() => expect(mocks.stageAction.current).toBeTypeOf("function"));
      act(() => mocks.stageAction.current?.({ kind: "activateTab", tabId: "ext:two/main" }));
      expect(screen.getByRole("tab", { name: "two" })).toHaveAttribute("aria-selected", "true");
    });

    it("opens a tab that needs a session in a browser only with one, pinned to it", async () => {
      render(<App />);
      fireEvent.contextMenu(await screen.findByRole("tab", { name: "Changes" }));
      expect(screen.queryByRole("menuitem", { name: "Open in Browser" })).not.toBeInTheDocument();
      fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });

      await teleport();
      await waitFor(() =>
        expect(announceStage).toHaveBeenLastCalledWith(expect.objectContaining({ pane: "%3", cwd: "/Users/test/project" })),
      );
      fireEvent.contextMenu(screen.getByRole("tab", { name: "Changes" }));
      fireEvent.click(await screen.findByRole("menuitem", { name: "Open in Browser" }));
      await waitFor(() => expect(openTabInBrowser).toHaveBeenCalled());
      const page = new URLSearchParams(String(vi.mocked(openTabInBrowser).mock.calls[0][0]).slice(1));
      expect([page.get("tab"), page.get("pane"), page.get("cwd")]).toEqual(["changes", "%3", "/Users/test/project"]);
    });

    it("switches an extension off, or removes it, from its tab", async () => {
      vi.mocked(confirmAction).mockResolvedValueOnce(true);
      render(<App />);
      fireEvent.contextMenu(await screen.findByRole("tab", { name: "one" }));
      fireEvent.click(await screen.findByRole("menuitem", { name: "Switch off everywhere" }));
      await waitFor(() => expect(setExtensionEnabled).toHaveBeenCalledWith("one", false));

      fireEvent.contextMenu(screen.getByRole("tab", { name: "two" }));
      fireEvent.click(await screen.findByRole("menuitem", { name: "Remove extension…" }));
      await waitFor(() => expect(removeExtension).toHaveBeenCalledWith("two"));
    });

    /** Opens Extensions, and the picker of where `title`'s tab is shown. */
    const pickPlaces = async (title: string) => {
      fireEvent.click(screen.getByRole("button", { name: "Extensions" }));
      // Settings, opened at its Extensions topic.
      const dialog = await screen.findByRole("region", { name: "Extensions" });
      const row = within(dialog).getByText(title, { selector: "strong" }).closest("li") as HTMLElement;
      return { dialog, row };
    };

    it("says nothing about a tab shown everywhere, and keeps one to the Workspaces checked", async () => {
      vi.mocked(listWorkspaces).mockResolvedValue([
        { id: "w1", name: "Default", projects: ["home"] },
        { id: "w2", name: "Other", projects: [] },
      ]);
      render(<App />);
      await waitFor(() => expect(screen.getByRole("tab", { name: "Changes" })).toBeInTheDocument());
      const { row } = await pickPlaces("Changes");
      expect(within(row).queryByText(/Shown only in/)).not.toBeInTheDocument();

      fireEvent.click(within(row).getByRole("button", { name: "Choose Workspaces…" }));
      fireEvent.click(await screen.findByRole("checkbox", { name: "Other" }));
      expect(JSON.parse(localStorage.getItem("roer:only-tabs") ?? "null")).toEqual({ changes: ["workspace:w2"] });
      expect(within(row).getByText("Shown only in Other")).toBeInTheDocument();
      // Not shown in Default, the Workspace on screen.
      expect(screen.queryByRole("tab", { name: "Changes" })).not.toBeInTheDocument();

      fireEvent.click(screen.getByRole("checkbox", { name: "Default" }));
      expect(await screen.findByRole("tab", { name: "Changes" })).toBeInTheDocument();
      expect(within(row).getByText("Shown only in Default, Other")).toBeInTheDocument();

      fireEvent.click(screen.getByRole("button", { name: "Show everywhere" }));
      expect(localStorage.getItem("roer:only-tabs")).toBe("{}");
    });

    it("keeps a tab to this Workspace from its menu, and back to every one", async () => {
      vi.mocked(listWorkspaces).mockResolvedValue([{ id: "w1", name: "Default", projects: ["home"] }]);
      render(<App />);
      await waitFor(() => expect(screen.getByRole("tab", { name: "one" })).toBeInTheDocument());
      fireEvent.contextMenu(screen.getByRole("tab", { name: "one" }));
      fireEvent.click(await screen.findByRole("menuitem", { name: "Show only in this Workspace" }));
      expect(JSON.parse(localStorage.getItem("roer:only-tabs") ?? "null")).toEqual({ "ext:one/main": ["workspace:w1"] });

      fireEvent.contextMenu(screen.getByRole("tab", { name: "one" }));
      fireEvent.click(await screen.findByRole("menuitem", { name: "Show in every Workspace" }));
      expect(localStorage.getItem("roer:only-tabs")).toBe("{}");
    });

    it("hides a tab here by keeping it to every other Workspace", async () => {
      vi.mocked(listWorkspaces).mockResolvedValue([
        { id: "w1", name: "Default", projects: ["home"] },
        { id: "w2", name: "Other", projects: [] },
      ]);
      render(<App />);
      fireEvent.contextMenu(await screen.findByRole("tab", { name: "one" }));
      fireEvent.click(await screen.findByRole("menuitem", { name: "Hide in this Workspace" }));
      expect(screen.queryByRole("tab", { name: "one" })).not.toBeInTheDocument();
      const kept = JSON.parse(localStorage.getItem("roer:only-tabs") ?? "null")["ext:one/main"] as string[];
      expect(kept).toContain("workspace:w2");
      expect(kept).not.toContain("workspace:w1");
    });
  });

  describe("a tab that needs a session", () => {
    function Who() {
      return <p data-testid="who">about {useSession()?.pane ?? "nobody"}</p>;
    }

    beforeEach(() => {
      vi.mocked(listSessions).mockResolvedValue([
        { id: "1", session: "roer", pane: "%3", attached: true, cwd: "/Users/test/project", command: "claude" },
        { id: "2", session: "other", pane: "%9", attached: false, cwd: "/Users/test/other", command: "zsh" },
      ]);
      registry.load(
        "who",
        defineExtension((roer) => void roer.stage.registerTab({ id: "main", title: "Who", component: Who, needsSession: true })),
      );
    });
    afterEach(() => {
      registry.unload("who");
      vi.mocked(listSessions).mockResolvedValue([]);
    });

    const openMenu = async (name: RegExp) => {
      const chip = await screen.findByRole("button", { name });
      fireEvent.keyDown(chip, { key: "Enter" });
      return chip;
    };

    /** The other session, opened beside the stage from its row in the sidebar. */
    const openOtherBeside = async () => {
      const row = (await screen.findAllByRole("button")).find((one) => one.title.startsWith("other "));
      fireEvent.contextMenu(row!);
      fireEvent.keyDown(await screen.findByRole("menuitem", { name: "Open beside" }), { key: "ArrowRight" });
      fireEvent.click(await screen.findByRole("menuitem", { name: "To the right" }));
      await waitFor(() => expect(screen.getAllByTestId("terminal")).toHaveLength(2));
    };

    it("offers only the sessions open in the window", async () => {
      render(<App />);
      await teleport();
      await emit({ kind: "output", data: "aGk=" });
      fireEvent.click(await screen.findByRole("tab", { name: "Who" }));
      await openMenu(/^Following roer$/);
      expect(await screen.findByRole("menuitem", { name: /Pin to roer/ })).toBeInTheDocument();
      expect(screen.queryByRole("menuitem", { name: /other/ })).not.toBeInTheDocument();
    });

    it("says whose it is, and stays on a session it is pinned to", async () => {
      render(<App />);
      await teleport();
      await emit({ kind: "output", data: "aGk=" });
      await openOtherBeside();
      fireEvent.pointerDown(screen.getAllByTestId("terminal")[0]);
      fireEvent.click(await screen.findByRole("tab", { name: "Who" }));
      expect(await screen.findByTestId("who")).toHaveTextContent("about %3");

      await openMenu(/^Following roer$/);
      fireEvent.click(await screen.findByRole("menuitem", { name: /Pin to other/ }));

      expect(await screen.findByTestId("who")).toHaveTextContent("about %9");
      expect(screen.getByRole("button", { name: "Pinned to other" })).toBeInTheDocument();
      expect(screen.getByRole("tab", { name: /Who/ })).toHaveTextContent("other");
      expect(JSON.parse(localStorage.getItem("roer:tab-pins") ?? "{}")).toEqual({ "ext:who/main": "2" });

      await openMenu(/^Pinned to other$/);
      fireEvent.click(await screen.findByRole("menuitem", { name: /Follow the session you work in/ }));
      expect(await screen.findByTestId("who")).toHaveTextContent("about %3");
      expect(localStorage.getItem("roer:tab-pins")).toBeNull();
    });

    it("opens another copy about another session, beside the first", async () => {
      render(<App />);
      await teleport();
      await emit({ kind: "output", data: "aGk=" });
      await openOtherBeside();
      fireEvent.pointerDown(screen.getAllByTestId("terminal")[0]);
      fireEvent.click(await screen.findByRole("tab", { name: "Who" }));
      await openMenu(/^Following roer$/);
      fireEvent.click(await screen.findByRole("menuitem", { name: "other" }));

      await waitFor(() => expect(screen.getAllByTestId("who")).toHaveLength(2));
      expect(screen.getAllByTestId("who").map((one) => one.textContent)).toEqual(
        expect.arrayContaining(["about %3", "about %9"]),
      );
      expect(screen.getAllByRole("separator").length).toBeGreaterThan(0);
    });

    it("follows the session whose terminal was clicked last", async () => {
      render(<App />);
      await teleport();
      await emit({ kind: "output", data: "aGk=" });
      await openOtherBeside();
      // The tab beside both terminals, so clicking them does not cover it.
      fireEvent.contextMenu(await screen.findByRole("tab", { name: "Who" }));
      fireEvent.click(await screen.findByRole("menuitem", { name: /^Open below/ }));
      expect(await screen.findByTestId("who")).toHaveTextContent("about %9");

      fireEvent.pointerDown(screen.getAllByTestId("terminal")[0]);
      await waitFor(() => expect(screen.getByTestId("who")).toHaveTextContent("about %3"));
      fireEvent.pointerDown(screen.getAllByTestId("terminal")[1]);
      await waitFor(() => expect(screen.getByTestId("who")).toHaveTextContent("about %9"));
    });
  });

  describe("a tab beside the terminal", () => {
    function Pager() {
      const [pressed, setPressed] = useState(0);
      useTabHotkey(
        useCallback((event: KeyboardEvent) => event.key === "ArrowRight", []),
        useCallback(() => setPressed((n) => n + 1), []),
      );
      return <p data-testid="pager">pressed {pressed}</p>;
    }

    beforeEach(() =>
      registry.load(
        "pager",
        defineExtension((roer) => void roer.stage.registerTab({ id: "main", title: "Pager", component: Pager, needsSession: false })),
      ),
    );
    afterEach(() => registry.unload("pager"));

    const openBeside = async () => {
      fireEvent.contextMenu(await screen.findByRole("tab", { name: "Pager" }));
      fireEvent.click(await screen.findByRole("menuitem", { name: "Open right of the terminal" }));
    };

    it("shows the tab and the terminal together, without closing the terminal", async () => {
      render(<App />);
      await teleport();
      await emit({ kind: "output", data: "aGk=" });
      await openBeside();

      expect(await screen.findByTestId("pager")).toBeVisible();
      expect(screen.getByTestId("terminal")).toBeVisible();
      expect(screen.getByRole("tab", { name: "Terminal" })).toHaveAttribute("aria-selected", "true");
      expect(screen.getByRole("separator")).toHaveAttribute("aria-orientation", "vertical");
      expect(closePty).not.toHaveBeenCalled();
      expect(JSON.parse(localStorage.getItem("roer:split") ?? "null")).toMatchObject({
        root: { axis: "row", first: { leaf: "stage" }, second: { leaf: "ext:pager/main" } },
      });
    });

    it("keeps the tab beside the terminal when its strip button is clicked, and lights its pane up", async () => {
      render(<App />);
      await openBeside();
      fireEvent.click(screen.getByRole("tab", { name: "Terminal" }));
      fireEvent.click(screen.getByRole("tab", { name: "Pager" }));

      expect(screen.getAllByTestId("pager")).toHaveLength(1);
      expect(screen.getByRole("tab", { name: "Terminal" })).toHaveAttribute("aria-selected", "true");
      await waitFor(() => expect(screen.getByTestId("pager").closest(".stage-pane")).toHaveClass("flash"));
    });

    it("gives the tab its keys only while its pane has the keyboard", async () => {
      render(<App />);
      await teleport();
      await emit({ kind: "output", data: "aGk=" });
      await openBeside();
      const pager = await screen.findByTestId("pager");

      fireEvent.keyDown(window, { key: "ArrowRight" });
      expect(pager).toHaveTextContent("pressed 1");

      // Clicking the terminal's pane hands it the keys: its arrows are its own.
      fireEvent.pointerDown(screen.getByTestId("terminal"));
      fireEvent.keyDown(window, { key: "ArrowRight" });
      expect(pager).toHaveTextContent("pressed 1");

      fireEvent.pointerDown(pager);
      fireEvent.keyDown(window, { key: "ArrowRight" });
      expect(pager).toHaveTextContent("pressed 2");
    });

    it("types files dropped on the terminal while the tab beside it has the keyboard", async () => {
      render(<App />);
      await teleport();
      await emit({ kind: "output", data: "aGk=" });
      await openBeside();
      fireEvent.pointerDown(await screen.findByTestId("pager"));
      const terminal = mocks.terminal.current as unknown as { paste: ReturnType<typeof vi.fn> };

      act(() => mocks.fileDrag.current?.({ type: "over", x: 0, y: 0 }));
      expect(screen.getByTestId("terminal")).toHaveClass("terminal-drop-target");
      act(() => mocks.fileDrag.current?.({ type: "drop", x: 0, y: 0, paths: ["/shot.png"] }));
      expect(terminal.paste).toHaveBeenCalledWith("/shot.png ");
    });

    it("scrolls the tab strip sideways with a mouse's wheel", async () => {
      render(<App />);
      await teleport();
      const strip = screen.getByRole("tablist", { name: "Stage" });
      fireEvent.wheel(strip, { deltaY: 40 });
      expect(strip.scrollLeft).toBe(40);
      fireEvent.wheel(strip, { deltaX: 30, deltaY: 5 });
      expect(strip.scrollLeft).toBe(40);
    });

    it("gives the keys back to the stage when a stage tab is asked for, and marks one tab selected", async () => {
      render(<App />);
      await teleport();
      await emit({ kind: "output", data: "aGk=" });
      await openBeside();
      const pager = await screen.findByTestId("pager");
      fireEvent.pointerDown(pager);
      fireEvent.keyDown(window, { key: "ArrowRight" });
      expect(pager).toHaveTextContent("pressed 1");
      expect(screen.getByRole("tab", { name: "Pager" })).toHaveAttribute("aria-selected", "false");

      // The Terminal tab, asked for while the side pane has the keys.
      fireEvent.click(screen.getByRole("tab", { name: "Terminal" }));
      fireEvent.keyDown(window, { key: "ArrowRight" });
      expect(pager).toHaveTextContent("pressed 1");

      fireEvent.pointerDown(pager);
      fireEvent.keyDown(window, { key: "1", code: "Digit1", metaKey: true });
      fireEvent.keyDown(window, { key: "ArrowRight" });
      expect(pager).toHaveTextContent("pressed 1");
    });

    it("drags the divider with the primary button only, and ends a drag the system cancels", async () => {
      render(<App />);
      await openBeside();
      const divider = screen.getByRole("separator");
      const stage = divider.parentElement!;

      fireEvent.pointerDown(divider, { button: 2 });
      expect(stage).not.toHaveClass("resizing");
      fireEvent.pointerDown(divider, { button: 0 });
      expect(stage).toHaveClass("resizing");
      fireEvent.pointerCancel(window);
      expect(stage).not.toHaveClass("resizing");
    });

    it("moves the tab around the terminal, and puts it back on the stage", async () => {
      render(<App />);
      await openBeside();
      fireEvent.click(screen.getByRole("button", { name: "Above the terminal" }));
      expect(screen.getByRole("separator")).toHaveAttribute("aria-orientation", "horizontal");
      expect(screen.getByRole("button", { name: "Above the terminal" })).toHaveAttribute("aria-pressed", "true");
      expect(JSON.parse(localStorage.getItem("roer:split") ?? "null")).toMatchObject({
        root: { axis: "column", first: { leaf: "ext:pager/main" }, second: { leaf: "stage" } },
      });

      fireEvent.contextMenu(screen.getByRole("tab", { name: "Pager" }));
      expect(screen.queryByRole("menuitem", { name: "Move above the terminal" })).not.toBeInTheDocument();
      fireEvent.click(await screen.findByRole("menuitem", { name: "Move left of the terminal" }));
      expect(screen.getByRole("separator")).toHaveAttribute("aria-orientation", "vertical");

      fireEvent.click(screen.getByRole("button", { name: "Back to the stage" }));
      expect(screen.queryByRole("separator")).not.toBeInTheDocument();
      expect(screen.getByRole("tab", { name: "Pager" })).toHaveAttribute("aria-selected", "true");
      expect(localStorage.getItem("roer:split")).toBeNull();
    });

    it("splits the pane with the keyboard again, for three panes on the stage", async () => {
      registry.load(
        "notes",
        defineExtension((roer) => void roer.stage.registerTab({ id: "main", title: "Notes", component: () => <p data-testid="notes">notes</p>, needsSession: false })),
      );
      try {
        render(<App />);
        await teleport();
        await emit({ kind: "output", data: "aGk=" });
        await openBeside();
        // The Pager's pane has the keyboard, so Notes goes below it.
        fireEvent.contextMenu(await screen.findByRole("tab", { name: "Notes" }));
        fireEvent.click(await screen.findByRole("menuitem", { name: "Open below Pager" }));

        expect(await screen.findByTestId("notes")).toBeVisible();
        expect(screen.getByTestId("pager")).toBeVisible();
        expect(screen.getByTestId("terminal")).toBeVisible();
        expect(screen.getAllByRole("separator").map((one) => one.getAttribute("aria-orientation"))).toEqual([
          "vertical",
          "horizontal",
        ]);
        expect(closePty).not.toHaveBeenCalled();

        // Closing one gives its room back; the other stays beside the terminal.
        fireEvent.click(within(screen.getByTestId("pager").closest(".stage-pane")! as HTMLElement).getByRole("button", { name: "Back to the stage" }));
        expect(screen.getAllByRole("separator")).toHaveLength(1);
        expect(screen.getByTestId("notes")).toBeVisible();
      } finally {
        registry.unload("notes");
      }
    });

    it("comes back as it was left, and goes back to the stage from there", async () => {
      localStorage.setItem("roer:split", JSON.stringify({ side: "ext:pager/main", place: "below", ratio: 0.7 }));
      render(<App />);

      expect(await screen.findByTestId("pager")).toBeVisible();
      expect(screen.getByRole("separator")).toHaveAttribute("aria-orientation", "horizontal");

      fireEvent.click(screen.getByRole("button", { name: "Back to the stage" }));
      expect(await screen.findByTestId("pager")).toBeVisible();
    });
  });

  it("has no changes to show until a session is staged", async () => {
    render(<App />);

    // Whose changes? The repository comes from the session's own directory.
    expect(await screen.findByRole("tab", { name: "Changes" })).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(screen.getByRole("tab", { name: "Changes" }));
    expect(screen.getByRole("tab", { name: "Changes" })).toHaveAttribute("aria-selected", "false");
  });

  it("puts the changes view over the terminal without closing it", async () => {
    render(<App />);
    await teleport();
    await emit({ kind: "output", data: "aGk=" });

    fireEvent.click(screen.getByRole("tab", { name: "Changes" }));

    expect(await screen.findByTestId("changes")).toBeInTheDocument();
    // Unmounting the terminal would end Roer's tmux client, which hands the
    // session to whoever asks for it next.
    expect(screen.getByTestId("terminal")).toBeInTheDocument();
    expect(closePty).not.toHaveBeenCalled();
  });

  it("says what waits on you above a tab's part of the left column, and opens it in its terminal", async () => {
    function Lister() {
      const column = useSideColumn("Files");
      return column ? createPortal(<p>listed in the column</p>, column) : <p>listed in the tab</p>;
    }
    vi.mocked(listSessions).mockResolvedValue([
      { id: "9", session: "ask-9", pane: "%9", attached: false, cwd: "/Users/test", command: "claude", agent: "claude", title: "Asking one", state: "waiting", since: Date.now(), activity: 0 },
    ]);
    registry.load("lister", defineExtension((roer) => void roer.stage.registerTab({ id: "main", title: "Lister", component: Lister, needsSession: false })));
    try {
      render(<App />);
      fireEvent.click(await screen.findByRole("tab", { name: "Lister" }));
      const sidebar = within(screen.getByLabelText("Workspaces"));
      fireEvent.click(await sidebar.findByRole("button", { name: /1 (waiting|needs you)/ }));
      await waitFor(() => expect(screen.getByRole("tab", { name: "Terminal" })).toHaveAttribute("aria-selected", "true"));
      expect(sidebar.queryByRole("heading", { name: "Files" })).toBeNull();
    } finally {
      registry.unload("lister");
    }
  });

  it("leaves the stage alone when a Workspace is picked, its sessions being in the sidebar", async () => {
    vi.mocked(listWorkspaces).mockResolvedValueOnce([
      { id: "w1", name: "Default", projects: [] },
    ]);
    render(<App />);
    await teleport();
    await emit({ kind: "output", data: "aGk=" });

    // While Changes has the left column there is no tree to pick for, and so no picker.
    fireEvent.click(screen.getByRole("tab", { name: "Changes" }));
    await screen.findByTestId("changes");
    expect(screen.queryByRole("button", { name: "Switch Workspace or Project" })).toBeNull();

    fireEvent.click(screen.getByRole("tab", { name: "Terminal" }));
    fireEvent.click(await screen.findByRole("button", { name: "Switch Workspace or Project" }));
    fireEvent.click(await screen.findByRole("button", { name: /Default/ }));

    expect(screen.getByRole("tab", { name: "Terminal" })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByRole("region", { name: "Running sessions" })).toBeVisible();
  });

  it("keeps the changes view around behind the terminal", async () => {
    render(<App />);
    await teleport();
    await emit({ kind: "output", data: "aGk=" });

    fireEvent.click(screen.getByRole("tab", { name: "Changes" }));
    await screen.findByTestId("changes");
    fireEvent.click(screen.getByRole("tab", { name: "Terminal" }));

    // Still mounted, so the file it was showing is still selected when it
    // comes back — just hidden.
    expect(screen.getByTestId("changes")).not.toBeVisible();
  });

  /** `Cmd+Shift+O`, dispatched at `where` the way macOS delivers it. */
  const goToFile = (where: Element | Window) =>
    fireEvent.keyDown(where, {
      key: "O",
      code: "KeyO",
      metaKey: true,
      shiftKey: true,
    });

  it("opens Go to File on Cmd+Shift+O while the terminal has the keyboard", async () => {
    render(<App />);
    await teleport();

    // Dispatched at the terminal, which is where the keyboard really is: the
    // listener is in the capture phase precisely so it runs before xterm's.
    goToFile(screen.getByTestId("terminal"));

    expect(await screen.findByTestId("go-to-file")).toBeInTheDocument();
    await waitFor(() => expect(filesSearch).toHaveBeenCalled());
    // The popup is an overlay, so the terminal is still mounted behind it and
    // its PTY was never closed.
    expect(screen.getByTestId("terminal")).toBeInTheDocument();
    expect(spawnPty).toHaveBeenCalledTimes(1);
    expect(closePty).not.toHaveBeenCalled();
  });

  describe("a past conversation found in search", () => {
    const past = { id: "c1", cwd: "/Users/test", title: "Importer drops rows", updatedAt: 1_700_000_000 };
    const find = async () => {
      vi.mocked(listClaudeSessions).mockResolvedValue([past]);
      render(<App />);
      await teleport();
      vi.mocked(spawnPty).mockClear();
      goToFile(window);
      fireEvent.change(await screen.findByRole("combobox", { name: "Search" }), { target: { value: "importer" } });
      await screen.findByRole("option", { name: /Importer drops rows/ });
    };
    afterEach(() => vi.mocked(listClaudeSessions).mockResolvedValue([]));

    it("is resumed from the preview's Resume", async () => {
      await find();
      fireEvent.click(await screen.findByRole("button", { name: "Resume" }));
      await waitFor(() => expect(spawnPty).toHaveBeenCalled());
      expect(vi.mocked(spawnPty).mock.calls[0]?.[0]).toEqual(["resume", "c1"]);
      expect(screen.queryByTestId("go-to-file")).not.toBeInTheDocument();
    });

    it("is resumed on Enter", async () => {
      await find();
      fireEvent.keyDown(screen.getByRole("combobox", { name: "Search" }), { key: "Enter" });
      await waitFor(() => expect(spawnPty).toHaveBeenCalled());
      expect(vi.mocked(spawnPty).mock.calls[0]?.[0]).toEqual(["resume", "c1"]);
    });
  });

  it("closes Go to File on Escape", async () => {
    render(<App />);
    await teleport();
    goToFile(window);
    await screen.findByTestId("go-to-file");

    fireEvent.keyDown(screen.getByRole("combobox", { name: "Search" }), { key: "Escape" });
    expect(screen.queryByTestId("go-to-file")).not.toBeInTheDocument();
  });

  it("searches only sessions without one on the stage", async () => {
    render(<App />);
    await screen.findByRole("button", { name: /new session/i });

    goToFile(window);

    expect(await screen.findByTestId("go-to-file")).toBeInTheDocument();
    expect(screen.getByRole("combobox", { name: "Search" })).toHaveAttribute("placeholder", "Search sessions");
    expect(filesSearch).not.toHaveBeenCalled();
  });

  it("closes Go to File when the session ends under it", async () => {
    vi.mocked(listSessions).mockResolvedValue([]);
    render(<App />);
    await teleport();
    goToFile(window);
    await screen.findByTestId("go-to-file");

    await emit({ kind: "exit", code: 0 });

    expect(screen.queryByTestId("go-to-file")).not.toBeInTheDocument();
  });

  it("starts a new session on Cmd+T while the terminal has the keyboard", async () => {
    render(<App />);
    await teleport();
    vi.mocked(spawnPty).mockClear();

    // Dispatched at the terminal, same reasoning as Go to File: the listener
    // runs in the capture phase precisely so xterm never sees the T.
    fireEvent.keyDown(screen.getByTestId("terminal"), {
      key: "t",
      code: "KeyT",
      metaKey: true,
    });

    await waitFor(() => expect(spawnPty).toHaveBeenCalled());
    expect(vi.mocked(spawnPty).mock.calls[0]?.[0]).toEqual(["new"]);
  });

  /** Open a file through Go to File, as a user would. */
  async function pick(name = "App.tsx") {
    goToFile(window);
    await screen.findByTestId("go-to-file");
    fireEvent.change(screen.getByRole("combobox", { name: "Search" }), { target: { value: name } });
    await waitFor(() =>
      expect(within(screen.getByRole("listbox", { name: "Sessions and files" })).queryAllByRole("option").length).toBeGreaterThan(0),
    );
    fireEvent.mouseDown(within(screen.getByRole("listbox", { name: "Sessions and files" })).getAllByRole("option")[0]);
    await waitFor(() =>
      expect(screen.queryByTestId("go-to-file")).not.toBeInTheDocument(),
    );
  }

  it("opens the chosen file in a tab of its own", async () => {
    render(<App />);
    await teleport();
    await pick();

    expect(screen.getByRole("tab", { name: "App.tsx" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    // Beside the permanent two, not instead of them.
    expect(screen.getByRole("tab", { name: "Terminal" })).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "Changes" })).toBeInTheDocument();
  });

  it("shows the file it opened", async () => {
    render(<App />);
    await teleport();
    await pick();

    const view = await screen.findByTestId("file-view");
    expect(view).toHaveTextContent("export function App() {");
    // Numbered, as an editor shows it — on the gutter's attribute, since the
    // number is drawn by CSS rather than held as text a selection could take.
    expect(view.querySelector(".file-no")).toHaveAttribute("data-no", "1");
  });

  it("follows the file when the watch says it changed, and keeps the session", async () => {
    render(<App />);
    await teleport();
    await pick();
    await waitFor(() => expect(fileRead).toHaveBeenCalledTimes(1));

    // One bare word, for the reason FileView's own tests use one: the
    // colourer splits anything richer into several elements, and then no
    // query finds the row by its text.
    vi.mocked(fileRead).mockResolvedValue({
      text: "rewritten\n",
      lines: 1,
      truncated: false,
      binary: false,
      bytes: 10,
    });
    await watchSaw(["src/App.tsx"]);

    expect(await screen.findByText("rewritten")).toBeInTheDocument();
    // Nothing about a file changing under an agent may touch the terminal:
    // unmounting it would close its PTY and release the tmux session.
    expect(screen.getByTestId("terminal")).toBeInTheDocument();
    expect(spawnPty).toHaveBeenCalledTimes(1);
    expect(closePty).not.toHaveBeenCalled();
  });

  it("opens a file without disturbing the session behind it", async () => {
    render(<App />);
    await teleport();
    await pick();

    // The whole reason panels are overlays: unmounting the terminal would
    // close its PTY and release the session.
    expect(screen.getByTestId("terminal")).toBeInTheDocument();
    expect(spawnPty).toHaveBeenCalledTimes(1);
    expect(closePty).not.toHaveBeenCalled();
  });

  it("goes back to the terminal and returns to the file it had open", async () => {
    render(<App />);
    await teleport();
    await pick();

    fireEvent.click(screen.getByRole("tab", { name: "Terminal" }));
    expect(screen.getByRole("tab", { name: "App.tsx" })).toHaveAttribute(
      "aria-selected",
      "false",
    );

    fireEvent.click(screen.getByRole("tab", { name: "App.tsx" }));
    expect(screen.getByRole("tab", { name: "App.tsx" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
  });

  it("reopening a file activates the tab it already has", async () => {
    render(<App />);
    await teleport();
    await pick();
    await pick();

    expect(screen.getAllByRole("tab", { name: "App.tsx" })).toHaveLength(1);
  });

  it("closes a file tab and falls back to the terminal", async () => {
    render(<App />);
    await teleport();
    await pick();

    fireEvent.click(screen.getByRole("button", { name: "Close App.tsx" }));

    expect(
      screen.queryByRole("tab", { name: "App.tsx" }),
    ).not.toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "Terminal" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
  });

  it("closes the file tab on top with Cmd+W, then releases the session for the Workspace", async () => {
    render(<App />);
    await teleport();
    await pick();
    await waitFor(() => expect(spawnPty).toHaveBeenCalled());

    fireEvent.keyDown(window, { code: "KeyW", key: "w", metaKey: true });
    expect(screen.queryByRole("tab", { name: "App.tsx" })).not.toBeInTheDocument();
    expect(screen.getByTestId("terminal")).toBeInTheDocument();

    // Released, not ended: only Roer's client goes, and the session stays in tmux.
    fireEvent.keyDown(window, { code: "KeyW", key: "w", metaKey: true });
    await waitFor(() => expect(screen.queryByTestId("terminal")).not.toBeInTheDocument());
    expect(closePty).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("tab", { name: "Workspace" })).toHaveAttribute("aria-selected", "true");
  });

  it("leaves the session alone on Cmd+W from Changes", async () => {
    render(<App />);
    await teleport();
    await waitFor(() => expect(spawnPty).toHaveBeenCalled());

    fireEvent.click(screen.getByRole("tab", { name: "Changes" }));
    fireEvent.keyDown(window, { code: "KeyW", key: "w", metaKey: true });

    expect(screen.getByTestId("terminal")).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "Changes" })).toHaveAttribute("aria-selected", "true");
    expect(closePty).not.toHaveBeenCalled();
  });

  it("leaves the session alone on Cmd+W while a dialog is open", async () => {
    render(<App />);
    await teleport();
    await waitFor(() => expect(spawnPty).toHaveBeenCalled());

    fireEvent.keyDown(window, { code: "Slash", key: "/", metaKey: true });
    expect(await screen.findByRole("dialog", { name: "Settings" })).toBeInTheDocument();
    fireEvent.keyDown(window, { code: "KeyW", key: "w", metaKey: true });

    expect(screen.getByTestId("terminal")).toBeInTheDocument();
    expect(closePty).not.toHaveBeenCalled();
  });

  it("offers the files it has open before anything is typed", async () => {
    render(<App />);
    await teleport();
    await pick();

    goToFile(window);
    await screen.findByTestId("go-to-file");

    expect(await screen.findByText("Recent files")).toBeInTheDocument();
    // The row reads name first, then the directory, as the popup shows it.
    expect(within(screen.getByRole("listbox", { name: "Sessions and files" })).getByRole("option")).toHaveTextContent("App.tsxsrc/");
  });

  it("drops the file tabs when the session ends", async () => {
    vi.mocked(listSessions).mockResolvedValue([]);
    render(<App />);
    await teleport();
    await pick();

    await emit({ kind: "exit", code: 0 });

    // The tab was about a directory nobody is in any more.
    expect(
      screen.queryByRole("tab", { name: "App.tsx" }),
    ).not.toBeInTheDocument();
    expect(await screen.findByText(/session ended/i)).toBeInTheDocument();
  });

  it("does not offer to take back a session that has ended", async () => {
    // The shell exited, so the session went with it. Saying `roer` would
    // bring it back would send someone to a terminal to find nothing.
    vi.mocked(listSessions).mockResolvedValue([]);
    render(<App />);
    await teleport();
    await emit({ kind: "exit", code: 0 });

    expect(await screen.findByText(/session ended/i)).toBeInTheDocument();
  });
});
