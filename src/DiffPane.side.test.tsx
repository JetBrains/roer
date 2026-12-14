import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { DiffPane } from "./DiffPane";
import type { FileChange } from "./lib/git";

const files = [
  { path: "a.ts", status: "M", added: 1, deleted: 1, counted: true },
  { path: "b.ts", status: "M", added: 1, deleted: 0, counted: true },
] as unknown as FileChange[];
const patch = (path: string) =>
  [`diff --git a/${path} b/${path}`, `--- a/${path}`, `+++ b/${path}`, "@@ -1,2 +1,2 @@", " one", "-two", `+${path} two`, ""].join("\n");

beforeEach(() => localStorage.clear());

describe("DiffPane's files in the left column", () => {
  it("draws the list where it is lent, and its clicks and keys still steer the diff", async () => {
    const column = document.createElement("div");
    document.body.append(column);
    const loadDiff = vi.fn((path: string) => Promise.resolve(patch(path)));
    try {
      render(
        <DiffPane
          files={files}
          error={null}
          active
          loadDiff={loadDiff}
          resetKey="k"
          title="feat"
          emptyMessage="nothing"
          treeTarget={column}
        />,
      );
      const list = within(column).getByRole("list", { name: "Changed files" });
      // Not beside the diff too, and no switch to hide what is not there.
      expect(screen.getAllByRole("list", { name: "Changed files" })).toHaveLength(1);
      expect(screen.queryByRole("button", { name: "Hide files" })).toBeNull();
      await waitFor(() => expect(loadDiff).toHaveBeenCalledWith("a.ts", false));

      fireEvent.click(within(list).getByRole("button", { name: /b\.ts/ }));
      await waitFor(() => expect(loadDiff).toHaveBeenCalledWith("b.ts", false));
      expect(within(list).getByRole("button", { name: /b\.ts/ })).toHaveAttribute("aria-current", "true");

      // A key pressed in the column reaches the pane's own.
      fireEvent.keyDown(within(list).getByRole("button", { name: /b\.ts/ }), { key: "ArrowLeft" });
      await waitFor(() => expect(within(list).getByRole("button", { name: /a\.ts/ })).toHaveAttribute("aria-current", "true"));
    } finally {
      column.remove();
    }
  });

  it("says why the column is empty while there is nothing to list", () => {
    const column = document.createElement("div");
    render(
      <DiffPane files={[]} error={null} active loadDiff={() => Promise.resolve("")} resetKey="k" title="feat" emptyMessage="No changes yet." treeTarget={column} />,
    );
    expect(column).toHaveTextContent("No changes yet.");
  });
});
