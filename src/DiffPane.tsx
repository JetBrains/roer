import {
  createContext,
  Fragment,
  memo,
  useContext,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type KeyboardEvent,
} from "react";
import { PanelLeftClose, PanelLeftOpen } from "lucide-react";
import { createPortal } from "react-dom";

import { Spans } from "./CodeLine";
import { isCardNote, NoteCard, NoteComposer, noteKey, type ComposeAction, type NoteAction, type NoteAnswer } from "./DiffNote";
import {
  changedRange,
  pairRows,
  type DiffNote,
  parseDiff,
  type DiffLine,
  type Hunk,
} from "./lib/diff";
import {
  highlight,
  loadLang,
  paint,
  ready,
  toSpans,
  type Colouring,
} from "./lib/highlight";
import { isNextComment, isPrevComment, shortcutLabel } from "./lib/keys";
import { langFor } from "./lib/lang";
import {
  changeKind,
  isStaged,
  isUntracked,
  statusLetter,
  type FileChange,
} from "./lib/git";
import { ancestors, buildTree, fileOrder, rows } from "./lib/tree";
import { isImage } from "./lib/blob";
import { ImageDiff, MarkdownDiff, type LoadFile } from "./RenderedDiff";

export interface DiffPaneProps {
  /** `null` while the file list itself is still loading. */
  files: FileChange[] | null;
  /** Where to draw the list of files instead of beside the diff: the window's left column, lent by
   * `useSideColumn`. */
  treeTarget?: HTMLElement | null;
  error: string | null;
  /** Whether this pane is on top, which is when it takes the keyboard. */
  active: boolean;
  loadDiff: (path: string, untracked: boolean) => Promise<string>;
  /** Changing this — a different commit, a different repository — clears
   * the selection, since a file at the same path may no longer be the same
   * change. */
  resetKey: string | number;
  /** Changing this re-reads the selected file's diff without touching the
   * selection — a plain reload, where the file list may look identical by
   * reference but the file on disk has moved on. */
  refreshToken?: string | number;
  /** What the header calls this diff: a branch name, or a commit's subject. */
  title: ReactNode;
  /** Shown in place of the tree when `files` is an empty array. */
  emptyMessage: ReactNode;
  /** Extra controls in the header, alongside the layout toggle. */
  headerExtra?: ReactNode;
  /** Shown between the header and the diff, at its full width: a commit's whole message. */
  banner?: ReactNode;
  "data-testid"?: string;
  "aria-label"?: string;
  /** The layout shown before the viewer picks one. @default "unified" */
  defaultLayout?: "unified" | "split";
  /** Notes drawn into the diff under the lines they are about. */
  notes?: DiffNote[];
  /** How a note with an `id` can be answered: a button each, under it. */
  noteActions?: readonly NoteAction[];
  /** A note was answered with one of `noteActions`. */
  onNoteAnswer?: (answer: NoteAnswer) => void;
  /** Selects `path` at the change holding `line`, each time `seq` changes —
   * how something outside the pane points into it. With `note`, a note's
   * `id`, that note is also scrolled to and counted from. */
  reveal?: { path: string; line: number; side?: "old" | "new"; seq: number; note?: string };
  /** Lets the viewer write a comment on any line: each gets a + that opens
   * a field under it, and what is written comes here. Drawing it is up to
   * the owner, as one of `notes`. */
  onAddNote?: (note: NewNote) => void;
  /** Several ways to submit a comment written on a line, the first the default; what was picked comes with it as
   * `action`. Without them it has one Comment button. */
  composeActions?: readonly ComposeAction[];
  /** Draws a note in place of its card: what a note that is a thread of the owner's is drawn as. Undefined keeps
   * the card. */
  renderNote?: (note: DiffNote) => ReactNode | undefined;
  /** Reads a file whole on either side of the diff, base64: what lets a picture be shown as one and a Markdown
   * file be read rendered, with its pictures. Without it both are diffs of their source. */
  loadFile?: LoadFile;
}

/** A comment written on a line of the diff. */
export interface NewNote {
  path: string;
  line: number;
  side: "old" | "new";
  text: string;
  /** The `value` of the `composeActions` one it was submitted with. */
  action?: string;
}

/** A line as a comment would name it: a removed line by its old number,
 * any other by its new one. */
type Spot = { line: number; side: "old" | "new" };

function spotOf(line: DiffLine): Spot | undefined {
  if (line.kind === "del") return line.oldNo === undefined ? undefined : { line: line.oldNo, side: "old" };
  return line.newNo === undefined ? undefined : { line: line.newNo, side: "new" };
}

/** Where the selection is: a file, and which of its hunks. */
interface Selection {
  path: string;
  /** `"last"` asks for the final hunk of a file whose diff is still loading,
   * which is what stepping backwards into a file means; a line asks for the
   * hunk that holds it, which is only known once the diff is in. */
  at: number | "last" | { line: number; side: "old" | "new" };
}

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

/** How a hunk is drawn: the terminal's diff, or an IDE's. */
type Layout = "unified" | "split";

/**
 * The grammar's tokens for the file on screen, or null while none has loaded.
 *
 * Carried in context rather than through `Unified`, `Split` and `Side`: those
 * three know about layout and nothing about colour, and threading a map
 * through them for `Code` alone would say the opposite.
 */
const Coloured = createContext<Colouring | null>(null);

/** The selected file's notes by `side:line`, and how they are answered,
 * carried like `Coloured` so the layouts need not know about them. */
