# Roer Extensions — code extensions

Status: **draft / RFC**. What is built so far:

- Rollout step 2, the thin slice (§11): the registry, loading and hot
  reload, the `roer` SDK, `roer ext`, the MCP tools and the skill.
- From step 4, `server.ts` with `rpc` and `exec` (`extension_servers.rs`,
  `extension_server.ts`), and tools: `roer.tools.register` offers agents a
  tool through `roer mcp` as `<id>__<name>`, run in the app's window. A
  server starts on its first `rpc` call rather than at activation, and
  isn't restarted after a crash until the next call.
- `roer/ui`: the Generative UI catalog as React components, for an
  extension's tab to be built from. The agent's guide (`roer ext guide`)
  documents it.
- Changes as one tab for the branch's work, by commit, as a whole and as
  its pull request, with comments on any line; built on the SDK alone (§4).
- The Extensions dialog, which switches any extension off (§6).

Bun isn't bundled with the app: a build uses `ROER_BUN`, a Bun beside the
app, `~/.bun/bin/bun` or the `bun` on `PATH`, and with none of them Roer
downloads a pinned release into `~/.roer/bun/<version>/` the first time,
checked against its SHA-256, and uses it from then on (`bun_fetch.rs`).

Everything else here, from `replaces` and forking to the side panel,
events, commands and safe mode, is still design.

## Goal

