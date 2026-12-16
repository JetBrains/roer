import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  allThreads,
  baseName,
  buildTree,
  fileOrder,
  newThreadId,
  gitBranches,
  gitCurrentBranch,
  gitRoot,
  resolveDir,
  startThread,
  ThreadCards,
  useActivateTab,
  useChangesReveal,
  useClaimSessions,
  useCommentsOn,
  useOpenFile,
  useSessions,
  useShowSession,
  useSideColumn,
  useStartSession,
  useThreadSender,
  useThreads,
  type FileChange,
  type Session,
  type Thread,
} from "roer";
import { Button, EmptyState } from "roer/ui";

import { DiffBrowserView, type WrittenComment } from "./DiffBrowserView";
import {
  acceptRest,
  anchorOf,
  canAsk,
  decisionText,
  localReviewPrompt,
  ready,
  storedBase,
  undecided,
  holderOf,
  updateRoles,
  useBranchComments,
  useReviewRoles,
} from "./local";
import { SendComments } from "./SendComments";
import { ReviewView } from "./ReviewView";
import { agentTitle, deliver, sendTargets, targetName, type Target } from "./targets";

/** What the tab shows: the branch, all of it and then step by step, or its pull request. */
export type Scope = "branch" | "pr";

const SCOPES: { scope: Scope; label: string; title: string }[] = [
  {
    scope: "branch",
    label: "Branch",
    title: "Everything since the branch left its base, then what is not committed and each commit on its own",
  },
  { scope: "pr", label: "Pull request", title: "The pull request as GitHub has it, with its review threads, or the form that opens one" },
];

export interface ChangesViewProps {
  session: Session | null;
  active: boolean;
  /** A prompt went to the session; show it. */
  onSent?: () => void;
  /** How many comments still wait on a decision. */
  onOpenCount?: (count: number) => void;
}

/**
 * The branch's work in one tab, at whichever stage it is: the whole branch,
 * then its uncommitted edits and commits stepped through one at a time, all
 * taking comments on their lines; or the pull request with its review
 * threads, from opening it to merging it. Each view stays mounted while the
 * other is shown, so coming back finds it where it was. Comments left on any
 * step are one list, sent with one button.
 *
 * All three show one branch, picked in the bar above them: the one checked
 * out in the session until another is picked, and again after a session
 * switch. Another branch is its commits alone; what is not committed is the
 * checked-out one's.
 */