const Notes = createContext<{
  byLine: ReadonlyMap<string, DiffNote[]>;
  actions?: readonly NoteAction[];
  onAnswer?: (answer: NoteAnswer) => void;
  /** Set when lines take comments: the line being written on, and how. */
  compose?: {
    at: Spot | null;
    open: (at: Spot) => void;
    submit: (at: Spot, text: string, action?: string) => void;
    cancel: () => void;
    actions?: readonly ComposeAction[];
  };
  /** The comments are switched off: only the spots in `opened` show theirs; the others are a dot in the gutter. */
  hidden?: boolean;
  opened?: ReadonlySet<string>;
  /** Shows or hides the comments on the spots given, while the rest are hidden. */
  toggle?: (spots: readonly string[]) => void;
  /** Folded notes opened by hand, by `noteKey`. */
  unfolded?: ReadonlySet<string>;
  unfold?: (key: string, open: boolean) => void;
  renderNote?: (note: DiffNote) => ReactNode | undefined;
}>({ byLine: new Map() });

/** Where a note sits, for opening it while the comments are hidden: its line, or the head of its file. */
const spotKey = (path: string, side: "old" | "new" | undefined, line: number | undefined): string =>
  line === undefined ? `${path}\0head` : `${path}\0${side ?? "new"}\0${line}`;

/** The + beside a line that starts a comment on it. */
function AddNote({ line }: { line: DiffLine }) {
  const { compose } = useContext(Notes);
  const at = spotOf(line);
  if (!compose || !at) return null;
  return (
    <button
      type="button"
      className="line-add"
      aria-label={`Comment on line ${at.line}`}
      title="Comment on this line"
      onClick={(event) => {
        event.stopPropagation();
        compose.open(at);
      }}
    >
      +
    </button>
  );
}

/** The notes on a line, by the numbers it has on each side: a review thread left on the old side of a context line
 * names its old number. */
function notesOn(line: DiffLine, notes: ReadonlyMap<string, DiffNote[]>): DiffNote[] {
  const old = line.kind !== "add" && line.oldNo !== undefined ? notes.get(`old:${line.oldNo}`) : undefined;
  const now = line.newNo === undefined ? undefined : notes.get(`new:${line.newNo}`);
  return [...(old ?? []), ...(now ?? [])];
}

/** While the comments are hidden, the dot in the gutter that says a line has some, and shows them. */
function NoteDot({ line }: { line: DiffLine }) {
  const { byLine, hidden, opened, toggle } = useContext(Notes);
  if (!hidden || !toggle) return null;
  const found = notesOn(line, byLine);
  if (found.length === 0) return null;
  const spots = [...new Set(found.map((note) => spotKey(note.path, note.side, note.line)))];
  const open = spots.some((one) => opened?.has(one));
  return (
    <button
      type="button"
      className={open ? "line-dot open" : "line-dot"}
      aria-label={`${open ? "Hide" : "Show"} ${plural(found.length, "comment", "comments")} on line ${spotOf(line)?.line ?? ""}`}
      title={open ? "Hide the comments on this line" : `Show ${plural(found.length, "comment", "comments")} on this line`}
      onClick={(event) => {
        event.stopPropagation();
        toggle(spots);
      }}
    >
      {found.length}
    </button>
  );
}