A person asks the agent in their pane for a tab ("one that lists the TODOs
in this repo", "my Changes tab, but grouped by folder"), and the agent
writes it, installs it and iterates on it until it's right. No Roer release
is involved.

To prove that the API is enough to build real features, Roer's own
Terminal and Changes tabs move onto it as **bundled extensions** (the
pull request lives in Changes). Their source also serves as the starting point for a fork: a
replacement Changes tab begins as a copy of the built-in, not a blank file.

This spec adds **code extensions**. The data-only extensions of
[`pluginsspec.md`](pluginsspec.md) (A2UI surfaces, host queries and actions,
with no code) remain: they become one kind of extension, the kind an agent
reaches for when the catalog can express the feature (§9).

### Decisions

| Question | Decision |
| --- | --- |
| Author | The end user, through their agent. Roer developers move the built-ins onto the same API |
| Built-ins | Terminal and Changes become bundled extensions; Changes holds the pull request too. Sessions stays in the core for now |
| Trust | Full trust. Extension code runs in Roer's own webview with the host's React |
| Host access | Raw: `invoke`, `listen`, `Channel` and `fetch`, the same as built-in code. No capability gating |
| Backend | Optional `server.ts`, run by the same Bun that builds extensions, downloaded on first use when the machine has none. It may register tools for agents |
| Contribution points | Stage tab, replacing a built-in tab, side panel, sidebar section, badge, status and toast, commands and chords, context actions, session events |
| Scope | User (`~/.roer/extensions/<id>/`) and session (a development folder, gone on restart). No project scope |
| Agent loop | Errors and logs, a screenshot of the rendered tab, and comments the person pins in Comment mode |
| Agents | An agent-neutral MCP resource and tools in `roer mcp`, plus an authoring skill for Claude Code, Codex, Pi and Junie |
| Forking | Built-ins import only from the `roer` SDK, so `roer ext fork changes` copies a small, buildable folder |
| Breakage | Best effort: error cards with "Send to agent", fallback to the built-in, safe mode, and a re-check after every Roer update |
| Name | "Extensions". `roer ext`, `~/.roer/extensions` |

---

## 1. An extension on disk

```
~/.roer/extensions/<id>/
  extension.json      manifest
  app.tsx             frontend entry (optional)
  server.ts           backend entry (optional)
  …                   any other files either entry imports
  comments.json       Comment mode pins (§8), written by Roer
```

Roer keeps build output and data outside the folder, so that a fork, a
reinstall or `git` inside the folder never trips over them:

```
~/.roer/extension-cache/<id>/   app.js, app.css, the hash they were built from
~/.roer/extension-data/<id>/    roer.storage (§5)
```

### Manifest

```ts
interface ExtensionManifest {
  apiVersion: 1;
  id: string;                    // [a-z0-9-]+, unique. Session scope shadows user scope
  name: string;
  description?: string;
  /** The Roer versions it was written against, as a semver range. */
  roer: string;                  // ">=0.9"
  app?: string;                  // "app.tsx"
  server?: string;               // "server.ts"
  /** How it was made, so an agent can regenerate it or keep editing it. */
  generatedFrom?: { prompt: string; agent?: string; at?: string };
  /** Set by `roer ext fork`: the bundled extension this one started from, and its version. */
  forkedFrom?: { id: string; roer: string };
  /** Where else it opens. "mcp-app": in the chats of apps that draw MCP Apps (§12). */
  hosts?: "mcp-app"[];

  // A data extension (pluginsspec.md) has these and no `app`.
  surfaces?: …; sources?: …; actions?: …; contributes?: …;
}
```

Contributions are registered in code, not declared in the manifest. Every
enabled extension is activated at startup, so nothing has to be listed before
it runs. Under full trust, a static declaration would buy nothing but a
second place to keep in sync.

---

## 2. The frontend: `app.tsx`

```tsx
import { defineExtension, useSession, filesGrep } from "roer";
import { useEffect, useState } from "react";

function Todos() {
  const session = useSession();               // null until a session is on the stage
  const [lines, setLines] = useState<string[]>([]);
  useEffect(() => {
    if (!session?.root) return;
    filesGrep(session.root, "TODO").then((hits) => setLines(hits.map((h) => `${h.path}:${h.line} ${h.text}`)));
  }, [session?.root, session?.changed]);
  return <ul>{lines.map((l) => <li key={l}>{l}</li>)}</ul>;
}

export default defineExtension((roer) => {
  roer.stage.registerTab({ id: "main", title: "TODOs", component: Todos });
});
```

`defineExtension(activate)` runs `activate` once per load. Each `register*`
call returns a disposable, and Roer disposes them all, last first, on unload
and on reload. An `activate` may also return a cleanup function.

### Contribution points

| Call | What it adds |
| --- | --- |
| `roer.stage.registerTab({ id, title, component, order?, needsSession?, keepAcrossSessions?, pinned?, replaces? })` | A stage tab. `order` places it: Workspace is 0, Terminal 10, Changes 20, and the default is 100. The first nine tabs get ⌘1–9. `needsSession` (default true) disables it while no session is on the stage. A pinned tab is always in the strip; an unpinned one is listed in the strip's "+" menu and can be closed. `replaces: "changes" \| "terminal"` takes over that tab's place, title and ⌘ number. In the slice, every tab is pinned and `replaces` isn't there yet |
| `roer.sidePanel.register({ id, title, component })` | A panel on the right, where Generative UI shows today, beside the terminal instead of over it |
| `roer.sidebar.registerSection({ id, title, order?, component })` | A section in the sidebar, under the session list |
| `roer.workspace.registerSection({ id, title, component, order? })` | A section of the Workspace tab, after Projects, for a Workspace and for a Project picked on its own. `useScope()` says which: its `kind`, `id`, `name`, `projects` (`name`, `path`) and `folder`. A tab reads `useScope()` too, staying mounted as it changes. The person can hide a section in one Workspace or Project; it never shows in other apps' chats (§12). The bundled Repositories extension adds one |
| `roer.badge.set(tabId, text \| null)` | A count or dot on one of its tabs |
| `roer.status.set(id, text \| null)` | An item in the status bar |
| `roer.toast(text)` | A toast |
| `roer.commands.register({ id, title, run, chord?, scope? })` | A command, listed in the ⌘/ sheet. `chord` is a named chord (below). With `scope: "tab"` it is active only while its tab is on top |
| `roer.contextMenu.register({ target, title, run })` | An item in the right-click menu of a `"file"`, a `"diffLine"` or a `"session"`. `run` gets what was clicked |
| `roer.events.on(name, fn)` | Session events: `session.start`, `session.exit`, `session.cwd`, `files.changed`, `agent.busy`, `agent.idle`, `pr.draft` |

Named chords are the vocabulary from `pluginsspec.md` §2 (`nav.prev`,
`nav.next`, `nav.up`, `nav.down`, `open`), plus `ext.1` to `ext.9`, which are
Roer's ⌘⌥1–9 (Ctrl+Alt elsewhere). An extension can't spell out keys of its
own, so it can never take a chord from the app or from the shell.

**Replacing.** When two extensions replace the same tab, the user scope one
wins over a bundled one, and a session scope one wins over both. The ⌘/
sheet shows which one is in charge. Settings has "Use the built-in" for each
replaced tab, which turns the replacement off without uninstalling it.

### What a component gets

Components take no props. They read the session, and everything else, through
hooks from `roer`:

```ts
useSession(): Session | null;  // the stage's session; it changes when the stage switches session
useActive(): boolean;          // this tab is on top
interface Session {
  pane: string; cwd: string; root?: string; branch?: string;
  agent?: string;                       // "claude", "codex", …
  busy: boolean;                        // the agent is working
  changed: FilesChanged | null;         // the latest worktree watch batch
  send(text: string, opts?: { submit?: boolean }): Promise<void>; // type into the pane
}
useOpenFile(): (root: string, path: string, line?: number, options?: { branch?: string }) => void; // a file tab; { branch } opens it on the branch a view is about: its worktree, else read only from git
useActivateTab(): (tabId: string) => void;
useThreads(pick, deps): Thread[]; // Roer's comment threads (startThread, replyToThread, setThread, …), answered by agents with threads__answer
useThreadSender({ stage, sessions }): ThreadSender; // start a thread queued to its repository's session, reply, `pinned(pane)`; draw them with <ThreadCards threads sender name />
useCommentsOn(): boolean; // Settings' comments switch: off, leave threads alone
useStartSession(): ((cwd: string, prompt: string, options?: { pickAgent?: boolean }) => Promise<boolean>) | null; // a new session on a prompt; pickAgent asks which agent; false if the picker was closed
useSessions(): readonly { pane: string; id: string; agent: string; cwd: string }[]; // live sessions with an agent, for sendToSession
useShowSession(): ((pane: string) => void) | null; // puts another live session on the stage
useSideColumn(label: string, enabled?: boolean): HTMLElement | null; // the window's left column while this tab has the keyboard: portal a list into it; null means draw it yourself
```

`useSideColumn` is how Changes puts its files where the sessions are, so the
diff gets the width. `label` heads the part in the column, in place of the
session tree and the Workspace picker above it, which come back with any other tab; the tab gets null (draw it
in the tab) while the sidebar is hidden or another tab has the keyboard. `DiffPane` takes the element as `treeTarget`.
The heading also counts the sessions waiting on the person, the tree being out
of sight; clicking it opens the session in its terminal (several: a menu).
Claim the column only for a list the tab's main view is the detail of, never
for content of its own, so the column always reads as "the list for what is
on the stage".

The rule from `App.tsx` still holds: state from one session must never act on
another. When the session changes, Roer remounts a tab's component (`key` is
the pane), unless the component opts in with
`registerTab({ keepAcrossSessions: true })`.

