import { ChevronDown, ChevronRight, Plus } from "lucide-react";
import { useState, type ReactNode } from "react";

import type { SessionBrowserState } from "./lib/useSessionBrowser";
import { ProjectsPanel } from "./ProjectsPanel";
import { WorkspaceSwitcher } from "./WorkspaceSwitcher";

export type WorkspaceSidebarProps = Pick<
  SessionBrowserState,
  | "status"
  | "failure"
  | "workspaces"
  | "projects"
  | "selectedWorkspaceId"
  | "selectedProjectId"
  | "setSelectedProjectId"
  | "handleCreateWorkspace"
  | "handleRenameWorkspace"
  | "handleDeleteWorkspace"
  | "handleSetWorkspaceFolder"
  | "openAddProject"
  | "handleRenameProject"
  | "handleDeleteProject"
> & {
  setSelectedWorkspaceId: (id: string | null) => void;
  /** Collapsed to a sliver by the toggle in the title bar. Stays mounted so
   * the Workspaces/Projects tab choice survives being reopened. */
  collapsed: boolean;
  /** Its width while open, dragged from the handle on its right edge. */
  width?: number;
  /** Mid-drag: the edge follows the pointer instead of easing after it. */
  resizing?: boolean;
  /** What goes below the picker: the tree of running sessions. */
  children?: ReactNode;
  /** Off while a tab has the column (`useSideColumn`): the picker only chooses which sessions the tree shows,
   * and the tree is not shown then. */
  picker?: boolean;
};

/**
 * The left column: which Workspace or Project is selected, and below it the
 * sessions running there. The picker is one line, folded open to switch or
 * manage them, since that is done once in a while and the sessions are
 * looked at all the time. "Workspaces" and "Projects" are two tabs of one
 * list, not two panels fighting for space at once.
 */
export function WorkspaceSidebar({
  status,
  failure,
  workspaces,
  projects,
  selectedWorkspaceId,
  setSelectedWorkspaceId,
  selectedProjectId,
  setSelectedProjectId,
  handleCreateWorkspace,
  handleRenameWorkspace,
  handleDeleteWorkspace,
  handleSetWorkspaceFolder,
  openAddProject,
  handleRenameProject,
  handleDeleteProject,
  collapsed,
  width,
  resizing = false,
  children,
  picker = true,
}: WorkspaceSidebarProps) {
  const [tab, setTab] = useState<"workspaces" | "projects">("workspaces");
  const [picking, setPicking] = useState(false);
  const selectedName =
    projects.find((project) => project.id === selectedProjectId)?.name ??
    workspaces.find((workspace) => workspace.id === selectedWorkspaceId)
      ?.name ??
    "Workspaces";
  const selectedKind = selectedProjectId ? "Project" : "Workspace";

  return (
    <nav
      className={collapsed ? "sidebar collapsed" : resizing ? "sidebar resizing" : "sidebar"}
      style={collapsed || width === undefined ? undefined : { flexBasis: width }}
      aria-label="Workspaces"
      aria-hidden={collapsed}
      inert={collapsed}
    >
      <header>
        <h1>Roer</h1>
      </header>

      {picker ? (
      <button
        type="button"
        className={picking ? "scope-picker open" : "scope-picker"}
        aria-expanded={picking}
        aria-label="Switch Workspace or Project"
        title={`${selectedKind}: ${selectedName}`}
        onClick={() => setPicking((open) => !open)}
      >
        {picking ? (
          <ChevronDown size={14} aria-hidden="true" />
        ) : (
          <ChevronRight size={14} aria-hidden="true" />
        )}
        <strong>{selectedName}</strong>
        <span className="muted">{selectedKind}</span>
      </button>
      ) : null}

      {picker && picking ? (
        <div className="scope-panel">
          <div className="workspace-tabs" role="tablist" aria-label="Sidebar">
            <button
              type="button"
              role="tab"
              aria-selected={tab === "workspaces"}
              className={tab === "workspaces" ? "tab on" : "tab"}
              onClick={() => setTab("workspaces")}
            >
              Workspaces
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === "projects"}
              className={tab === "projects" ? "tab on" : "tab"}
              onClick={() => setTab("projects")}
            >
              Projects
            </button>
          </div>

          {tab === "workspaces" ? (
            <WorkspaceSwitcher
              workspaces={workspaces}
              selectedId={selectedWorkspaceId}
              onSelect={(id) => {
                setSelectedWorkspaceId(id);
                setPicking(false);
              }}
              onCreate={handleCreateWorkspace}
              onRename={handleRenameWorkspace}
              onDelete={handleDeleteWorkspace}
              onAddProject={(workspaceId) => {
                setPicking(false);
                openAddProject({ workspaceId });
              }}
              onSetFolder={handleSetWorkspaceFolder}
            />
          ) : (
            <ProjectsPanel
              projects={projects}
              selectedId={selectedProjectId}
              onSelect={(id) => {
                setSelectedProjectId(id);
                setPicking(false);
              }}
              onAdd={() => {
                setPicking(false);
                openAddProject();
              }}
              onRename={handleRenameProject}
              onDelete={handleDeleteProject}
            />
          )}
        </div>
      ) : null}

      {/* Before any project, the way to the first, where the sessions
        will be once there is one. */}
      {status?.available && workspaces.length > 0 && projects.length === 0 && picker && !picking ? (
        <button
          type="button"
          className="primary first-project-side"
          onClick={() => openAddProject()}
        >
          <Plus size={14} aria-hidden="true" />
          Add your first project
        </button>
      ) : null}

      {children}

      {failure ? <p className="error">{failure}</p> : null}

      {status && !status.available ? (
        <p className="error">
          The <code>roer</code> command was not found (looked for{" "}
          <code>{status.bin}</code>). Install it from a release&apos;s CLI
          tarball into <code>~/.local/bin</code>, or point <code>ROER_BIN</code>{" "}
          at a build: <code>cargo build --manifest-path cli/Cargo.toml</code>{" "}
          makes <code>cli/target/debug/roer</code>.
        </p>
      ) : null}
    </nav>
  );
}