/** A note as a plain line, or as a comment card when it is one; one that is done with, folded to a line. */
function Note({
  note,
  actions,
  onAnswer,
  file,
}: {
  note: DiffNote;
  actions?: readonly NoteAction[];
  onAnswer?: (answer: NoteAnswer) => void;
  file?: boolean;
}) {
  const { unfolded, unfold, renderNote } = useContext(Notes);
  const key = noteKey(note);
  if (note.folded && unfold) {
    if (!unfolded?.has(key)) {
      return (
        <button
          type="button"
          className={`note-folded${file ? " file" : ""}`}
          title="Show the whole comment"
          aria-label={`Show ${note.author ? `${note.author}'s comment` : "the note"}: ${note.folded}`}
          data-note={key}
          onClick={() => unfold(key, true)}
        >
          <span className="note-folded-caret">▸</span>
          {note.author ? <strong>{note.author}</strong> : null}
          <span className="note-folded-text">{note.text.split("\n")[0]}</span>
          <span className="pr-tag">{note.folded}</span>
        </button>
      );
    }
  }
  const drawn = renderNote?.(note) ?? (isCardNote(note, actions) ? <NoteCard note={note} actions={actions} onAnswer={onAnswer} file={file} /> : undefined);
  if (drawn !== undefined) {
    return note.folded && unfold ? (
      <div className="note-unfolded">
        {drawn}
        <button type="button" className="gen-button borderless note-fold" onClick={() => unfold(key, false)}>
          Fold
        </button>
      </div>
    ) : (
      <>{drawn}</>
    );
  }
  return (
    <div className={`line-note ${file ? "file" : ""} ${note.tone ?? ""}`} role="note">
      {note.text}
    </div>
  );
}

/** The notes under a line, found by the numbers it has on each side. */
function LineNotes({ line }: { line?: DiffLine }) {
  const { byLine: notes, actions, onAnswer, compose, hidden, opened } = useContext(Notes);
  if (!line) return null;
  const at = spotOf(line);
  const writing = compose?.at && at && compose.at.line === at.line && compose.at.side === at.side ? compose.at : null;
  // A context line has both numbers, and a note about it may be counted in either file.
  const all = notesOn(line, notes);
  // Hidden, a line shows its notes only once its dot opened them.
  const found = hidden ? all.filter((note) => opened?.has(spotKey(note.path, note.side, note.line))) : all;
  return (
    <>
      {found.map((note, i) => (
        <Note key={note.id ?? i} note={note} actions={actions} onAnswer={onAnswer} />
      ))}
      {writing && compose ? (
        <NoteComposer
          line={writing.line}
          actions={compose.actions}
          onSubmit={(text, action) => compose.submit(writing, text, action)}
          onCancel={compose.cancel}
        />
      ) : null}
    </>
  );
}

/** Page Up and Down, Space and Shift+Space, Home and End, as a scrolled box takes them; null for any other key,
 * with a modifier, or from a control that has its own use for it. */
export function pageScroll(event: KeyboardEvent, box: HTMLElement | null): (() => void) | null {
  if (!box || event.altKey || event.metaKey || event.ctrlKey) return null;
  const from = event.target instanceof HTMLElement ? event.target : null;
  if (from?.closest("button, input, textarea, select, a, [contenteditable]")) return null;
  // A page less a line or two, so the last thing read stays on screen.
  const pageBy = Math.max(box.clientHeight - 40, 40);
  const by: Record<string, number | "top" | "bottom"> = {
    PageDown: pageBy,
    PageUp: -pageBy,
    " ": event.shiftKey ? -pageBy : pageBy,
    Home: "top",
    End: "bottom",
  };
  const move = by[event.key];
  if (move === undefined || (event.shiftKey && event.key !== " ")) return null;
  return () => {
    if (move === "top") box.scrollTop = 0;
    else if (move === "bottom") box.scrollTop = box.scrollHeight;
    else box.scrollTop += move;
  };
}

/** What `git diff` prints: one column, a marker per line, both numbers. */
function Unified({ hunk }: { hunk: Hunk }) {
  return (
    <>
      {hunk.lines.map((line, j) => (
        <Fragment key={j}>
          <div className={`line ${line.kind}`}>
            <span className="no" data-no={line.oldNo ?? ""} />
            <span className="no" data-no={line.newNo ?? ""} />
            {/* No + or -: the tint says it. The column stays as the room the comment button sits in. */}
            <span className="mark" />
            <span className="text">
              <AddNote line={line} />
              <NoteDot line={line} />
              <Code line={line} side={line.kind === "del" ? "old" : "new"} />
            </span>
          </div>
          <LineNotes line={line} />
        </Fragment>
      ))}
    </>
  );
}

/**
 * A line of code, coloured the way an editor colours it, with the run that
 * differs from `other` picked out on top of that.
 */
const Code = memo(function Code({
  line,
  other,
  side,
}: {
  line: DiffLine;
  other?: DiffLine;
  side: "old" | "new";
}) {
  const coloured = useContext(Coloured);
  const change =
    other === undefined ? undefined : changedRange(line.text, other.text);
  const tokens = coloured?.[side].get(line);
  const spans = tokens ? toSpans(tokens, change) : paint(line.text, change);

  return <Spans spans={spans} />;
});

/** One half of a row. No line at all is the gap opposite an edit. */
function Side({
  line,
  other,
  which,
}: {
  line?: DiffLine;
  other?: DiffLine;
  which: "old" | "new";
}) {
  if (!line) return <span className="diff-side gap" />;
  return (
    <span className={`diff-side ${line.kind}`}>
      <span
        className="no"
        data-no={(which === "old" ? line.oldNo : line.newNo) ?? ""}
      />
      <span className="text">
        {/* A context line is on both sides; it takes its comment on the new one. */}
        {which === "new" || line.kind === "del" ? (
          <>
            <AddNote line={line} />
            <NoteDot line={line} />
          </>
        ) : null}
        <Code line={line} other={other} side={which} />
      </span>
    </span>
  );
}

/** What an IDE shows: the old file on the left, the new one on the right. */
function Split({ hunk }: { hunk: Hunk }) {
  const paired = useMemo(() => pairRows(hunk), [hunk]);
  return (
    <>
      {paired.map((row, j) =>
        row.kind === "meta" ? (
          <div key={j} className="line meta">
            <span className="text">{row.left?.text}</span>
          </div>
        ) : (
          <Fragment key={j}>
            <div className="pair">
              <Side
                line={row.left}
                other={row.kind === "change" ? row.right : undefined}
                which="old"
              />
              <Side
                line={row.right}
                other={row.kind === "change" ? row.left : undefined}
                which="new"
              />
            </div>
            {/* A context line is both sides at once; its notes go under it once. */}
            <LineNotes line={row.left} />
            {row.right !== row.left ? <LineNotes line={row.right} /> : null}
          </Fragment>
        ),
      )}
    </>
  );
}

const LAYOUT_KEY = "roer:diff-layout";

function storedLayout(): Layout | null {
  try {
    const stored = localStorage.getItem(LAYOUT_KEY);
    return stored === "split" || stored === "unified" ? stored : null;
  } catch {
    return null;
  }
}

const MARKDOWN_KEY = "roer:diff-markdown";

/** How a Markdown file's change is shown until the viewer picks: rendered, the way it is read. */
function storedMarkdown(): "rendered" | "source" {
  try {
    return localStorage.getItem(MARKDOWN_KEY) === "source" ? "source" : "rendered";
  } catch {
    return "rendered";
  }
}

const TREE_KEY = "roer:diff-tree-hidden";

const NOTES_KEY = "roer:diff-notes-hidden";

function storedNotesHidden(): boolean {
  try {
    return localStorage.getItem(NOTES_KEY) === "1";
  } catch {
    return false;
  }
}

function storedTreeHidden(): boolean {
  try {
    return localStorage.getItem(TREE_KEY) === "1";
  } catch {
    return false;
  }
}

/**
 * A file tree on the left, the selected file's diff on the right, and the
 * arrow keys stepping through the changes themselves.
 *
 * Shared by every slot `DiffBrowserView` can show — the worktree against
 * `HEAD`, or one commit against its parent — each of which is "here is a set
 * of changed files, and here is how to diff one of them", which is
 * everything this component needs to know.
 */
export function DiffPane({
  files,
  error,
  active,
  loadDiff,
  resetKey,
  refreshToken,
  title,
  emptyMessage,
  headerExtra,
  banner,
  "data-testid": testId,
  "aria-label": ariaLabel,
  defaultLayout = "unified",
  notes,
  noteActions,
  onNoteAnswer,
  reveal,
  onAddNote,
  composeActions,
  renderNote,
  loadFile,
  treeTarget,
}: DiffPaneProps) {
  const [selection, setSelection] = useState<Selection | null>(null);
  const [composing, setComposing] = useState<(Spot & { path: string }) | null>(null);
  const [diff, setDiff] = useState<{ path: string; text: string } | null>(null);
  const [diffError, setDiffError] = useState<string | null>(null);
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  // A layout picked by hand is kept, everywhere and across launches; until
  // then each view opens in the layout that suits it.
  const [layout, setLayoutRaw] = useState<Layout>(() => storedLayout() ?? defaultLayout);
  const setLayout = (next: Layout) => {
    setLayoutRaw(next);
    try {
      localStorage.setItem(LAYOUT_KEY, next);
    } catch {
      /* not kept, still shown */
    }
  };

  // Kept like the layout: someone reviewing prose keeps reading it rendered.
  const [markdown, setMarkdownRaw] = useState(storedMarkdown);
  const setMarkdown = (next: "rendered" | "source") => {
    setMarkdownRaw(next);
    try {
      localStorage.setItem(MARKDOWN_KEY, next);
    } catch {
      /* not kept, still shown */
    }
  };

  // Hidden by hand to give the diff the width, everywhere and across launches,
  // like the layout. The arrow keys step through the files all the same.
  const [treeHidden, setTreeHiddenRaw] = useState(storedTreeHidden);
  const setTreeHidden = (next: boolean) => {
    setTreeHiddenRaw(next);
    try {
      if (next) localStorage.setItem(TREE_KEY, "1");
      else localStorage.removeItem(TREE_KEY);
    } catch {
      /* not kept, still shown */
    }
  };

  // Comments switched off by hand stay off, everywhere and across launches, like the tree. Each line with some
  // keeps a dot that shows them; stepping to one, or writing one, shows it too.
  const [notesHidden, setNotesHiddenRaw] = useState(storedNotesHidden);
  const [opened, setOpened] = useState<ReadonlySet<string>>(new Set());
  const setNotesHidden = (next: boolean) => {
    setNotesHiddenRaw(next);
    setOpened(new Set());
    try {
      if (next) localStorage.setItem(NOTES_KEY, "1");
      else localStorage.removeItem(NOTES_KEY);
    } catch {
      /* not kept, still shown */
    }
  };
  const openSpots = useCallback((spots: readonly string[], open?: boolean) => {
    setOpened((current) => {
      const show = open ?? !spots.some((one) => current.has(one));
      const next = new Set(current);
      for (const one of spots) {
        if (show) next.add(one);
        else next.delete(one);
      }
      return next;
    });
  }, []);
  // Folded notes opened by hand.
  const [unfolded, setUnfolded] = useState<ReadonlySet<string>>(new Set());
  const unfold = useCallback((key: string, open: boolean) => {
    setUnfolded((current) => {
      const next = new Set(current);
      if (open) next.add(key);
      else next.delete(key);
      return next;
    });
  }, []);

  const rootRef = useRef<HTMLDivElement>(null);
  const hunkRefs = useRef<(HTMLDivElement | null)[]>([]);
  const rowRefs = useRef<Map<string, HTMLButtonElement | null>>(new Map());
  const diffRef = useRef<HTMLDivElement>(null);
  // A note asked for, from the tree or by stepping through them, until its file's diff is in and the note is on
  // screen; without `key`, the file's first.
  const [toNote, setToNote] = useState<{ path: string; key?: string } | null>(null);
  // The note stepped to last, which the next step goes on from.
  const [atNote, setAtNote] = useState<string | null>(null);

  const tree = useMemo(() => buildTree(files ?? []), [files]);
  const order = useMemo(() => fileOrder(tree), [tree]);
  const visible = useMemo(() => rows(tree, collapsed), [tree, collapsed]);

  const selected: FileChange | undefined = useMemo(
    () => order.find((file) => file.path === selection?.path),
    [order, selection],
  );

  // A reload keeps the selection if the file is still changed — a poll
  // catching up with an edit should not knock you off what you were reading.
  // A different `resetKey` — a different commit, a different branch — means
  // even a same-named file is a different change, so that always jumps back
  // to the first one.
  const resetRef = useRef(resetKey);
  useEffect(() => {
    const hard = resetRef.current !== resetKey;
    resetRef.current = resetKey;
    setSelection((current) => {
      if (!hard && current && order.some((file) => file.path === current.path))
        return current;
      const first = order[0];
      return first ? { path: first.path, at: 0 } : null;
    });
    if (hard) setCollapsed(new Set());
    // `order` is left out: it is a fresh array every render, and it changes
    // in lockstep with `files` anyway.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [files, resetKey]);

  // Declared after the reset above, so on mount a reveal wins over the
  // default of the first file.
  useEffect(() => {
    if (!reveal) return;
    select({ path: reveal.path, at: { line: reveal.line, side: reveal.side ?? "new" } });
    if (reveal.note) {
      setToNote({ path: reveal.path, key: reveal.note });
      setAtNote(reveal.note);
      openSpots([spotKey(reveal.path, reveal.side, reveal.line), spotKey(reveal.path, undefined, undefined)], true);
      setUnfolded((current) => new Set(current).add(reveal.note!));
    }
    // Keyed on `seq` alone: pointing at the same line again is still a request.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reveal?.seq]);

  const path = selected?.path;
  const untracked = selected ? isUntracked(selected) : false;

  useEffect(() => {
    if (!path) {
      setDiff(null);
      return;
    }
    let cancelled = false;

    void loadDiff(path, untracked)
      .then((text) => {
        if (cancelled) return;
        setDiff({ path, text });
        setDiffError(null);
      })
      .catch((cause: unknown) => {
        if (cancelled) return;
        setDiff(null);
        setDiffError(String(cause));
      });

    return () => {
      cancelled = true;
    };
  }, [path, untracked, loadDiff, resetKey, refreshToken]);

  const parsed = useMemo(
    () => (diff && diff.path === path ? parseDiff(diff.text) : null),
    [diff, path],
  );

  const lang = useMemo(() => (path ? langFor(path) : undefined), [path]);
  const picture = !!loadFile && !!path && isImage(path);
  const rendered = !!loadFile && lang === "markdown" && markdown === "rendered";

  const [grammars, setGrammars] = useState(0);
  useEffect(() => {
    if (!lang || ready(lang)) return;
    let live = true;
    void loadLang(lang).then(() => {
      if (live) setGrammars((n) => n + 1);
    });
    return () => {
      live = false;
    };
  }, [lang]);

  const coloured = useMemo(
    () =>
      parsed && lang && ready(lang) ? highlight(parsed.hunks, lang) : null,
    [parsed, lang, grammars],
  );

  const [fileNotes, lineNotes] = useMemo(() => {
    // The lines this diff draws, keyed the way `LineNotes` looks them up.
    // Until it has loaded nothing is known, and every note waits for it.
    let drawn: Set<string> | null = null;
    if (parsed) {
      drawn = new Set();
      for (const hunk of parsed.hunks) {
        for (const line of hunk.lines) {
          if (line.kind !== "add" && line.oldNo !== undefined) drawn.add(`old:${line.oldNo}`);
          if (line.newNo !== undefined) drawn.add(`new:${line.newNo}`);
        }
      }
    }
    const byLine = new Map<string, DiffNote[]>();
    const heading: DiffNote[] = [];
    for (const note of notes ?? []) {
      if (note.path !== path) continue;
      if (note.line === undefined) {
        heading.push(note);
        continue;
      }
      const key = `${note.side ?? "new"}:${note.line}`;
      // A note on a line this diff does not show heads the file, naming its
      // line, rather than vanishing.
      if (drawn && !drawn.has(key)) {
        const { line, ...rest } = note;
        heading.push({ ...rest, tag: note.tag ?? (note.side === "old" ? `removed line ${line}` : `line ${line}`) });
        continue;
      }
      byLine.set(key, [...(byLine.get(key) ?? []), note]);
    }
    return [heading, byLine] as const;
  }, [notes, path, parsed]);

  // How many notes each file has, for the tree to show where they are.
  const notesPerFile = useMemo(() => {
    const counts = new Map<string, number>();
    for (const note of notes ?? []) counts.set(note.path, (counts.get(note.path) ?? 0) + 1);
    return counts;
  }, [notes]);

  // The file at its first note: one heading the file comes first, then the lowest line.
  const selectFirstNote = (file: string) => {
    const own = (notes ?? []).filter((note) => note.path === file);
    const lined = own.filter((note) => note.line !== undefined);
    const first = own.length > lined.length ? undefined : lined.reduce((a, b) => (b.line! < a.line! ? b : a), lined[0]);
    select({ path: file, at: first ? { line: first.line!, side: first.side ?? "new" } : 0 });
    setToNote({ path: file });
    setAtNote(first ? noteKey(first) : null);
  };

  const noteContext = useMemo(
    () => ({
      byLine: lineNotes,
      actions: noteActions,
      onAnswer: onNoteAnswer,
      compose:
        onAddNote && path
          ? {
              at: composing?.path === path ? composing : null,
              open: (at: Spot) => setComposing({ ...at, path }),
              submit: (at: Spot, text: string, action?: string) => {
                setComposing(null);
                // Written while the comments are hidden, it shows all the same.
                openSpots([spotKey(path, at.side, at.line)], true);
                onAddNote({ path, ...at, text, ...(action ? { action } : {}) });
              },
              cancel: () => setComposing(null),
              actions: composeActions,
            }
          : undefined,
      hidden: notesHidden,
      opened,
      toggle: openSpots,
      unfolded,
      unfold,
      renderNote,
    }),
    [lineNotes, noteActions, onNoteAnswer, onAddNote, path, composing, composeActions, notesHidden, opened, openSpots, unfolded, unfold, renderNote],
  );

  const index = useMemo(() => {
    const count = parsed?.hunks.length ?? 0;
    if (count === 0) return 0;
    const at = selection?.at ?? 0;
    if (at === "last") return count - 1;
    if (typeof at === "object") {
      const no = (line: DiffLine) => (at.side === "old" ? line.oldNo : line.newNo);
      const found = parsed!.hunks.findIndex((hunk) => hunk.lines.some((line) => no(line) === at.line));
      return Math.max(found, 0);
    }
    return Math.min(at, count - 1);
  }, [parsed, selection]);

  const select = useCallback((next: Selection) => {
    setSelection(next);
    setCollapsed((current) => {
      const hidden = ancestors(next.path).filter((dir) => current.has(dir));
      if (hidden.length === 0) return current;
      const open = new Set(current);
      for (const dir of hidden) open.delete(dir);
      return open;
    });
  }, []);

  const stepFile = useCallback(
    (delta: 1 | -1, at: number | "last") => {
      if (order.length === 0) return;
      const from = order.findIndex((file) => file.path === selection?.path);
      const next = order[from < 0 ? 0 : from + delta];
      if (next) select({ path: next.path, at });
    },
    [order, select, selection],
  );

  const stepHunk = useCallback(
    (delta: 1 | -1) => {
      if (!selection) {
        stepFile(1, 0);
        return;
      }
      if (!parsed) return;
      const next = index + delta;
      if (next >= 0 && next < parsed.hunks.length) {
        setSelection({ path: selection.path, at: next });
        return;
      }
      stepFile(delta, delta === 1 ? 0 : "last");
    },
    [index, parsed, selection, stepFile],
  );

  // Every note in the order the tree lists their files: in each, the ones heading it first, then by line.
  const noteOrder = useMemo(() => {
    const rank = new Map(order.map((file, i) => [file.path, i]));
    return (notes ?? [])
      .filter((note) => rank.has(note.path))
      .sort((a, b) => rank.get(a.path)! - rank.get(b.path)! || (a.line ?? 0) - (b.line ?? 0));
  }, [notes, order]);
  // Where in them the view is: the one stepped to last, while the file on screen is still its own. Moved to another
  // file by the arrows, the tree or a click, the view is between comments again, and counts them all.
  const stepped = atNote === null ? -1 : noteOrder.findIndex((note) => noteKey(note) === atNote);
  const noteAt = stepped >= 0 && noteOrder[stepped].path === selection?.path ? stepped : -1;

  // The next or the previous note, round from the last to the first: its file, the change it is on, and the note
  // itself on screen. Between comments, the first one after the change on screen, or the last one before it.
  const stepNote = useCallback(
    (delta: 1 | -1) => {
      if (noteOrder.length === 0) return;
      let to = noteAt < 0 ? -1 : (noteAt + delta + noteOrder.length) % noteOrder.length;
      if (to < 0) {
        const rank = new Map(order.map((file, i) => [file.path, i]));
        const here = rank.get(selection?.path ?? "") ?? -1;
        // The change on screen, by the first line it numbers; a file whose diff is not in yet, from its top.
        const hunk = selection?.path === path ? parsed?.hunks[index] : undefined;
        const from = hunk?.lines.find((line) => line.newNo !== undefined)?.newNo ?? 0;
        const after = (note: DiffNote) => {
          const there = rank.get(note.path)!;
          return there > here || (there === here && (note.line ?? 0) >= from);
        };
        to = delta === 1 ? noteOrder.findIndex(after) : noteOrder.map((note) => !after(note)).lastIndexOf(true);
        if (to < 0) to = delta === 1 ? 0 : noteOrder.length - 1;
      }
      const next = noteOrder[to];
      const key = noteKey(next);
      // Stepped to while the comments are hidden, it shows; so does a folded one.
      openSpots([spotKey(next.path, next.side, next.line), spotKey(next.path, undefined, undefined)], true);
      if (next.folded) unfold(key, true);
      setAtNote(key);
      select({ path: next.path, at: next.line === undefined ? 0 : { line: next.line, side: next.side ?? "new" } });
      setToNote({ path: next.path, key });
    },
    [noteOrder, noteAt, order, selection, path, parsed, index, select, openSpots, unfold],
  );

  const onKeyDown = (event: KeyboardEvent) => {
    // Before the plain arrows, which the comment keys hold a modifier with.
    const comment = isNextComment(event.nativeEvent) ? 1 : isPrevComment(event.nativeEvent) ? -1 : 0;
    if (comment !== 0) {
      if (noteOrder.length === 0) return;
      event.preventDefault();
      stepNote(comment);
      return;
    }
    // The page keys scroll the diff, as they scroll a file: the panel has the keyboard, not the box that scrolls,
    // so the browser would not. Not from a button or a field, where Space and the rest are theirs.
    const page = pageScroll(event, diffRef.current);
    if (page) {
      event.preventDefault();
      page();
      return;
    }
    const step: Record<string, () => void> = {
      ArrowDown: () => stepHunk(1),
      ArrowUp: () => stepHunk(-1),
      ArrowRight: () => stepFile(1, 0),
      ArrowLeft: () => stepFile(-1, 0),
    };
    const move = step[event.key];
    if (!move) return;
    event.preventDefault();
    move();
  };

  useEffect(() => {
    if (active) rootRef.current?.focus();
  }, [active]);

  useEffect(() => {
    hunkRefs.current[index]?.scrollIntoView?.({ block: "nearest" });
  }, [index, diff, reveal?.seq]);

  // After the hunk above, so the note wins: the one asked for, or the first the diff draws.
  useEffect(() => {
    if (toNote === null || toNote.path !== path || !parsed) return;
    const notes = [...(diffRef.current?.querySelectorAll<HTMLElement>('[role="note"]') ?? [])];
    const found = notes.find((note) => note.dataset.note === toNote.key) ?? notes[0];
    found?.scrollIntoView?.({ block: "center" });
    // A thread stepped to takes the keyboard, so R replies to it; the diff gets it back on a click or Escape.
    found?.closest<HTMLElement>(".thread")?.focus({ preventScroll: true });
    setToNote(null);
  }, [toNote, path, parsed]);

  useEffect(() => {
    if (selection)
      rowRefs.current
        .get(selection.path)
        ?.scrollIntoView?.({ block: "nearest" });
  }, [selection]);

  const toggle = (dir: string) =>
    setCollapsed((current) => {
      const next = new Set(current);
      if (!next.delete(dir)) next.add(dir);
      return next;
    });

  const count = files?.length ?? 0;

  // The files, beside the diff or in the window's left column when the tab lends them it.
  const treeList = (
    <ul className="tree" aria-label="Changed files">
      {visible.map((row) => {
        const isSelected =
          row.kind === "file" && row.path === selection?.path;
        const indent = { paddingLeft: `${6 + row.depth * 12}px` };
        return (
          <li key={`${row.kind}:${row.path}`} className={row.kind === "file" ? "tree-file" : undefined}>
            {row.kind === "dir" ? (
              <button
                type="button"
                className="tree-row dir"
                style={indent}
                onClick={() => toggle(row.path)}
                aria-expanded={!collapsed.has(row.path)}
              >
                <span className="caret">
                  {collapsed.has(row.path) ? "▸" : "▾"}
                </span>
                <span className="name">{row.name}</span>
                <span className="muted">{row.count}</span>
              </button>
            ) : (
              <button
                type="button"
                ref={(node) => {
                  rowRefs.current.set(row.path, node);
                }}
                className={
                  isSelected ? "tree-row file selected" : "tree-row file"
                }
                style={indent}
                aria-current={isSelected ? "true" : undefined}
                onClick={() => select({ path: row.path, at: 0 })}
              >
                <span
                  className={
                    isStaged(row.file) ? "letter staged" : "letter"
                  }
                >
                  {statusLetter(row.file)}
                </span>
                <span className="name">{row.name}</span>
                {row.file.binary && <span className="muted">bin</span>}
                {row.file.counted && (
                  <span className="counts">
                    <span className="plus">+{row.file.added}</span>
                    <span className="minus">−{row.file.deleted}</span>
                  </span>
                )}
              </button>
            )}
            {/* Beside the file's button rather than in it, so it can be focused and pressed on its own. */}
            {row.kind === "file" && notesPerFile.has(row.path) ? (
              <button
                type="button"
                className="note-count"
                title="Go to the first note on this file"
                aria-label={`Go to the first of ${plural(notesPerFile.get(row.path) ?? 0, "note", "notes")} on ${row.name}`}
                onClick={() => selectFirstNote(row.path)}
              >
                {notesPerFile.get(row.path)}
              </button>
            ) : null}
          </li>
        );
      })}
    </ul>
  );

  return (
    <div
      className="changes"
      data-testid={testId ?? "changes"}
      ref={rootRef}
      tabIndex={0}
      onKeyDown={onKeyDown}
      aria-label={ariaLabel ?? "Diff"}
    >
      {/* Inside the pane in React's tree, wherever it is drawn: its keys still reach the pane's. */}
      {treeTarget
        ? createPortal(
            <div className="side-files">
              {count > 0 ? treeList : <p className="muted pad">{error ?? (files ? emptyMessage : "Loading changes…")}</p>}
            </div>,
            treeTarget,
          )
        : null}
      <header className="changes-head">
        {treeTarget ? null : (
          <button
            type="button"
            className="tree-toggle"
            aria-label={treeHidden ? "Show files" : "Hide files"}
            title={treeHidden ? "Show the changed files" : "Hide the changed files"}
            aria-pressed={!treeHidden}
            onClick={() => setTreeHidden(!treeHidden)}
          >
            {treeHidden ? <PanelLeftOpen size={14} /> : <PanelLeftClose size={14} />}
          </button>
        )}
        <strong className="changes-title">{title}</strong>
        {files ? (
          <>
            <span className="muted">
              {plural(count, "file", "files")} changed
            </span>
            <span className="muted keys">↑↓ change · ←→ file{noteOrder.length > 0 ? ` · ${shortcutLabel.prevComment()} ${shortcutLabel.nextComment()} comment` : ""}</span>
          </>
        ) : null}
        {noteOrder.length > 0 ? (
          <div className="seg note-steps" role="group" aria-label="Comments">
            <button type="button" aria-label="Previous comment" title={`Previous comment (${shortcutLabel.prevComment()})`} onClick={() => stepNote(-1)}>
              ‹
            </button>
            <span className="muted">
              {noteAt < 0 ? plural(noteOrder.length, "comment", "comments") : `${noteAt + 1} of ${noteOrder.length}`}
            </span>
            <button type="button" aria-label="Next comment" title={`Next comment (${shortcutLabel.nextComment()})`} onClick={() => stepNote(1)}>
              ›
            </button>
            <button
              type="button"
              className={notesHidden ? "on" : undefined}
              aria-pressed={notesHidden}
              aria-label={notesHidden ? "Show comments" : "Hide comments"}
              title={
                notesHidden
                  ? "Show every comment under its line"
                  : "Hide the comments: a dot in the gutter marks each line that has some, and shows them"
              }
              onClick={() => setNotesHidden(!notesHidden)}
            >
              {notesHidden ? "Show" : "Hide"}
            </button>
          </div>
        ) : null}
        <div className="seg" role="group" aria-label="Diff layout">
          <button
            type="button"
            className={layout === "split" ? "on" : undefined}
            aria-pressed={layout === "split"}
            title="Side by side, the way an IDE shows a diff"
            onClick={() => setLayout("split")}
          >
            Side by side
          </button>
          <button
            type="button"
            className={layout === "unified" ? "on" : undefined}
            aria-pressed={layout === "unified"}
            title="One column with + and −, the way a terminal shows a diff"
            onClick={() => setLayout("unified")}
          >
            Unified
          </button>
        </div>
        {headerExtra}
      </header>
      {banner}

      {error ? <p className="error">{error}</p> : null}

      {files && count === 0 ? (
        <p className="muted pad">{emptyMessage}</p>
      ) : null}

      {!files && !error ? <p className="muted pad">Loading changes…</p> : null}

      {count > 0 ? (
        <div className="changes-body">
          {treeHidden || treeTarget ? null : treeList}

          <div className="diff" aria-label="Diff" ref={diffRef}>
            {selected ? (
              <div className="diff-head">
                <span className="kind">{changeKind(selected)}</span>
                <strong className="path">{selected.path}</strong>
                {selected.renamedFrom ? (
                  <span className="muted">
                    renamed from {selected.renamedFrom}
                  </span>
                ) : null}
                {loadFile && lang === "markdown" ? (
                  <div className="seg" role="group" aria-label="Markdown view">
                    <button
                      type="button"
                      className={markdown === "rendered" ? "on" : undefined}
                      aria-pressed={markdown === "rendered"}
                      title="Both versions rendered, what was taken out in red and what came in in green"
                      onClick={() => setMarkdown("rendered")}
                    >
                      Rendered
                    </button>
                    <button
                      type="button"
                      className={markdown === "source" ? "on" : undefined}
                      aria-pressed={markdown === "source"}
                      title="The Markdown source, line by line, where lines take comments"
                      onClick={() => setMarkdown("source")}
                    >
                      Source
                    </button>
                  </div>
                ) : null}
                {parsed && parsed.hunks.length > 0 && !rendered && !picture ? (
                  <span className="muted at">
                    change {index + 1} of {parsed.hunks.length}
                  </span>
                ) : null}
              </div>
            ) : null}

            {diffError ? <p className="error">{diffError}</p> : null}

            {selected && !diffError && diff?.path !== selected.path ? (
              <p className="muted pad">Loading diff…</p>
            ) : null}

            {selected && picture && loadFile ? (
              <ImageDiff path={selected.path} oldPath={selected.renamedFrom ?? selected.path} load={loadFile} />
            ) : null}

            {parsed?.binary && !picture ? (
              <p className="muted pad">Binary file — nothing to show.</p>
            ) : null}

            {selected && rendered && loadFile ? (
              <>
                {lineNotes.size > 0 ? (
                  <p className="notice">
                    Comments sit on lines of the source.{" "}
                    <button type="button" className="link" onClick={() => setMarkdown("source")}>
                      Show the source
                    </button>
                  </p>
                ) : null}
                <MarkdownDiff path={selected.path} oldPath={selected.renamedFrom ?? selected.path} load={loadFile} />
              </>
            ) : null}

            {parsed && !parsed.binary && parsed.hunks.length === 0 && !rendered && !picture ? (
              <p className="muted pad">
                No textual change — a mode or an empty file.
              </p>
            ) : null}

            <Notes.Provider value={noteContext}>
              {notesHidden && path && fileNotes.length > 0 ? (
                <button
                  type="button"
                  className="note-folded file"
                  aria-expanded={opened.has(spotKey(path, undefined, undefined))}
                  onClick={() => openSpots([spotKey(path, undefined, undefined)])}
                >
                  <span className="note-folded-caret">{opened.has(spotKey(path, undefined, undefined)) ? "▾" : "▸"}</span>
                  {plural(fileNotes.length, "comment", "comments")} on this file
                </button>
              ) : null}
              {(notesHidden && !(path && opened.has(spotKey(path, undefined, undefined))) ? [] : fileNotes).map((note, i) => (
                <Note key={note.id ?? i} note={note} actions={noteActions} onAnswer={onNoteAnswer} file />
              ))}

              <Coloured.Provider value={coloured}>
                {(rendered || picture ? [] : parsed?.hunks ?? []).map((hunk, i) => (
                  <div
                    key={`${selected?.path}:${i}`}
                    ref={(node) => {
                      hunkRefs.current[i] = node;
                    }}
                    className={i === index ? "hunk current" : "hunk"}
                  >
                    <div className="hunk-head">{hunk.header}</div>
                    {layout === "split" ? (
                      <Split hunk={hunk} />
                    ) : (
                      <Unified hunk={hunk} />
                    )}
                  </div>
                ))}
              </Coloured.Provider>
            </Notes.Provider>

            {parsed?.truncated ? (
              <p className="muted pad">
                The rest of this diff is too large to show.
              </p>
            ) : null}
          </div>
        </div>
      ) : null}
    </div>
  );
}