### The `roer` SDK

The `roer` module is the host's own code, handed to the extension at run time,
the same way as `react`. Nothing is copied into the extension's build.

| Export | From |
| --- | --- |
| `invoke`, `listen`, `Channel` | `src/lib/backend.ts`, so an extension works in the desktop app and over `roer-server` alike |
| `gitChanges`, `gitDiff`, `ghPrForBranch`, `fileRead`, … | the typed wrappers in `src/lib/`, under their own names, which already say what they wrap. `filesGrep(cwd, pattern)` is new: `git grep` over tracked and new files, which also starts the worktree watch, so a tab that greps hears `files.changed`. `filesList(cwd)` is new too: every path `git ls-files` names, tracked and new, for a tab that draws the whole tree |
| `DiffPane`, `Spans`, `TerminalView`, `Markdown` | the components the built-ins are made of. `Markdown` is new: the `react-markdown` + GFM setup the pull request's reviews are drawn with |
| `parseDiff`, `buildTree`/`rows`, `highlight`, `langFor`, `useHotkey`, `shortcutLabel` | helpers |
| `rpc`, `useRpc` | calls into the extension's own `server.ts` (§5) |
| `sharedStorage`, `onSharedStorage`, `adoptLocal` | state a tab must read the same in Roer's window and in a browser page of it (§13.2) |
| `isSavedCopy` | true in a saved copy of the tab (§13.3), so a tab hides what would change something |
| the `src/components/ui` primitives | buttons, inputs, menus, and Roer's theme tokens |

The SDK is not a frozen contract (§10). Its declarations, though, are what
the agent writes against, so they get the doc comments the agent needs.

---

## 3. Loading, building and hot reload

**Building.** Roer builds `app.tsx` with Bun, the machine's own or the one
it downloaded the first time it needed one (see the status above):
`bun build app.tsx --format esm` into the extension's cache folder. A Bun
plugin resolves `react`, `react/jsx-runtime`, `react-dom` and `roer` to
small shims that read the host's own modules from `globalThis.__roerHost`.
There is one React and one SDK, and the agent never runs a build step itself.
CSS that the entry imports comes out as `app.css`, and Roer links it while
the extension is active.

**Loading.** `extension_bundle(id)` returns the built `app.js` and `app.css`
as text. The frontend imports the JS from a blob URL and puts the CSS in a
`<style>`. That works the same in the desktop app and over `roer-server`,
so neither host needs a URL scheme or a route of its own. The build runs
with `NODE_ENV=production`, because the host's React has no development JSX
runtime.

**Hot reload.** Roer watches `~/.roer/extensions/` and every session scope
folder, with the same debounced watcher as `watch.rs`. A change rebuilds the
extension and emits `roer://extensions`. The frontend then imports the new
module and runs its `activate`. Only if that succeeds does it dispose the old
registrations and swap the new ones in. If the build fails or `activate`
throws, the old version stays live and the error goes to the extension's log
(§8). A `server.ts` change restarts the server process.