export function ChangesView({ session, active, onSent, onOpenCount }: ChangesViewProps) {
  const [scope, setScope] = useState<Scope>("branch");
  const [where, setWhere] = useState<{ root: string; branch: string | null; branches: string[] } | null>(null);
  /** The session `where` was read for: until it is this one's, the branch view waits behind a loading screen
   * rather than drawing the last session's branch with this one's folder, then starting over. */
  const [whereFor, setWhereFor] = useState<string | null>(null);
  /** Picked by hand; null follows the branch checked out in the session. */
  const [picked, setPicked] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [said, setSaid] = useState<string | null>(null);
  /** Where Branch puts its own controls, so the tab has one bar rather than two. */
  const [slot, setSlot] = useState<HTMLDivElement | null>(null);
  // The branch's files in the window's left column, while this tab has the keyboard and the column is lent.
  const sideFiles = useSideColumn("Files", scope === "branch" && !!session);
  const checkedOut = where?.branch ?? null;
  const branch = picked ?? checkedOut;
  // The branch picked when it is not the checked-out one: the views read it from git rather than the worktree.
  const elsewhere = picked !== null && picked !== checkedOut ? picked : undefined;
  const [comments, update] = useBranchComments(where?.root ?? null, branch);

  // The repository and branch the comments are kept under, the same key the review view and the agent's tool use.
  const cwd = session?.cwd;
  const pane = session?.pane;
  const sessionBranch = session?.branch;
  // Looked up again when the session's repository changes (a `cd` into another one) and when the tab comes up,
  // so comments are never kept or sent under the repository it was in before.
  const sessionRoot = session?.root;
  const sessionKey = `${cwd ?? ""}\0${pane ?? ""}`;
  const resolving = whereFor !== sessionKey;
  useEffect(() => {
    let gone = false;
    const settle = (found: typeof where) => {
      if (gone) return;
      setWhere(found);
      setWhereFor(sessionKey);
    };
    void resolveDir(cwd, pane)
      .then(async (dir) => {
        const root = await gitRoot(dir);
        if (!root) return settle(null);
        const [current, branches] = await Promise.all([
          gitCurrentBranch(root).catch(() => null),
          gitBranches(root).catch(() => [] as string[]),
        ]);
        settle({ root, branch: current || null, branches });
      })
      .catch(() => settle(null));
    return () => {
      gone = true;
    };
  }, [cwd, pane, sessionKey, sessionBranch, sessionRoot, active]);

  // Another session, or another repository, starts again from its own branch.
  const root = where?.root;
  useEffect(() => setPicked(null), [cwd, pane, root]);
  // What the Branch view last drew in whole. Until it has for this session and branch, one loading screen stays
  // up, rather than the bar, the files and the diff each popping in as they are read.
  const viewKey = `${sessionKey}\0${root ?? ""}\0${branch ?? ""}`;
  const [readyFor, setReadyFor] = useState<string | null>(null);
  const covered = resolving || readyFor !== viewKey;

  const agent = agentTitle(session?.agent);
  const startSession = useStartSession();
  const sessions = useSessions();
  const showSession = useShowSession();
  const activateTab = useActivateTab();
  const openFile = useOpenFile();
  const roles = useReviewRoles(where?.root ?? null, branch, sessions);
  const targets = sendTargets(roles, session, sessions);

  // With comments on (Settings), what is sent goes on as threads: each on its line, with the agent's answer under
  // it. Switched off, a comment is done with once it is sent, as before there were threads.
  const threadsOn = useCommentsOn();
  const sender = useThreadSender({ stage: session, sessions });
  const threadRoot = threadsOn ? (where?.root ?? null) : null;
  // The branch's threads: on the checkout's own files, or, for a branch not checked out, on that branch read from git.
  // Not a file tab's: those belong to the revision they were written on (their blob), and only the file tab can move
  // them from there to what is on screen.
  const threads = useThreads(
    (t) => {
      const a = t.anchors[0];
      return !!threadRoot && !t.view && t.root === threadRoot && a?.kind === "line" && !a.blob && (a.branch ?? undefined) === elsewhere;
    },
    [threadRoot, elsewhere],
  );
  useClaimSessions(threads, sessions);

  // A thread Needs you asked for: on the branch it was left on, the Branch view, at the thread.
  const asked = useChangesReveal();
  const askedSeq = useRef<number | null>(null);
  useEffect(() => {
    if (!asked || askedSeq.current === asked.seq || !where) return;
    const thread = allThreads().find((one) => one.id === asked.id);
    const a = thread?.anchors[0];
    if (!thread || a?.kind !== "line" || thread.root !== where.root) return;
    askedSeq.current = asked.seq;
    setPicked(a.branch && a.branch !== where.branch ? a.branch : null);
    setScope("branch");
    setShowComment((last) => ({ id: thread.id, seq: (last?.seq ?? 0) + 1 }));
  }, [asked, where]);
  const ask = useCallback(
    (comment: WrittenComment) => {
      if (!where) return;
      sender.start({ root: where.root, anchors: [anchorOf({ id: "", ...comment }, elsewhere)], text: comment.text, intent: "ask" });
    },
    [where, elsewhere, sender],
  );
  const renderThread = (thread: Thread, outdated: boolean) => (
    <ThreadCards
      threads={[thread]}
      sender={sender}
      seeing={active && scope === "branch"}
      onOpenFile={where ? (path) => openFile(where.root, path) : undefined}
      name={(one) => {
        const a = one.anchors[0];
        return a?.kind === "line" ? `${a.side === "old" ? "removed line" : "line"} ${a.line}` : "the comment";
      }}
      tagFor={() => (outdated ? "outdated" : undefined)}
    />
  );

  // The first comment still to decide, shown on the Branch view: on the branch as a whole before those on a commit,
  // and in the order its tree lists the files, top line first.
  const [showComment, setShowComment] = useState<{ id: string; seq: number } | undefined>(undefined);
  const showOpen = () => {
    const open = undecided(comments);
    // Only the paths matter to the order, so only they are given.
    const order = fileOrder(buildTree(open.map((c) => ({ path: c.path }) as FileChange))).map((file) => file.path);
    const [first] = open.sort(
      (a, b) => Number(!!a.commit) - Number(!!b.commit) || order.indexOf(a.path) - order.indexOf(b.path) || a.line - b.line,
    );
    if (!first) return;
    setScope("branch");
    setShowComment((last) => ({ id: first.id, seq: (last?.seq ?? 0) + 1 }));
  };

  const send = async (target: Target) => {
    const sent = ready(comments);
    if (!where || sent.length === 0) return;
    setSending(true);
    setSaid(null);
    // Each goes on as a thread with the session it is sent to, waiting for its answer: the person's own as what to
    // do, an agent's with their decision as their reply. Named in the prompt by ids given now, and kept only once it
    // is typed in: a window closed meanwhile leaves no thread waiting for a prompt that never went.
    const ids = new Map(threadsOn ? sent.map((c) => [c.id, newThreadId()] as const) : []);
    const root = where.root;
    try {
      const prompt = localReviewPrompt(storedBase(root, branch) ?? "", sent, threadsOn ? ids : undefined);
      await deliver(target, prompt, { session, root, branch });
      for (const c of sent) {
        const id = ids.get(c.id);
        if (!id) continue;
        startThread({
          id,
          root,
          anchors: [anchorOf(c, elsewhere)],
          text: c.text,
          ...(c.author ? { author: c.author, replies: [{ author: "You", text: decisionText(c.verdict) }] } : { intent: "change" as const }),
          session: sender.pinned(target.pane),
          awaiting: true,
        });
      }
      // Sent comments leave the review: they go on in their threads, or, without threads, are done with.
      update((current) => current.filter((c) => !sent.some((one) => one.id === c.id)));
      const count = `${sent.length} ${sent.length === 1 ? "comment" : "comments"}`;
      // The tab stays where it is: the answers come back to the threads, and Needs you says when one is in.
      if (threadsOn) {
        setSaid(
          `Sent ${count} to ${targetName(target, session?.pane)}. ${sent.length === 1 ? "Its answer shows" : "Their answers show"} on ${sent.length === 1 ? "its line" : "their lines"}.`,
        );
      } else {
        // Without threads nothing comes back here: where they went comes up, so the agent can be seen taking them on.
        setSaid(`Sent ${count} to ${targetName(target, session?.pane)}.`);
        if (target.pane !== session?.pane) showSession?.(target.pane);
        onSent?.();
      }
    } catch (cause) {
      // Not sent: they stay comments, to send again.
      setSaid(String(cause));
    } finally {
      setSending(false);
    }
  };

  // Nothing to show changes of: the sessions there are to open instead, rather than a view that looks for a
  // repository in no folder and says what git said about that.
  if (!session) {
    return (
      <div className="changes-view">
        <EmptyState
          text="No session on screen"
          detail="Changes shows the branch of the session on screen: its edits, its commits and its pull request."
          footer={
            <div className="changes-pick">
              {sessions.slice(0, 5).map((one) => (
                <Button key={one.pane} onClick={() => showSession?.(one.pane)} disabled={!showSession}>
                  {agentTitle(one.agent)} in {baseName(one.cwd) || one.cwd}
                </Button>
              ))}
              <Button variant="borderless" onClick={() => activateTab("sessions")}>
                {sessions.length > 0 ? "Pick another in Workspace" : "Pick one in Workspace"}
              </Button>
            </div>
          }
        />
      </div>
    );
  }

  return (
    <div className="changes-view">
      <div className="changes-scopes">
        <div className="seg" role="group" aria-label="What to show">
          {SCOPES.map((one) => (
            <button
              key={one.scope}
              type="button"
              className={scope === one.scope ? "on" : undefined}
              aria-pressed={scope === one.scope}
              title={one.title}
              onClick={() => setScope(one.scope)}
            >
              {one.label}
            </button>
          ))}
        </div>
        <select
          className="changes-branch"
          aria-label="Branch"
          title="The branch every view shows"
          value={branch ?? ""}
          disabled={!where}
          onChange={(e) => setPicked(e.target.value === "" || e.target.value === checkedOut ? null : e.target.value)}
        >
          {branch && !where?.branches.includes(branch) ? <option value={branch}>{branch}</option> : null}
          {/* The checked-out one first, under its own heading: the open list says which it is, the closed picker
              stays as short as the name. A detached HEAD is offered as itself, so every view shows the same. */}
          {where && !checkedOut ? (
            <optgroup label="Checked out here">
              <option value="">HEAD (detached)</option>
            </optgroup>
          ) : checkedOut && where?.branches.includes(checkedOut) ? (
            <optgroup label="Checked out here">
              <option value={checkedOut}>{checkedOut}</option>
            </optgroup>
          ) : null}
          <optgroup label="Branches">
            {where?.branches
              .filter((name) => name !== checkedOut)
              .map((name) => (
                <option key={name} value={name}>
                  {name}
                </option>
              ))}
          </optgroup>
        </select>
        {elsewhere ? (
          <span className="muted changes-said" title="Its commits only: what is not committed belongs to the branch checked out">
            not checked out
          </span>
        ) : null}
        <div className="changes-slot" ref={setSlot} hidden={scope !== "branch" || covered} />
        {said ? <span className="muted changes-said">{said}</span> : null}
        {scope !== "branch" ? <span className="review-spacer" /> : null}
        {/* Only once there is something to send or decide on; the agent's name is in the accessible names. */}
        {scope !== "pr" ? (
          <SendComments
            comments={comments}
            targets={targets}
            stagePane={session?.pane}
            disabled={sending}
            onSend={(target) => void send(target)}
            onAcceptRest={() => update(acceptRest)}
            onShowOpen={showOpen}
          />
        ) : null}
      </div>
      <div className="changes-scope" hidden={scope !== "branch"}>
        {covered ? (
          <>
            <EmptyState variant="loading" text="Loading changes…" />
            {sideFiles
              ? createPortal(
                  <div className="side-files">
                    <p className="muted pad">Loading changes…</p>
                  </div>,
                  sideFiles,
                )
              : null}
          </>
        ) : null}
        {resolving ? null : (
        <DiffBrowserView
          // Another repository or branch is another history: started over, rather than leaving the old one's
          // commits on screen (and taking comments on them) until the new one's arrive.
          key={`${root ?? ""}\0${branch ?? ""}`}
          toolbar={slot}
          treeTarget={covered ? null : sideFiles}
          hidden={covered}
          onReady={() => setReadyFor(viewKey)}
          branch={branch ?? (where ? "HEAD" : undefined)}
          cwd={session?.cwd}
          pane={session?.pane}
          active={active && scope === "branch"}
          changed={session?.changed}
          comments={comments}
          onComments={where ? update : undefined}
          threads={threadsOn ? threads : undefined}
          renderThread={threadsOn ? renderThread : undefined}
          onAsk={threadsOn && where ? ask : undefined}
          agent={agent}
          send={session && canAsk(session) ? session.send : undefined}
          startSession={startSession}
          showComment={showComment}
          onReviewAsked={(by) => {
            if (!where) return;
            // The session that asked keeps the decisions: its own work, reviewed by itself or by a new session.
            const asker = canAsk(session) ? holderOf(session?.pane, sessions) : undefined;
            updateRoles(where.root, branch, () => (by === "here" ? { asker, reviewer: asker } : { asker }));
          }}
          onSent={onSent}
          onCommitted={(short) => setSaid(`Committed ${short}.`)}
        />
        )}
      </div>
      <div className="changes-scope" hidden={scope !== "pr"}>
        <ReviewView
          // Started over for the same reason: the old branch's diff and comments must not stay answerable under
          // the new one's name.
          key={`${root ?? ""}\0${branch ?? ""}`}
          session={session}
          branch={elsewhere}
          active={active && scope === "pr"}
          scope="pr"
          // Its own comments are the branch's: asking for them shows the branch.
          onScope={(next) => setScope(next === "pr" ? "pr" : "branch")}
          onSent={onSent}
          onOpenCount={onOpenCount}
        />
      </div>
    </div>
  );
}
