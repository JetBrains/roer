import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import type { SessionInfo } from "./lib/pty";
import { SideHeader } from "./SideHeader";

const session = (pane: string, title: string, extra: Partial<SessionInfo> = {}): SessionInfo => ({
  id: pane,
  session: pane,
  pane,
  attached: false,
  cwd: `/repo/${pane.slice(1)}`,
  command: "claude",
  agent: "claude",
  title,
  ...extra,
});

describe("SideHeader", () => {
  it("is only the label while nothing waits", () => {
    render(<SideHeader label="Files" sessions={[session("%1", "Idle")]} waiting={new Set()} onOpen={vi.fn()} />);
    expect(screen.getByRole("heading", { name: "Files" })).toBeInTheDocument();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("opens the one session that waits at once", () => {
    const onOpen = vi.fn();
    const asking = session("%2", "Asking");
    render(<SideHeader label="Files" sessions={[session("%1", "Idle"), asking]} waiting={new Set(["%2"])} onOpen={onOpen} />);
    fireEvent.click(screen.getByRole("button", { name: "1 waiting" }));
    expect(onOpen).toHaveBeenCalledWith(asking);
  });

  it("lists several, and opens the one picked", async () => {
    const onOpen = vi.fn();
    const second = session("%3", "Second");
    render(
      <SideHeader label="Files" sessions={[session("%2", "First"), second]} waiting={new Set(["%2", "%3"])} onOpen={onOpen} />,
    );
    const pill = screen.getByRole("button", { name: /2 waiting/ });
    fireEvent.keyDown(pill, { key: "Enter" });
    fireEvent.click(await screen.findByRole("menuitem", { name: /Second/ }));
    expect(onOpen).toHaveBeenCalledWith(second);
  });
});