**Bundled extensions** live in `src/extensions/<id>/`. They have the same
`extension.json` and `app.tsx`, and they import only from `roer`, `react` and
their own folder; a test enforces this. Vite compiles them into the app
through an alias for `roer`, so they don't need Bun to load. Their source is
also copied into the app's resources (`Resources/extensions/<id>/`), which
is what `fork` copies.

---

## 4. Moving the built-ins

| Built-in | As an extension | What stays in the core |
| --- | --- | --- |
| Changes | `src/extensions/changes/`, one tab for the branch's work with two scopes. *Branch* is `DiffBrowserView`: everything since the base first (`gitBranchDiff`), then the uncommitted edits and each commit, with `DiffPane` and the prev/next-commit chords; the person comments on any line and agents add theirs with `changes__add_comments`. `DiffPane`'s `loadFile` (`gitBlob`) shows a picture as one and a Markdown file rendered, its pictures included. *Pull request* is the branch's pull request from start to end: the form that opens one (drafted by the agent through `roer pr-draft`), then GitHub's diff (`ghPrDiff`) with its review threads as answerable notes (accept, decline, instruct), a Copilot review asked for and polled until it lands, and the merge. Every decision goes to the agent with `session.send`. Written against the SDK only, as a fork would be | — |
| Terminal | A pinned tab whose component renders the SDK's `TerminalView` | The PTY and the handoff state machine (`onAttached`, `onPane`, `onExit`). A replacement can wrap the terminal, with a toolbar or a split, but it can't reimplement the PTY |
| Sessions | Not moved in this spec | All of it: `useSessionBrowser` is the app's session router |

What changes in the shell:

- `StageTab` gains `{ kind: "ext"; ext: string; tab: string }`, with
  `tabId` `ext:<ext>/<tab>`.
- `FIXED_TABS`, the hand-written tab buttons, ⌘1–4 and the shortcut list in
  `keys.ts` are all built from the registry: Sessions first, then pinned
  tabs by `order`.
- Each contribution renders inside an error boundary (§10).
- The "mount once, then hide" behaviour (`everChanges`, `everPr`) becomes
  the registry's default for every tab, so an extension tab keeps its state
  while it's hidden.

---

## 5. The backend: `server.ts`

```ts
import { defineServer } from "roer/server";

export default defineServer((roer) => {
  roer.rpc.handle("pods", async ({ namespace }: { namespace: string }) => {
    const out = await roer.exec(["kubectl", "get", "pods", "-n", namespace, "-o", "json"]);
    return JSON.parse(out.stdout).items;
  });

  roer.tools.register({
    name: "failing_pods",
    description: "Pods that are not Running in a namespace",
    inputSchema: { type: "object", properties: { namespace: { type: "string" } }, required: ["namespace"] },
    run: async ({ namespace }) => /* … */ [],
  });
});
```

**The process.** Roer runs one server per extension, not one per session, as
`bun run <host-shim> <id>`. The shim imports `server.ts` and talks JSON-RPC
to the app over stdio. The server is started when the extension activates,
stopped when it's disabled or removed, and restarted with backoff if it
crashes. Its stdout and stderr go to the extension's log. It is
Bun with full access, like any other program the user runs. Its environment
is the one the app resolves for sessions, so a Finder launch doesn't get the
bare system `PATH`.

**API.** The `roer` object a server gets has:

- `rpc.handle(method, fn)`. The frontend calls it with `rpc.call(method, args)`
  or `useRpc(method, args)`.
- `events.on(…)`, with the same session events as the frontend.
- `exec(argv, { cwd? })`. That's a convenience; `Bun.spawn` works too.
- `storage`: a `bun:sqlite` database in `~/.roer/extension-data/<id>/`.
- `tools.register(…)`: tools for agents.
- `sessions.list()` and `sessions.send(pane, text)`.

**Agent tools.** An extension registers tools in `app.tsx`, with
`roer.tools.register({ name, description, inputSchema, run(args, { pane, cwd }) })`.
They run in the app's window, beside the tab they feed. `roer mcp` lists
every loaded extension's tools as `<id>__<name>` and sends
`notifications/tools/list_changed` when they change. A tool's optional
`instructions` join the server's `instructions` on `initialize`, under the
tool's name, cut to 500 characters each, so an agent starting while the
extension is loaded knows to call it unasked; MCP has no way to change them
for an agent already running.

They ride the same files as the Generative UI panel, so agents reach the
app one way:

