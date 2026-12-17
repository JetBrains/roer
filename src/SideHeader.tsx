import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { workdirOf } from "./lib/checkouts";
import type { SessionInfo } from "./lib/pty";
import { LiveName, needsYou } from "./SessionBrowser";
import { byLiveRank } from "./SessionTree";

/**
 * The heading of the left column while a tab has it (`useSideColumn`), with
 * what waits on the person beside it: the session tree is out of sight then,
 * and a session asking for something must not be. One waiting opens at once;
 * several are listed. Either way the session opens in its terminal, which is
 * where it is answered.
 */
export function SideHeader({
  label,
  sessions,
  waiting,
  onOpen,
}: {
  label: string;
  /** Every live session: what waits on the person waits anywhere. */
  sessions: readonly SessionInfo[];
  waiting: ReadonlySet<string>;
  onOpen: (session: SessionInfo) => void;
}) {
  const asking = byLiveRank(waiting)(sessions.filter((one) => waiting.has(one.pane)));
  const needs = asking.some(needsYou);
  const pill = `${asking.length} ${needs ? "need you" : "waiting"}`;
  const where = (session: SessionInfo) => workdirOf(session).split(/[\\/]/).filter(Boolean).pop();

  return (
    <div className="side-header">
      <h3 className="side-label">{label}</h3>
      {asking.length === 1 ? (
        <button
          type="button"
          className={needs ? "side-waiting needs" : "side-waiting"}
          title={`Open ${asking[0].title || asking[0].session} in ${where(asking[0])}`}
          onClick={() => onOpen(asking[0])}
        >
          {needs ? "1 needs you" : "1 waiting"}
        </button>
      ) : asking.length > 1 ? (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button type="button" className={needs ? "side-waiting needs" : "side-waiting"} aria-label={`${pill}: pick one`}>
              {pill}
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            {asking.map((session) => (
              <DropdownMenuItem key={session.pane} onSelect={() => onOpen(session)}>
                <span className={`tree-dot ${needsYou(session) ? "needs" : "waiting"}`} aria-hidden="true" />
                <LiveName session={session} />
                <span className="muted side-waiting-where">{where(session)}</span>
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      ) : null}
    </div>
  );
}
