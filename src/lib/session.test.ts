import { describe, expect, it, vi } from "vitest";

import { listSessions, type SessionInfo } from "./pty";
import { resolveDir } from "./session";

vi.mock("./pty", () => ({ listSessions: vi.fn() }));

const pane = (extra: Partial<SessionInfo>): SessionInfo => ({
  id: "a",
  session: "s",
  pane: "%1",
  attached: false,
  cwd: "/repo",
  command: "claude",
  ...extra,
});

describe("resolveDir", () => {
  it("answers where the session's agent works, then where its pane is, then where it opened", async () => {
    vi.mocked(listSessions).mockResolvedValue([pane({ worksIn: "/wt" })]);
    expect(await resolveDir("/opened", "%1")).toBe("/wt");
    vi.mocked(listSessions).mockResolvedValue([pane({})]);
    expect(await resolveDir("/opened", "%1")).toBe("/repo");
    vi.mocked(listSessions).mockRejectedValue(new Error("no shim"));
    expect(await resolveDir("/opened", "%1")).toBe("/opened");
  });
});