| File | Written by | Read by |
| --- | --- | --- |
| `~/.roer/extension-tools.json` | the frontend, whenever the registry's tools change | `roer mcp`, on `tools/list`, and polled for `list_changed` |
| `~/.roer/extension-calls/<id>.json`: `{ id, extension, tool, args, pane, cwd }` | `roer mcp`, on `tools/call` | the app's watcher, which hands it to the frontend and removes it |
| `~/.roer/extension-call-receipts/<id>.json`: `{ result }` or `{ error }` | the window that claimed the call (`extension_call_claim`, first one wins) | `roer mcp`, which returns it as the tool's result |

A record nobody takes within 3 s is removed again, and the agent is told
the app isn't running. A taken call that gets no receipt within 120 s is
reported as unanswered. Tools in `server.ts` would be forwarded to the
server the same way; they aren't there yet.

**Bundling Bun.** About 60 MB per platform, as an `externalBin` next to `roer`
and `tmux`, in the macOS `.dmg` and the Windows and Linux packages. The
release workflow fetches a pinned version and checks its checksum.

---

## 6. Scopes and the CLI

| Scope | Where | Lifetime |
| --- | --- | --- |
| Bundled | the app's resources | ships with Roer |
| User | `~/.roer/extensions/<id>/` | until removed |
| Session | any folder, registered with `roer ext dev` | until the folder is removed or Roer restarts |

```
roer ext new <id> [dir]                      scaffold in ~/.roer/extension-drafts/<id> by default;
                                            explicit <dir> creates <dir>/<id>
roer ext guide                               the agent's guide and the API's types
roer ext dev <dir>                           session scope: build, load, watch, stream logs
roer ext install <dir>                       copy into user scope (replaces the same id)
roer ext fork <bundled-id> [<new-id>]        copy a built-in's source, set replaces and forkedFrom
roer ext list                                id, scope, status, unresolved comments
roer ext remove|enable|disable <id>
roer ext logs <id> [--follow]
roer ext check [<id>]                        type-check against this Roer's SDK (§10)
roer ext safe-mode on|off
```

`install` takes a local folder only. Installing from git or npm needs a
pinning and update story, and nobody has asked to share extensions yet.

**Switching one off.** The Extensions dialog (the puzzle icon in the title
bar) lists every extension, bundled ones included, with its scope, folder and
build errors, and a switch for each. A switched-off extension isn't built or
loaded: its tabs leave the strip, its tools leave `roer mcp`, and its server
stops. The ids are kept in `~/.roer/extensions/.disabled.json`, inside the
watched folder, so a switch reaches every window the way an edit does, and
`roer ext list` reports them as `disabled`. `roer ext enable|disable` would
write the same file; the dialog is the only way so far.

**Removing one.** The trash button in the dialog, or Remove extension… in
its tab's menu, does what `roer ext remove` does, with one difference: an
installed copy is moved to `~/.roer/extensions-removed/<id>-<time>` rather
than deleted, since it may be the only copy of someone's code. A session one
loses its pointer, and its folder stays. A bundled one can only be switched
off, which the tab's menu offers too (Switch off everywhere).

**The tab strip.** Every tab on the stage's strip can be dragged along it, or
moved with Move left and Move right in its menu; file tabs move among
themselves. The order is one for every Workspace, kept in the window's
`localStorage` as `roer:tab-order`, so Cmd+1…9 reach the same tabs
everywhere. An extension's tab can be kept to some Workspaces and Projects:
Show only in this Workspace and Hide in this Workspace in its menu, or the
list under its row in the dialog. A tab with no list is shown everywhere; the
lists are `roer:only-tabs`, by tab id. This places the tab only: the
extension's sections, tools and server still run in every Workspace.

---

## 7. How the agent learns the API

**MCP, for any agent.** `roer mcp` gets:

| Resource / tool | Purpose |
| --- | --- |
| resource `roer:extensions/1` | The guide: the loop below, the contribution points, the SDK's `.d.ts`, how a bundled extension is built, and when to choose a data extension instead |
| `describe_extension_api` | The same guide as a tool, for agents that don't read resources |
| `extension_dev` / `extension_install` | `roer ext dev` / `install`. Returns build errors and activation errors |
| `extension_logs` | The log: build, activation, runtime exceptions from the frontend, and the server's output |
| `extension_screenshot` | A PNG of a contribution as it renders now (§8) |
| `extension_comments` / `resolve_extension_comment` | Comment mode pins (§8) |
| `list_extensions` | What's installed, its status and its unresolved comments |

**A skill, for coding agents.** `roer-extension-authoring` is installed by
`roer skills install`: into Claude Code's skills directory, and into the
shared `~/.agents/skills` directory that Codex, Pi and Junie read. It triggers
on "make me a tab / panel / extension for Roer" and says to read
`roer:extensions/1` when MCP is available, or run `roer ext guide` otherwise.
The real guide lives in the CLI, so every agent gets the same API.

**The loop the guide teaches.**

1. Is the catalog enough? If so, write a data extension (`pluginsspec.md`).
2. To change a built-in, `roer ext fork` it. Otherwise `roer ext new`.
3. Write it, and `extension_dev` the folder. Fix what comes back.
4. `extension_screenshot` and look at it. Fix that too.
5. Tell the person it's on screen. Read `extension_comments` when they say
   they've left notes.
6. When they're happy, `extension_install`.

---

## 8. Seeing what the agent built

**Logs.** Each extension has a log:

- build output from Bun
- activation errors
- what the error boundary of each contribution catches
- unhandled rejections raised from its module
- its server's stdout and stderr

The log keeps the last 1000 lines in memory and the last 1 MB on disk at
`~/.roer/extension-cache/<id>/log`.

**Screenshots.** `extension_screenshot { id, contribution?, width?, height? }`
renders the contribution into an off-screen host, 1280×800 by default, on the
stage's current session. It then rasterizes the DOM in the frontend, so it
works over `roer-server` too. A tab that is already on screen is captured
where it is. The result is a PNG in the tool response.

**Comment mode.** This is `pluginsspec.md` §7, generalized from A2UI
components to any DOM:

- The tab menu gets "Comment". While it's on, clicks don't reach the
  extension; hovering outlines elements, and a click opens a note box.
- A pin records the nearest `data-roer-id` attribute, which the guide tells
  agents to put on meaningful elements. Without one, it records a short
  selector path, plus the element's text, cut to 200 characters.
- Pins are saved in `comments.json` in the extension's folder, so they
  survive a reload and can be left on a finished tab.
- "Send to agent…" picks a pane and types `3 comments on todos — read
  extension_comments` without submitting it.
- The agent resolves each pin after it fixes it.

---

## 9. Data extensions

A manifest with `surfaces` and no `app` is a data extension, as
`pluginsspec.md` describes it. It loads through the same registry and
appears in the same `roer ext list`. Its `stageTab` and `sidePanel`
contributions become the same tabs and panels as a code extension's. No Bun
build runs.

That RFC's phases still hold. Where it differs from this spec, this spec
wins:

- The RFC's MCP tool names (`register_extension`, `preview_extension`) fold
  into `extension_dev`.
- The RFC's scratch becomes this spec's `comments.json`.
- The RFC's capabilities and trust prompt stay, for data extensions only.
  They're what lets an agent make one without anybody reviewing code.

---

## 10. When an update breaks an extension

There's no compatibility promise. What Roer does instead:

- **`roer` range.** An extension whose range doesn't include the running
  version loads anyway, with a warning in its log and in `roer ext list`.
- **Error cards.** A contribution that throws renders as a card with the
  error and "Send to agent: fix this extension", which types
  `fix extension <id>: <first line of the error> — see extension_logs`.
- **Fallback.** If a replacement of a built-in fails to build or throws on
  first render, the built-in renders in its place, under a banner that names
  the extension.
- **Re-check after an update.** The first launch of a new Roer version runs
  `roer ext check` on every user scope extension. That's a `tsc --noEmit`
  against the new SDK declarations, with TypeScript shipped alongside Bun.
  It lists the ones that no longer type-check in a single notification,
  before anyone opens their tabs.
- **Safe mode.** `roer ext safe-mode on`, a toggle in Settings, or
  `ROER_SAFE_MODE=1` at launch. Every extension that isn't bundled stays
  unloaded, and their servers don't start.

---

## 11. Rollout

1. **This spec.**
2. **Thin slice, end to end.**
   - the registry, with `StageTab` `ext` and the tab strip, ⌘ numbers and
     shortcut sheet built from it
   - Changes moved to `src/extensions/changes/`
   - the `roer` SDK, enough of it for Changes and the TODO example, with
     `files.grep`
   - Bun building `app.tsx` (bundling Bun into the release moves to step 4,
     with the servers)
   - loading from text through a blob URL, under both hosts
   - hot reload
   - `roer ext new|dev|install|list|remove|logs`
   - `roer:extensions/1`, `describe_extension_api`, `extension_dev`,
     `extension_install`, `extension_logs` and `list_extensions`
   - the skill

   It's done when "make me a tab that lists the TODOs in this repo", asked
   of Claude Code in a Roer pane, ends with that tab in the strip, with no
   hand edits.
3. **Terminal moved, and forking.**
   - `replaces`, `roer ext fork`
   - error cards, the fallback, safe mode and `roer ext check`
4. **Servers.**
   - `server.ts` on Bun, `rpc`, `storage`, `exec`
   - tools in `server.ts`, forwarded over the same files as `app.tsx` tools
5. **Seeing.** Screenshots and Comment mode.
6. **Remaining contribution points, and data extensions.**
   - side panel, sidebar sections, status bar, context menus
   - data extensions loading through the registry (`pluginsspec.md`
     phases 1–3)

---

## 12. In other apps

An extension's tab can open in the chat of an app that draws MCP Apps, the
Claude app and Codex among them, with no Roer window: `roer mcp`, which those
apps already run, is the host there. Both sides opt in. The extension lists
`"mcp-app"` in its manifest's `hosts`, since only its author knows it works
without a terminal beside it, and the person connects the app (§12.3).

### 12.1 Opening one

`roer mcp` offers `open_extension({ id, tab?, cwd? })`. Its description lists
every extension that opens there, with its manifest's `description`, so the
model picks the id from what the person asked for ("show me the deck"). The
tool names one page, `ui://roer/extension` (`text/html;profile=mcp-app`),
which the app draws in a sandboxed iframe.

The page (`src/mcp-app/`, built with `npm run build:mcp-app` into
`dist-mcp-app/`) is the host the desktop app is, made smaller: it hands the
extension the same `react`, `roer` and `roer/ui` (`extensions/host.ts`), with
`lib/backend` swapped for one that talks to `roer mcp`
(`vite.mcp-app.config.ts`). So the extension's own build runs unchanged.
`cli/build.rs` puts the built page into the `roer` binary, and a release
build fails without it; a `roer` built without it reads it from the
checkout, and `$ROER_MCP_APP` points one at another `dist-mcp-app`. The
page reaches `roer mcp` through `roer_ext_call`, a tool marked
`_meta.ui.visibility: ["app"]`, which the model is never offered:

- `load` builds the extension here, with Bun and the desktop app's own build
  script, on an entry that hands its `defineExtension` to the page. The page
  runs it as an inline module: every app's CSP lets that through, where some
  refuse a blob or a data URL.
- `invoke` runs what the tab asks the backend for. Outside Roer that is only
  `extension_rpc`, into the extension's `server.ts`, which `roer mcp` runs
  with the desktop app's host script and starts again when anything in the
  extension's folder changes. Every other command fails with "not available
  outside Roer yet". `openUrl` asks the app to open the link, and
  `session.send` puts the text in the conversation as the person's next
  message.

A tab gets `useSession()` as the conversation: `root` and `cwd` are the
`cwd` it was opened with, or else the folder of the session the person last
worked in in Roer; `busy` is false and `changed` null.

An agent in a chat app usually has no files on the person's machine: what
it writes stays in its own sandbox, out of `extension_dev`'s and
`extension_install`'s reach. `extension_write({ id, files })` takes the
files' contents instead and writes them to
`~/.roer/extension-drafts/<id>/`, refusing any path outside it. It adds
`"mcp-app"` to the manifest's `hosts`, registers the folder as `roer ext dev`
would, without waiting for Roer, and builds it at once, so the build's
errors come back to the agent to fix. The tool list then changes, and
`open_extension` names the new extension.

### 12.2 When it fails

The agent in the chat cannot see the tab. When a call or a render fails, the
page tells it through `ui/update-model-context` and writes the error into the
extension's own log, where `extension_logs` reads it, so it can fix it with
`extension_write` and open the tab again. `roer mcp` appends what
each app said of itself on connecting, and every open and failure, to
`$ROER_HOME/mcp-apps.log`.

### 12.3 Connecting an app

`roer mcp install --client claude-desktop` or `--client codex` registers
`roer mcp` with that app (Codex's through `codex mcp`, which also turns on its
`enable_mcp_apps` feature). The Extensions dialog's "In other apps" rows, kept
in view under the list, do the same with a Connect button, and mark each
extension that opens there "Other apps". Nothing connects either app on its
own: the launch's `install --auto` only keeps Claude Code's entry up to date.

### 12.4 Views in the conversation

`show_ui`'s views follow the same road. `roer mcp` notes in `initialize`
whether the client draws MCP Apps (`capabilities.extensions` has
`io.modelcontextprotocol/ui`). Outside a Roer session:

- In a client that draws them, `show_ui` names a second page,
  `ui://roer/view`: the same runtime, told by its root to draw views
  (`src/mcp-app/view.tsx`) with the renderer Roer's panel uses. It needs no
  `session`; its result carries every message of the surfaces it touched,
  since each call is a page of its own, and `roer mcp` keeps them for the
  conversation's life. A click goes into the conversation as the person's
  next message and, through `roer_view_action` (app-only, like
  `roer_ext_call`), to `read_ui_actions`. Given a `session`, either tool acts
  on that Roer session's panel instead.
- In a client that does not (Codex in a terminal, whose only capability is
  `elicitation`), neither tool is offered, and the instructions say to answer
  in text: a view could only land in some session in the Roer app, which the
  person would have to name for no reason.

Inside a Roer session nothing changes: the view goes to its own panel.

## 13. Outside Roer's window

A stage tab can leave the window two ways: as a browser page of its own,
live, or as a saved copy, one HTML file that needs no Roer at all.

### 13.1 A tab in a browser

The tab's menu offers **Open in Browser**. It starts the in-process
`roer-server` and opens its bootstrap link with `next=/?tab=<strip id>`
(`/api/session` lands only on a path of its own server), and `main.tsx`
draws `TabPage` there instead of the app: the tab alone.

- A tab that needs a session is offered only with one on the stage, and the
  page is pinned to it: `&pane=…&id=…&cwd=…`, the session's id so a later
  tmux server reusing the pane number is not taken for it. A bar above the
  tab names it (project · branch · agent). **Follow Roer** shows whatever the
  stage shows instead; the window tells the server's pages each move
  (`stage_announce` → `roer://stage`, `stage_current` for a page that starts
  following). When the session ends the page says so and offers the live ones.
- `openFile` opens the file beside the tab, in the page. Everything else a tab
  asks of the stage (`activateTab`, `showSession`, `startSession`) is handed to
  the window (`stage_action` → `roer://stage-action`), which comes forward to
  do it while a toast in the page says so. `startSession` hears back
  (`stage_action_done`): "Roer did not start a session" when no agent could be
  handed the prompt, else "Started in Roer", and a pinned page offers to switch
  to the new session once the stage shows it.
- The page asks after its server every few seconds and says when Roer can no
  longer be reached, or was started again since (a new token).

### 13.2 Shared storage

The window and a browser page are different origins, each with a
`localStorage` of its own, so what a tab keeps there is not what the other
view of it reads. `sharedStorage` is `localStorage`'s three calls over one
store both reach: `$ROER_HOME/shared-state.json` (`shared_state.rs`),
read whole before the page draws, so reads stay synchronous, with each change
told to the window and every page (`roer://shared-state`, heard with
`onSharedStorage`). `adoptLocal(prefix)` moves what a view kept in its own
`localStorage` under a prefix into it, once. Changes keeps its review there
(`roer:review:*`: comments, verdicts, roles, base), so an agent's comments
and the person's verdicts show in both views. Per-window conveniences (a
folded panel) stay in `localStorage`.

### 13.3 Save as HTML

The tab's menu, and the browser page, offer **Save as HTML…**: the tab as
one file that draws without Roer, from the answers it got while it was saved.

- Saving runs the tab in a hidden frame sandboxed to scripts alone
  (`src/lib/savedCopy.ts`), built from `src/copy/` (`vite.copy.config.ts`,
  run before the app's build, into `public/roer-copy/`). Its backend asks the
  saving view for everything, and the view runs only the reads in
  `src/copy/protocol.ts`'s `READ_ONLY` (git and pull request reads, a file's
  text). Anything else, a commit, a merge, a message to a session, a shared
  write, an `extension_rpc` the tab did not list as read-only, is refused
  before it runs and named after the save. So saving cannot change anything,
  whatever the tab's code does.
- What a person would click their way to is fetched too: a tab's
  `copy.prepare(seen)` is called once it has drawn, with what it fetched so
  far by command, and fetches the rest with the same calls and arguments the
  tab would. Changes fetches every uncommitted file's diff and every commit's
  files and diffs (up to 50 commits), not files whole.
- The file keeps only the shared-storage values the tab read, without the
  review's roles (a pane and a session id), and the branch list cut to the
  branches it shows. It makes no network request. Its backend plays the
  answers back and says "not in this saved copy" for anything else;
  `isSavedCopy()` is true there, and Changes hides Commit, Send, Merge,
  review requests and the pull request form.
- The page bundles React, the SDK, `roer/ui` and the bundled extensions
  whole: about 5.8 MB, until it holds only what a tab uses.

## Open questions

- **Servers under `roer-server`.** Servers run on the machine `roer-server`
  runs on. That's right for a remote dev box, but a browser tab on a laptop
  can't reach a server on the laptop. Is that acceptable?
- **Moving Sessions.** It needs `useSessionBrowser` split into a core session
  router and a view. That's worth its own spec once the three tabs have moved.
- **Command palette.** Commands are listed in the ⌘/ sheet for now. A real
  palette is its own feature.
