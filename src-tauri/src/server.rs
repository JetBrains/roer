//! `roer-server`: the same commands the Tauri app exposes to its webview,
//! served over plain HTTP + one WebSocket, so a browser tab (or a remote
//! machine) can run the frontend without a native window at all.
//!
//! This is deliberately the same shape as Tauri's own IPC: `POST /api/invoke`
//! takes `{ "cmd": "...", "args": { ... } }`, exactly what the frontend's
//! `invoke(cmd, args)` already sends, and returns `{ "ok": true, "value": … }`
//! or `{ "ok": false, "error": "…" }`. The frontend's `invoke` shim
//! (`src/lib/backend.ts`) picks this transport over Tauri's own whenever it
//! is not running inside a Tauri webview — every call site elsewhere in the
//! app is unchanged.
//!
//! Native-only surface has no route here: the OS folder picker
//! (`@tauri-apps/plugin-dialog`) and the native window/menu/focus calls in
//! `handoff.rs` only mean something inside a desktop window. Everything else
//! — the terminal, git, file search, workspaces, projects, GitHub, Claude
//! setup, the Generative UI panel, personal tasks — is routed the same as
//! the desktop app.

use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex as SyncMutex, OnceLock};

use axum::body::Body;
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{Query, State};
use axum::http::{header, HeaderMap, HeaderValue, Request, StatusCode, Uri};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use base64::Engine as _;
use serde::Deserialize;
use serde_json::Value;
use tokio::sync::{mpsc, Mutex};

use crate::assets::Frontend;
use crate::events::{Bus, ServerMsg};
use crate::files::FileIndex;
use crate::pty::{PtyEvent, PtySink};

/// How many not-yet-delivered [`ServerMsg::Channel`] messages a connection
/// can be holding before a PTY's reader thread blocks — backpressure rather
/// than the lossy drop a broadcast channel would give it.
const CHANNEL_BUFFER: usize = 256;

/// The cookie an authorized browser carries on every `/api/*` call after
/// `GET /api/session?token=...` once proved it knew the server's token.
const TOKEN_COOKIE: &str = "roer_token";

struct AppState {
    pty: crate::pty::PtyState,
    files: FileIndex,
    bus: Bus,
    /// The SHA-256 of the token a browser must prove it knows, never the
    /// token itself: with `ROER_SERVER_TOKEN_SHA256` the server is never told
    /// the token at all, and nothing it holds logs anyone in.
    token_digest: Digest,
    /// One entry per open WebSocket, by the connection id the frontend mints
    /// for its socket and sends on every `/api/invoke` call. `Channel`
    /// messages are unicast through here instead of the broadcast `bus`, so
    /// one tab's PTY output is never visible to another tab or to an
    /// arbitrary page that merely carries the auth cookie.
    connections: SyncMutex<HashMap<String, Connection>>,
    next_generation: AtomicU64,
    /// Which connection spawned each live PTY; `pty_write`/`pty_resize`/
    /// `pty_close` from any other connection are refused.
    pty_owners: SyncMutex<HashMap<String, String>>,
    invites: Arc<Invites>,
}

struct Connection {
    /// A tab reconnects under the same id, so an old socket's cleanup must
    /// only remove its own registration, never the one that replaced it.
    generation: u64,
    sender: mpsc::Sender<ServerMsg>,
}

/// 32 bytes of OS randomness, URL-safe so it drops straight into a query
/// string.
fn generate_token() -> String {
    use rand::RngCore;
    let mut bytes = [0u8; 32];
    rand::thread_rng().fill_bytes(&mut bytes);
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes)
}

type Digest = [u8; 32];

fn digest(token: &str) -> Digest {
    use sha2::Digest as _;
    sha2::Sha256::digest(token.as_bytes()).into()
}

/// What a browser's token is checked against.
enum Auth {
    /// The token itself, which the server can print a link with: a fresh
    /// one per start, or `ROER_SERVER_TOKEN`.
    Token(String),
    /// Only its SHA-256, from `ROER_SERVER_TOKEN_SHA256`.
    Digest(Digest),
}

impl Auth {
    fn digest(&self) -> Digest {
        match self {
            Auth::Token(token) => digest(token),
            Auth::Digest(d) => *d,
        }
    }
}

/// Drops into a query string and a cookie unescaped.
fn is_url_safe(token: &str) -> bool {
    token.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

/// `ROER_SERVER_TOKEN` or `ROER_SERVER_TOKEN_SHA256`, if one is set, in
/// place of a fresh token per start: a server that restarts (a container, a
/// systemd unit) then keeps the browsers it already authorized. A token must
/// be at least as hard to guess as a generated one —
/// `openssl rand -base64 32 | tr '+/' '-_' | tr -d '='` makes one. Given
/// only its hash (`shasum -a 256`'s hex), the server never learns it.
fn configured_auth(token: Option<String>, token_sha256: Option<String>) -> Result<Option<Auth>, String> {
    let token = token.filter(|t| !t.is_empty());
    let token_sha256 = token_sha256.filter(|t| !t.is_empty());
    match (token, token_sha256) {
        (None, None) => Ok(None),
        (Some(_), Some(_)) => Err("set ROER_SERVER_TOKEN or ROER_SERVER_TOKEN_SHA256, not both".into()),
        (Some(token), None) => {
            if token.len() < 32 {
                return Err("ROER_SERVER_TOKEN is too short: use at least 32 characters".into());
            }
            if !is_url_safe(&token) {
                return Err("ROER_SERVER_TOKEN may only hold letters, digits, '-' and '_'".into());
            }
            Ok(Some(Auth::Token(token)))
        }
        (None, Some(hex)) => parse_digest(&hex)
            .map(|d| Some(Auth::Digest(d)))
            .ok_or_else(|| "ROER_SERVER_TOKEN_SHA256 must be 64 hex digits, as `shasum -a 256` prints".into()),
    }
}

fn parse_digest(hex: &str) -> Option<Digest> {
    if hex.len() != 64 || !hex.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    let mut out = [0u8; 32];
    for (i, byte) in out.iter_mut().enumerate() {
        *byte = u8::from_str_radix(&hex[2 * i..2 * i + 2], 16).ok()?;
    }
    Some(out)
}

fn carries_token(headers: &HeaderMap, expected: &Digest) -> bool {
    let Some(cookie) = headers.get(header::COOKIE).and_then(|v| v.to_str().ok()) else {
        return false;
    };
    cookie
        .split(';')
        .map(str::trim)
        .filter_map(|kv| kv.strip_prefix(TOKEN_COOKIE).and_then(|v| v.strip_prefix('=')))
        .any(|v| digests_match(&digest(v), expected))
}

/// Compares every byte whatever the first difference, so how long a wrong
/// guess takes says nothing about how much of it was right.
fn digests_match(given: &Digest, expected: &Digest) -> bool {
    given.iter().zip(expected).fold(0u8, |acc, (a, b)| acc | (a ^ b)) == 0
}

/// Browsers send the cookie to every port on a host, so a page served from
/// another local port could otherwise ride it — and a WebSocket upgrade,
/// unlike a JSON `fetch`, gets no CORS check. A request with no `Origin` is
/// not from a browser page at all, so there is no cookie to ride.
fn same_origin(headers: &HeaderMap) -> bool {
    let Some(origin) = headers.get(header::ORIGIN) else { return true };
    let (Ok(origin), Some(host)) = (origin.to_str(), headers.get(header::HOST).and_then(|h| h.to_str().ok())) else {
        return false;
    };
    origin.strip_prefix("http://").or_else(|| origin.strip_prefix("https://")) == Some(host)
}

/// Guards `/api/invoke` and `/api/ws`: everything but `/api/session` itself,
/// which is how a browser gets the cookie this checks for in the first
/// place.
async fn require_token(State(state): State<Arc<AppState>>, req: Request<axum::body::Body>, next: Next) -> Response {
    if !same_origin(req.headers()) {
        return (StatusCode::FORBIDDEN, "cross-origin request refused").into_response();
    }
    if carries_token(req.headers(), &state.token_digest) {
        next.run(req).await
    } else {
        (StatusCode::UNAUTHORIZED, "missing or invalid roer_token cookie — open /api/session?token=... first")
            .into_response()
    }
}

/// How long a copied link's code lets a browser in: long enough to paste it
/// somewhere, short enough that a link left in a clipboard history or a
/// chat is already worthless.
const INVITE_TTL: std::time::Duration = std::time::Duration::from_secs(60);

/// The codes copied links carry in place of the token, by their SHA-256:
/// each lets one browser in, once, until `INVITE_TTL` runs out.
#[derive(Default)]
struct Invites(SyncMutex<HashMap<Digest, Invite>>);

struct Invite {
    expires: std::time::Instant,
    /// What the browser's cookie is set to once the code is spent.
    token: String,
}

impl Invites {
    fn mint(&self, token: &str) -> String {
        let code = generate_token();
        let now = std::time::Instant::now();
        let mut invites = self.0.lock().unwrap_or_else(|e| e.into_inner());
        invites.retain(|_, invite| invite.expires > now);
        invites.insert(digest(&code), Invite { expires: now + INVITE_TTL, token: token.to_string() });
        code
    }

    /// Spends `code`: a second try with it fails, even within the time.
    fn redeem(&self, code: &str) -> Option<String> {
        let invite = self.0.lock().unwrap_or_else(|e| e.into_inner()).remove(&digest(code))?;
        (invite.expires > std::time::Instant::now()).then_some(invite.token)
    }
}

#[derive(Deserialize)]
struct SessionQuery {
    token: Option<String>,
    code: Option<String>,
    /// Where to land once authorized, such as one extension's tab
    /// (`/?tab=…`); `/` without it. Only a path on this server.
    next: Option<String>,
}

/// `next` if it is a path on this server, never another origin: `//host`
/// and `/\\host` are both read as one by browsers.
fn landing(next: Option<&str>) -> &str {
    match next {
        Some(next) if next.starts_with('/') && !next.starts_with("//") && !next.contains('\\') => next,
        _ => "/",
    }
}

/// The one route a browser can reach without already carrying the cookie:
/// proves it knows the server's token (from the URL `roer-server` printed at
/// startup), or holds a code from a copied link, and gets a
/// `SameSite=Strict`, `HttpOnly` cookie in return, so every later call is
/// authorized without the token being typed again. Then redirects to `/` —
/// this is what a browser actually lands on when it opens the bootstrap
/// link, not a page meant to be read.
async fn session(State(state): State<Arc<AppState>>, headers: HeaderMap, Query(q): Query<SessionQuery>) -> Response {
    let token = match (q.token, q.code) {
        // Checked as well-formed too: with only a hash configured, nothing
        // else vouches that the token is fit to be the cookie's value.
        (Some(token), _) if is_url_safe(&token) && digests_match(&digest(&token), &state.token_digest) => token,
        (None, Some(code)) => match state.invites.redeem(&code) {
            Some(token) => token,
            None => return (StatusCode::FORBIDDEN, "this link was used already or has expired").into_response(),
        },
        _ => return (StatusCode::FORBIDDEN, "bad token").into_response(),
    };
    let mut res = axum::response::Redirect::to(landing(q.next.as_deref())).into_response();
    // The server itself only speaks HTTP; HTTPS means a TLS-terminating
    // proxy in front, and then the cookie must never go out in the clear.
    let https = headers.get("x-forwarded-proto").and_then(|v| v.to_str().ok()) == Some("https");
    let secure = if https { "; Secure" } else { "" };
    let cookie = format!("{TOKEN_COOKIE}={token}; Path=/; HttpOnly; SameSite=Strict{secure}");
    if let Ok(value) = HeaderValue::from_str(&cookie) {
        res.headers_mut().insert(header::SET_COOKIE, value);
    }
    res
}

/// A `Channel`'s id, routed to the one WebSocket connection that created it
/// rather than broadcast to every authorized tab.
#[derive(Clone)]
struct ChannelBus {
    id: String,
    cid: String,
    state: Arc<AppState>,
}

impl PtySink for ChannelBus {
    /// `false` once the owning connection is gone — no such connection
    /// anymore, or its outgoing buffer's receiver was dropped — which is
    /// exactly what stops the PTY reader thread, matching how a dropped
    /// Tauri `Channel` behaves natively.
    fn push(&self, event: PtyEvent) -> bool {
        let Some(sender) = self.state.connections.lock().unwrap().get(&self.cid).map(|c| c.sender.clone()) else {
            return false;
        };
        let Ok(payload) = serde_json::to_value(&event) else { return false };
        let msg = ServerMsg::Channel { id: self.id.clone(), payload };
        // Blocking, not `try_send`: this runs on the PTY's own reader
        // thread, never inside the Tokio runtime, so it is fine to apply
        // backpressure here instead of dropping output when the browser
        // can't keep up.
        sender.blocking_send(msg).is_ok()
    }
}

#[derive(Deserialize)]
struct Invoke {
    cmd: String,
    #[serde(default)]
    args: Value,
    /// The calling tab's WebSocket connection id (see `AppState::connections`):
    /// where `pty_spawn` unicasts its output, and who may drive that PTY after.
    #[serde(default)]
    cid: Option<String>,
}

fn field(args: &Value, name: &str) -> Value {
    args.get(name).cloned().unwrap_or(Value::Null)
}

fn parse<T: serde::de::DeserializeOwned>(args: &Value, name: &str) -> Result<T, String> {
    serde_json::from_value(field(args, name)).map_err(|e| format!("{name}: {e}"))
}

/// Runs the ambient rules every macro arm below leans on: `$args` is the
/// request's `args` object, and each `$field` is read by its camelCase name
/// (matching the frontend's own `invoke(cmd, { ...camelCase })` calls) with
/// no renaming to snake_case needed, since we read the JSON object by key
/// ourselves rather than deserializing into the Rust parameter names.
macro_rules! call {
    ($args:expr, $func:expr $(, $field:literal : $ty:ty)* $(,)?) => {{
        (|| -> Result<Value, String> {
            let value = $func($( parse::<$ty>(&$args, $field)? ),*);
            serde_json::to_value(value).map_err(|e| e.to_string())
        })()
    }};
}

/// Same as [`call!`], for a command whose Rust function already returns
/// `Result<T, String>`.
macro_rules! call_res {
    ($args:expr, $func:expr $(, $field:literal : $ty:ty)* $(,)?) => {{
        (|| -> Result<Value, String> {
            let value = $func($( parse::<$ty>(&$args, $field)? ),*)?;
            serde_json::to_value(value).map_err(|e| e.to_string())
        })()
    }};
}

/// The `id` argument, if the calling connection is the one that spawned it.
/// PTY ids are sequential, so without this any tab could drive another's.
fn owned_pty(state: &AppState, args: &Value, cid: Option<&str>) -> Result<String, String> {
    let id: String = parse(args, "id")?;
    let owner = state.pty_owners.lock().unwrap().get(&id).cloned();
    match (owner, cid) {
        (Some(owner), Some(cid)) if owner == cid => Ok(id),
        _ => Err(format!("no such session: {id}")),
    }
}

fn dispatch(state: &Arc<AppState>, cmd: &str, args: Value, cid: Option<&str>) -> Result<Value, String> {
    match cmd {
        // git
        "git_root" => call!(args, crate::git::git_root, "cwd": String),
        "git_checked_out" => call!(args, crate::git::git_checked_out, "dir": String),
        // No menu here to move a key in: the bindings alone.
        "keybindings_get" => call!(args, crate::keybindings::load,),
        "keybindings_set" => call_res!(args, crate::keybindings::save, "bindings": serde_json::Map<String, serde_json::Value>),
        "git_repos_in" => call!(args, crate::git::git_repos_in, "dir": String),
        "git_repo" => call!(args, crate::git::git_repo, "cwd": String),
        "git_diff" => call_res!(args, crate::git::git_diff, "root": String, "path": String, "untracked": bool),
        "git_branches" => call_res!(args, crate::git::git_branches, "cwd": String),
        "git_current_branch" => call_res!(args, crate::git::git_current_branch, "cwd": String),
        "git_default_base" => call_res!(args, crate::git::git_default_base, "cwd": String),
        "git_branch_commits" => {
            call_res!(args, crate::git::git_branch_commits, "root": String, "branch": String, "base": String, "path": Option<String>)
        }
        "git_commit_files" => call_res!(args, crate::git::git_commit_files, "root": String, "commit": String),
        "git_blob" => call_res!(args, crate::git::git_blob, "root": String, "path": String, "rev": Option<String>),
        "git_snapshot" => call_res!(args, crate::git::git_snapshot, "root": String, "path": String, "rev": Option<String>),
        "git_blob_diff" => call_res!(args, crate::git::git_blob_diff, "root": String, "from": String, "to": String),
        "git_blob_diff_file" => call_res!(args, crate::git::git_blob_diff_file, "root": String, "from": String, "path": String),
        "git_commit_diff" => {
            call_res!(args, crate::git::git_commit_diff, "root": String, "commit": String, "path": String)
        }
        "git_upstream_status" => call_res!(args, crate::git::git_upstream_status, "cwd": String),
        "git_commit_all" => call_res!(args, crate::git::git_commit_all, "cwd": String, "message": String),
        "git_branch_diff" => {
            call_res!(args, crate::git::git_branch_diff, "cwd": String, "base": Option<String>, "head": Option<String>)
        }
        "git_changes" => {
            let cwd = parse(&args, "cwd")?;
            crate::git::git_changes_core(&state.bus, &state.files, cwd).and_then(|v| {
                serde_json::to_value(v).map_err(|e| e.to_string())
            })
        }

        // directory listing, for the browser tab's folder picker (the
        // native app uses a real OS picker instead — see `browse.rs`)
        "fs_list_dir" => call_res!(args, crate::browse::list_dir, "path": Option<String>),

        // files
        "files_search" => {
            let cwd = parse(&args, "cwd")?;
            let query = parse(&args, "query")?;
            let limit = parse(&args, "limit")?;
            crate::files::files_search_core(&state.bus, &state.files, cwd, query, limit)
                .and_then(|v| serde_json::to_value(v).map_err(|e| e.to_string()))
        }
        "file_read" => {
            let root = parse(&args, "root")?;
            let path = parse(&args, "path")?;
            crate::files::file_read_core(&state.bus, &state.files, root, path)
                .and_then(|v| serde_json::to_value(v).map_err(|e| e.to_string()))
        }

        // roer sessions
        "roer_sessions" => call_res!(args, crate::roer::roer_sessions,),
        "roer_past_sessions" => call_res!(args, crate::roer::roer_past_sessions,),
        "roer_status" => call!(args, crate::roer::roer_status,),
        "roer_send" => call_res!(args, crate::roer::roer_send, "pane": String, "text": String),
        "roer_kill" => call_res!(args, crate::roer::roer_kill, "pane": String),
        "roer_claude_threads" => {
            call!(args, crate::claude::roer_claude_threads, "cwds": Vec<String>, "panes": Option<Vec<u64>>)
        }
        "roer_claude_search" => {
            call!(args, crate::claude::roer_claude_search, "cwds": Vec<String>, "query": String)
        }
        "roer_claude_transcript" => {
            call!(args, crate::claude::roer_claude_transcript, "cwds": Vec<String>, "id": String, "seen": Option<u64>)
        }

        // agents
        "agents_list" => call_res!(args, crate::agents::agents_list, "cwd": Option<String>),
        "agent_save" => call_res!(
            args, crate::agents::agent_save,
            "cwd": Option<String>, "agent": Value, "scope": String, "from": Option<String>
        ),
        "agent_remove" => {
            call_res!(args, crate::agents::agent_remove, "cwd": Option<String>, "id": String, "scope": String)
        }
        "agent_set_default" => call_res!(
            args, crate::agents::agent_set_default, "cwd": Option<String>, "id": Option<String>, "scope": String
        ),
        "agent_command" => call_res!(args, crate::agents::agent_command, "agent": Value),
        "agent_models" => call!(args, crate::agents::agent_models, "cli": String),

        // agent integrations
        "claude_setup_status" => call_res!(args, crate::claude_setup::claude_setup_status,),
        "claude_setup_apply" => {
            call_res!(args, crate::claude_setup::claude_setup_apply, "skills": bool, "sharedSkills": bool, "mcp": bool)
        }
        "claude_setup_dismiss" => call_res!(args, crate::claude_setup::claude_setup_dismiss,),
        "other_apps" => call_res!(args, crate::other_apps::other_apps,),
        "other_app_connect" => call_res!(args, crate::other_apps::other_app_connect, "id": String, "connect": bool),

        // workspaces
        "workspaces_list" => call!(args, crate::workspaces::workspaces_list,),
        "workspace_create" => call_res!(args, crate::workspaces::workspace_create, "name": String),
        "workspace_rename" => call_res!(args, crate::workspaces::workspace_rename, "id": String, "name": String),
        "workspace_delete" => call_res!(args, crate::workspaces::workspace_delete, "id": String),
        "workspace_set_folder" => {
            call_res!(args, crate::workspaces::workspace_set_folder, "id": String, "folder": Option<String>)
        }
        "workspace_attach_project" => call_res!(
            args, crate::workspaces::workspace_attach_project, "workspaceId": String, "projectId": String
        ),
        "workspace_detach_project" => call_res!(
            args, crate::workspaces::workspace_detach_project, "workspaceId": String, "projectId": String
        ),
        "workspace_assignments" => call!(args, crate::workspaces::workspace_assignments,),
        "workspace_assign" => {
            call_res!(args, crate::workspaces::workspace_assign, "sessionId": String, "workspaceId": String)
        }
        "workspace_unassign" => call_res!(args, crate::workspaces::workspace_unassign, "sessionId": String),

        // projects
        "projects_list" => call!(args, crate::projects::projects_list,),
        "project_create" => call_res!(args, crate::projects::project_create, "name": String, "path": String),
        "project_rename" => call_res!(args, crate::projects::project_rename, "id": String, "name": String),
        "project_delete" => call_res!(args, crate::projects::project_delete, "id": String),

        // worktrees
        "worktree_list" => call_res!(args, crate::worktrees::worktree_list, "cwd": String),
        "worktree_restorable" => call_res!(args, crate::worktrees::worktree_restorable, "cwd": String, "branch": String),
        "worktree_restore" => {
            call_res!(args, crate::worktrees::worktree_restore, "cwd": String, "path": String, "branch": String)
        }
        "worktree_create" => {
            call_res!(args, crate::worktrees::worktree_create, "cwd": String, "name": String, "base": Option<String>)
        }
        "worktree_remove" => call_res!(args, crate::worktrees::worktree_remove, "path": String, "force": bool),
        "worktree_states" => call_res!(args, crate::worktrees::worktree_states, "cwd": String),
        "worktree_forget" => call_res!(args, crate::worktrees::worktree_forget, "cwd": String, "path": String),
        "worktree_uncommitted" => call_res!(args, crate::worktrees::worktree_uncommitted, "path": String),
        "worktree_delete_branch" => {
            call_res!(args, crate::worktrees::worktree_delete_branch, "cwd": String, "branch": String)
        }

        // GitHub
        "gh_status" => call!(args, crate::gh::gh_status, "dir": String),
        "gh_pr_for_branch" => call_res!(args, crate::gh::gh_pr_for_branch, "dir": String, "branch": Option<String>),
        "gh_pr_create" => call_res!(
            args, crate::gh::gh_pr_create, "dir": String, "title": String, "body": String, "base": String, "draft": bool,
            "head": Option<String>
        ),
        "gh_request_copilot_review" => {
            call_res!(args, crate::gh::gh_request_copilot_review, "dir": String, "number": u64)
        }
        "gh_pr_review" => call_res!(args, crate::gh::gh_pr_review, "dir": String, "number": u64),
        "gh_pr_diff" => call_res!(args, crate::gh::gh_pr_diff, "dir": String, "number": u64),
        "gh_merge_methods" => call_res!(args, crate::gh::gh_merge_methods, "dir": String),
        "gh_pr_merge" => call_res!(
            args, crate::gh::gh_pr_merge, "dir": String, "number": u64, "method": String, "head": String, "bypass": bool
        ),
        "gh_pr_can_bypass" => call_res!(args, crate::gh::gh_pr_can_bypass, "dir": String, "number": u64),
        // Opens on whatever machine `roer-server` runs on, not the browser
        // viewing it — fine when they are the same machine (the common
        // case), a known gap otherwise.
        "open_url" => call_res!(args, crate::gh::open_url, "url": String),
        // An extension's tab in a browser asking the Roer window to act on
        // its stage: show a tab or a session, start a session.
        "stage_action" => call_res!(args, stage_action, "action": Value),
        "stage_current" => call!(args, stage_current,),
        // State the window and its browser pages share; a change made here is
        // told to this server's pages and, inside the app, to the window too.
        // A Generative UI view's loadData: a file under the session's repository or Roer's folder, or a git read.
        "genui_load" => call_res!(args, |cwd: String, run, file| crate::genui_load::genui_load_core(&cwd, run, file), "cwd": String, "run": Option<Vec<String>>, "file": Option<String>),
        "shared_state_all" => call!(args, crate::shared_state::all,),
        "shared_state_set" => {
            let change = crate::shared_state::set(parse(&args, "key")?, parse(&args, "value")?)?;
            crate::events::Sink::emit(&state.bus, crate::shared_state::EVENT, &change);
            if let Some(window) = WINDOW.get() {
                (window.emit)(crate::shared_state::EVENT, &change);
            }
            Ok(Value::Null)
        }

        // Generative UI panel bundles
        "report_plugin_ui_action" => {
            call_res!(args, crate::plugin_ui::report_plugin_ui_action, "action": crate::plugin_ui::PluginUiAction)
        }
        "report_plugin_ui_receipt" => {
            call_res!(args, crate::plugin_ui::report_plugin_ui_receipt, "receipt": crate::plugin_ui::PluginUiReceipt)
        }
        "list_plugin_ui_bundles" => call!(args, crate::plugin_ui::list_plugin_ui_bundles, "cwd": String),
        "read_plugin_ui_bundle" => {
            call_res!(args, crate::plugin_ui::read_plugin_ui_bundle, "cwd": String, "name": String)
        }
        "write_plugin_ui_bundle" => call_res!(
            args, crate::plugin_ui::write_plugin_ui_bundle,
            "cwd": String, "name": String, "bundle": crate::plugin_ui::PluginUiBundle
        ),

        // Handoffs (claim/ack/fail are plain file ops; "pending" skips the
        // native window-focus step `handoff_pending` does in the app).
        "app_log" => call!(args, crate::logfile::app_log, "message": String),

        // extensions
        "files_grep" => {
            let cwd = parse(&args, "cwd")?;
            let pattern = parse(&args, "pattern")?;
            let limit = parse(&args, "limit")?;
            crate::files::files_grep_core(&state.bus, &state.files, cwd, pattern, limit)
                .and_then(|v| serde_json::to_value(v).map_err(|e| e.to_string()))
        }
        "files_list" => {
            let cwd = parse(&args, "cwd")?;
            let limit = parse(&args, "limit")?;
            crate::files::files_list_core(&state.bus, &state.files, cwd, limit)
                .and_then(|v| serde_json::to_value(v).map_err(|e| e.to_string()))
        }
        "extensions_list" => call!(args, crate::extensions::extensions_list,),
        "extension_bundle" => call_res!(args, crate::extensions::extension_bundle, "id": String),
        "extension_log" => call!(args, crate::extensions::extension_log, "id": String, "message": String),
        "extensions_disabled" => call!(args, crate::extensions::extensions_disabled,),
        "extension_remove" => call_res!(args, crate::extensions::extension_remove, "id": String),
        "extension_set_enabled" => {
            call_res!(args, crate::extensions::extension_set_enabled, "id": String, "enabled": bool)
        }
        "extension_rpc" => call_res!(args, crate::extension_servers::extension_rpc, "id": String, "method": String, "params": Option<Value>),
        "extension_tools_publish" => call_res!(args, crate::extension_tools::extension_tools_publish, "tools": Vec<Value>),
        "extension_call_claim" => call!(args, crate::extension_tools::extension_call_claim, "id": String),
        "extension_call_reply" => call_res!(
            args, crate::extension_tools::extension_call_reply, "id": String, "result": Option<Value>, "error": Option<String>
        ),

                "handoff_pending" => call!(args, crate::handoff::handoff_pending_core,),
        "handoff_claim" => call_res!(args, crate::handoff::handoff_claim, "record": String),
        "handoff_ack" => call_res!(args, crate::handoff::handoff_ack, "record": String),
        "handoff_fail" => call_res!(args, crate::handoff::handoff_fail, "record": String),

        // pty
        "pty_spawn" => {
            let args_v: Vec<String> = parse(&args, "args")?;
            let cwd: Option<String> = parse(&args, "cwd")?;
            let cols: u16 = parse(&args, "cols")?;
            let rows: u16 = parse(&args, "rows")?;
            let host_colors: Option<String> = parse(&args, "hostColors")?;
            let channel_id: String = parse(&args, "onEvent")?;
            let cid = cid.ok_or_else(|| "pty_spawn: missing connection id".to_string())?.to_string();
            let sink = ChannelBus { id: channel_id, cid: cid.clone(), state: state.clone() };
            let id = crate::pty::spawn(&state.pty, args_v, cwd, cols, rows, host_colors, sink)?;
            let mut owners = state.pty_owners.lock().unwrap();
            // PTYs that exited on their own are pruned here, keeping the map
            // bounded by what is actually running.
            owners.retain(|pty, _| crate::pty::exists(&state.pty, pty));
            owners.insert(id.clone(), cid);
            Ok(Value::String(id))
        }
        "pty_write" => {
            let id = owned_pty(state, &args, cid)?;
            let data: String = parse(&args, "data")?;
            crate::pty::write(&state.pty, id, data).map(|()| Value::Null)
        }
        "pty_resize" => {
            let id = owned_pty(state, &args, cid)?;
            let cols: u16 = parse(&args, "cols")?;
            let rows: u16 = parse(&args, "rows")?;
            crate::pty::resize(&state.pty, id, cols, rows).map(|()| Value::Null)
        }
        "pty_close" => {
            let id = owned_pty(state, &args, cid)?;
            crate::pty::close(&state.pty, id.clone())?;
            state.pty_owners.lock().unwrap().remove(&id);
            Ok(Value::Null)
        }

        other => Err(format!("no such command: {other}")),
    }
}

async fn invoke(State(state): State<Arc<AppState>>, Json(body): Json<Invoke>) -> impl IntoResponse {
    // `dispatch` shells out to git/gh, walks the filesystem, and spawns
    // PTYs — all blocking. Off the async task so one slow command can't
    // starve every other request and WebSocket delivery on this worker.
    let result = tokio::task::spawn_blocking(move || dispatch(&state, &body.cmd, body.args, body.cid.as_deref()))
        .await
        .unwrap_or_else(|e| Err(format!("the command task panicked: {e}")));
    match result {
        Ok(value) => Json(serde_json::json!({ "ok": true, "value": value })),
        Err(error) => Json(serde_json::json!({ "ok": false, "error": error })),
    }
}

#[derive(Deserialize)]
struct WsQuery {
    /// The frontend's own connection id (`backend.ts`'s `connectionId`),
    /// minted once per tab — how `ChannelBus` finds this tab's outgoing
    /// buffer again for a `Channel` it created over a separate HTTP call.
    cid: String,
}

async fn ws(
    upgrade: WebSocketUpgrade,
    State(state): State<Arc<AppState>>,
    Query(q): Query<WsQuery>,
) -> impl IntoResponse {
    upgrade.on_upgrade(move |socket| handle_ws(socket, state, q.cid))
}

/// Everything `/api/*` doesn't claim: the built frontend, embedded at
/// compile time (see `assets.rs`). Any path `Frontend` doesn't have falls
/// back to `index.html`, since the app is a client-routed single page.
async fn static_asset(uri: Uri) -> Response {
    let path = uri.path().trim_start_matches('/');
    let path = if path.is_empty() { "index.html" } else { path };
    let Some(file) = Frontend::get(path).or_else(|| Frontend::get("index.html")) else {
        return (
            StatusCode::NOT_FOUND,
            "this roer-server was built without the frontend — run `npm run build`, then rebuild it",
        )
            .into_response();
    };
    let mime = mime_guess::from_path(path).first_or_octet_stream();
    let mut res = Response::new(Body::from(file.data.into_owned()));
    if let Ok(value) = HeaderValue::from_str(mime.as_ref()) {
        res.headers_mut().insert(header::CONTENT_TYPE, value);
    }
    res
}

async fn handle_ws(mut socket: WebSocket, state: Arc<AppState>, cid: String) {
    // `Event`s (file changes, handoffs, plugin UI) are fine for every
    // authorized tab to see and are disposable, so they still ride the
    // shared broadcast bus. `Channel` messages (PTY output) are unicast
    // through this connection's own buffer instead — see `ChannelBus`.
    let (sender, mut channel_rx) = mpsc::channel::<ServerMsg>(CHANNEL_BUFFER);
    let generation = state.next_generation.fetch_add(1, Ordering::Relaxed);
    state.connections.lock().unwrap().insert(cid.clone(), Connection { generation, sender });
    let mut events_rx = state.bus.0.subscribe();

    loop {
        tokio::select! {
            msg = channel_rx.recv() => {
                let Some(msg) = msg else { break };
                let Ok(text) = serde_json::to_string(&msg) else { continue };
                if socket.send(Message::Text(text)).await.is_err() {
                    break;
                }
            }
            msg = events_rx.recv() => {
                let msg = match msg {
                    Ok(msg) => msg,
                    // Falling behind more than the channel's capacity is a
                    // busy watcher, not a dead bus — skip what was missed
                    // and keep listening, rather than dropping the
                    // connection. Fine for disposable `Event`s; PTY output
                    // no longer travels this path (see above).
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                };
                let Ok(text) = serde_json::to_string(&msg) else { continue };
                if socket.send(Message::Text(text)).await.is_err() {
                    break;
                }
            }
            incoming = socket.recv() => {
                // The socket is push-only from here; a close or error from
                // the browser is the only thing worth noticing.
                match incoming {
                    Some(Ok(Message::Close(_))) | None => break,
                    Some(Err(_)) => break,
                    _ => {}
                }
            }
        }
    }

    // Drops this connection's sender: any `ChannelBus::push` still targeting
    // it now finds no connection and returns `false`, stopping that PTY's
    // reader thread the same way a dropped Tauri `Channel` would natively.
    // Unless the tab already reconnected under the same id — then its PTYs
    // carry on over the replacement, which this must leave alone.
    let removed = {
        let mut connections = state.connections.lock().unwrap();
        let ours = connections.get(&cid).is_some_and(|c| c.generation == generation);
        if ours {
            connections.remove(&cid);
        }
        ours
    };
    if removed {
        tokio::spawn(reap_abandoned_ptys(state, cid));
    }
}

/// How long a dropped connection has to come back before its PTYs are
/// taken as abandoned — long enough to ride out a flaky network or a
/// sleeping laptop, short enough that a closed tab's clients don't linger.
const RECONNECT_GRACE: std::time::Duration = std::time::Duration::from_secs(30);

/// An idle PTY never pushes, so it never learns its tab is gone — its
/// reader just sits in `read`. A tab that closed or reloaded (which mints
/// a new connection id) can't `pty_close` it either, so close them here.
async fn reap_abandoned_ptys(state: Arc<AppState>, cid: String) {
    tokio::time::sleep(RECONNECT_GRACE).await;
    if state.connections.lock().unwrap().contains_key(&cid) {
        return;
    }
    let abandoned: Vec<String> = {
        let mut owners = state.pty_owners.lock().unwrap();
        let ids = owners.iter().filter(|(_, owner)| **owner == cid).map(|(id, _)| id.clone()).collect();
        owners.retain(|_, owner| *owner != cid);
        ids
    };
    if abandoned.is_empty() {
        return;
    }
    let _ = tokio::task::spawn_blocking(move || {
        for id in abandoned {
            let _ = crate::pty::close(&state.pty, id);
        }
    })
    .await;
}

/// A server bound and already accepting connections in the background.
pub struct Started {
    pub addr: SocketAddr,
    /// `None` when the server was given only the token's hash.
    token: Option<String>,
    bus: Bus,
    invites: Arc<Invites>,
}

impl Started {
    /// The one-time URL a browser opens to trade the token for the
    /// `roer_token` cookie, against this server's own address — it now
    /// serves the frontend itself, so nothing else needs to be running.
    /// Given only a hash, the server cannot fill the token in.
    pub fn bootstrap_url(&self) -> String {
        let public = std::env::var("ROER_SERVER_PUBLIC_URL").ok();
        format!("{}/api/session?token={}", public_base(self.addr, public.as_deref()), self.token_or_placeholder())
    }

    /// A link like the bootstrap URL, but carrying a code that lets one
    /// browser in once, within `INVITE_TTL`, instead of the token itself —
    /// fit to copy and paste anywhere. `None` given only the token's hash.
    pub fn invite_url(&self) -> Option<String> {
        let code = self.invites.mint(self.token.as_deref()?);
        let public = std::env::var("ROER_SERVER_PUBLIC_URL").ok();
        Some(format!("{}/api/session?code={code}", public_base(self.addr, public.as_deref())))
    }

    fn token_or_placeholder(&self) -> &str {
        self.token.as_deref().unwrap_or("<your token>")
    }
}

/// Where a browser reaches this server. `ROER_SERVER_PUBLIC_URL` (e.g. the
/// `https://…` of a TLS proxy in front) wins; a wildcard bind is no address
/// a browser can open, so it falls back to `localhost`, which is right for
/// a container publishing its port on this machine.
fn public_base(addr: SocketAddr, public_url: Option<&str>) -> String {
    match public_url {
        Some(url) if !url.is_empty() => url.trim_end_matches('/').to_string(),
        _ if addr.ip().is_unspecified() => format!("http://localhost:{}", addr.port()),
        _ => format!("http://{addr}"),
    }
}

/// Builds the router, binds `addr`, and spawns the accept loop, returning
/// as soon as it's listening rather than blocking for the server's whole
/// lifetime — so a caller (the desktop app, starting this in-process) gets
/// the bootstrap URL back right away.
async fn start(addr: SocketAddr, own_watchers: bool, auth: Auth) -> std::io::Result<Started> {
    // Bind first: if the port is already taken (e.g. a retried start after a
    // failed one), bail out before arming anything that would otherwise be
    // left running with nothing to shut it down.
    let listener = tokio::net::TcpListener::bind(addr).await?;
    let bound = listener.local_addr()?;
    if !bound.ip().is_loopback() {
        eprintln!(
            "roer-server: WARNING: listening on {bound}, beyond this machine's loopback, over plain HTTP. \
             The bootstrap token and session cookie give full terminal, file, Git and GitHub access, \
             and anyone who can observe this traffic can take them. Put a TLS-terminating proxy in front \
             (and set ROER_SERVER_PUBLIC_URL to its https:// address) unless the network is trusted, \
             e.g. a container port published only on 127.0.0.1."
        );
    }

    let state = Arc::new(AppState {
        pty: crate::pty::PtyState::default(),
        files: FileIndex::default(),
        bus: Bus::new(),
        token_digest: auth.digest(),
        connections: SyncMutex::new(HashMap::new()),
        next_generation: AtomicU64::new(0),
        pty_owners: SyncMutex::new(HashMap::new()),
        invites: Arc::default(),
    });
    let invites = state.invites.clone();

    // Same watchers the desktop app arms in `setup`, fed the server's bus
    // instead of an `AppHandle`. Handoff's own watcher is skipped: it exists
    // to bring a native window forward, which has no meaning here. Inside the
    // desktop app they are already running — and each deletes a record once
    // delivered, so a second pair would race the window for every one — so
    // there the app's own watchers forward here instead (`DesktopWatchSink`).
    if own_watchers {
        if let Err(e) = crate::plugin_ui::watch(state.bus.clone()) {
            eprintln!("roer-server: could not start the plugin-UI watcher: {e}");
        }
        if let Err(e) = crate::pr_draft::watch(state.bus.clone()) {
            eprintln!("roer-server: could not start the PR-draft watcher: {e}");
        }
        if let Err(e) = crate::extension_tools::watch(state.bus.clone()) {
            eprintln!("roer-server: could not start the extension-call watcher: {e}");
        }
        if let Err(e) = crate::extensions::watch(state.bus.clone()) {
            eprintln!("roer-server: could not start the extensions watcher: {e}");
        }
    }
    let bus = state.bus.clone();

    // No CORS layer: this is a same-origin browser tab talking to its own
    // server, never a cross-origin caller, and the auth cookie is scoped
    // accordingly (`SameSite=Strict`). Opening CORS up would let any other
    // page on the machine's browser drive PTY/filesystem/Git/GitHub calls
    // here if it ever got hold of the cookie.
    let app = Router::new()
        .route("/api/invoke", post(invoke))
        .route("/api/ws", get(ws))
        .layer(middleware::from_fn_with_state(state.clone(), require_token))
        .route("/api/session", get(session))
        .fallback(static_asset)
        .with_state(state);

    tokio::spawn(async move {
        if let Err(e) = axum::serve(listener, app).await {
            eprintln!("roer-server: error: {e}");
        }
    });
    let token = match auth {
        Auth::Token(token) => Some(token),
        Auth::Digest(_) => None,
    };
    Ok(Started { addr: bound, token, bus, invites })
}

/// Boots the HTTP + WebSocket server and blocks until the process is
/// killed — there is no window to close it from. `token` and
/// `token_sha256` are `ROER_SERVER_TOKEN` and `ROER_SERVER_TOKEN_SHA256`,
/// which the caller has already taken out of the environment.
pub async fn serve(addr: SocketAddr, token: Option<String>, token_sha256: Option<String>) {
    let auth = match configured_auth(token, token_sha256) {
        Ok(auth) => auth.unwrap_or_else(|| Auth::Token(generate_token())),
        Err(e) => {
            eprintln!("roer-server: {e}");
            std::process::exit(2);
        }
    };
    let started = start(addr, true, auth).await.expect("could not bind the server's address");
    println!("roer-server: listening on http://{}", started.addr);
    println!("roer-server: open {} once per browser to authorize it", started.bootstrap_url());
    if started.addr.ip().is_unspecified() && std::env::var_os("ROER_SERVER_PUBLIC_URL").is_none() {
        println!(
            "roer-server: (bound to every interface — from another machine, use this host's own address \
             in place of localhost, or set ROER_SERVER_PUBLIC_URL)"
        );
    }
    // A Vite dev server proxying /api elsewhere works too, at its own
    // origin's /api/session — same path and token, different host:port.
    println!(
        "roer-server: (or, via a frontend dev server proxying /api here: http://localhost:1420/api/session?token={} )",
        started.token_or_placeholder()
    );
    std::future::pending::<()>().await;
}

/// One server per app process: a second call while one is already running
/// (e.g. the menu action clicked twice) just hands back the same URL
/// instead of trying to bind the port again.
static RUNNING: OnceLock<Mutex<Option<Started>>> = OnceLock::new();

/// The in-process server's bus, once the desktop app has started one.
static IN_PROCESS_BUS: OnceLock<Bus> = OnceLock::new();

/// What the desktop app's plugin-UI and PR-draft watchers deliver to: its
/// own window, and — once "Open This Session in a Browser…" has started the
/// in-process server — that server's tabs too, so the one watcher that
/// consumes each record reaches both.
#[derive(Clone)]
pub(crate) struct DesktopWatchSink(pub tauri::AppHandle);

impl DesktopWatchSink {
    /// A shared-state change (see `shared_state`), to the window and the in-process server's pages.
    pub(crate) fn emit_change(&self, change: &Value) {
        crate::events::Sink::emit(self, crate::shared_state::EVENT, change);
    }
}

impl crate::events::Sink for DesktopWatchSink {
    fn emit<T: serde::Serialize>(&self, event: &str, payload: &T) {
        crate::events::Sink::emit(&self.0, event, payload);
        if let Some(bus) = IN_PROCESS_BUS.get() {
            bus.emit(event, payload);
        }
    }
}

/// Roer's window, as the server reaches it: telling it an event, and bringing
/// it forward. Set once the desktop app is up; never in a standalone
/// `roer-server`, which has no window.
///
/// Closures the app hands over, not its `AppHandle`: nothing the server's own
/// code calls names the window's runtime, so the server's tests link none of
/// it (on Windows a test binary that does cannot even start: the UI library
/// it needs is not loaded there).
pub(crate) struct Window {
    pub emit: Box<dyn Fn(&str, &Value) + Send + Sync>,
    pub focus: Box<dyn Fn() + Send + Sync>,
}

static WINDOW: OnceLock<Window> = OnceLock::new();

/// What a tab opened in a browser hands the Roer window, as the event
/// `App` acts on.
pub const STAGE_ACTION_EVENT: &str = "roer://stage-action";

pub(crate) fn set_window(window: Window) {
    let _ = WINDOW.set(window);
}

/// Hands `action` to the Roer window and brings it forward, since that is
/// where it happens: a tab in a browser has no stage of its own.
fn stage_action(action: Value) -> Result<(), String> {
    let window = WINDOW.get().ok_or("there is no Roer window here to show it in")?;
    (window.emit)(STAGE_ACTION_EVENT, &action);
    (window.focus)();
    Ok(())
}

/// What Roer's stage shows (`{ pane, id, cwd }`, or null with no session),
/// as the window last announced it: for a browser page that follows the
/// stage, asked once when it starts following and told after that.
static STAGE: SyncMutex<Value> = SyncMutex::new(Value::Null);

/// Told to browser pages whenever the stage moves to another session.
pub const STAGE_EVENT: &str = "roer://stage";
/// Told to browser pages once the window has done a stage action that asked
/// to hear back (`request`), with whether it did.
pub const STAGE_ACTION_DONE_EVENT: &str = "roer://stage-action-done";

/// To the in-process server's pages, if it is running; nobody else listens.
fn tell_pages(event: &str, payload: &Value) {
    if let Some(bus) = IN_PROCESS_BUS.get() {
        crate::events::Sink::emit(bus, event, payload);
    }
}

/// The window's own: the stage now shows `stage`.
#[tauri::command]
pub fn stage_announce(stage: Value) {
    *STAGE.lock().unwrap_or_else(|e| e.into_inner()) = stage.clone();
    tell_pages(STAGE_EVENT, &stage);
}

/// The window's own: it has done (or could not do) the stage action a
/// browser page asked to hear back about.
#[tauri::command]
pub fn stage_action_done(done: Value) {
    tell_pages(STAGE_ACTION_DONE_EVENT, &done);
}

fn stage_current() -> Value {
    STAGE.lock().unwrap_or_else(|e| e.into_inner()).clone()
}

/// `text` safe inside a query string's value.
fn encode_query(text: &str) -> String {
    text.bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => (b as char).to_string(),
            _ => format!("%{b:02X}"),
        })
        .collect()
}

/// `127.0.0.1` unless overridden — safe by default, but a container or a
/// remote-machine deployment needs to bind `0.0.0.0` (or a specific
/// interface) to be reachable at all from outside the loopback interface.
pub fn default_addr() -> SocketAddr {
    let port: u16 = std::env::var("ROER_SERVER_PORT").ok().and_then(|p| p.parse().ok()).unwrap_or(4317);
    let host: std::net::IpAddr =
        std::env::var("ROER_SERVER_HOST").ok().and_then(|h| h.parse().ok()).unwrap_or(std::net::IpAddr::V4(std::net::Ipv4Addr::LOCALHOST));
    SocketAddr::from((host, port))
}

/// Starts the server in-process (spawned as a background task on the
/// caller's tokio runtime) so the desktop app can offer "open this session
/// in a browser tab" without a separate `roer-server` process, and opens the
/// bootstrap URL itself — `open_url`'s web-link check exists for URLs that
/// came from GitHub or a program's output, not this link the server just
/// minted for itself.
#[tauri::command(async)]
pub async fn start_browser_server() -> Result<(), String> {
    let url = with_running(Started::bootstrap_url).await?;
    crate::gh::open_in_system_browser(&url)
}

/// Opens one tab of the stage in the system browser, as a page of its own:
/// the bootstrap link, landing on `page` (`/?tab=…`, with the session the
/// tab is pinned to, if any; see `TabPage`) instead of the whole app.
#[tauri::command(async)]
pub async fn open_tab_in_browser(page: String) -> Result<(), String> {
    if !page.starts_with("/?tab=") || landing(Some(&page)) != page {
        return Err(format!("not a tab's page: {page}"));
    }
    let url = with_running(Started::bootstrap_url).await?;
    crate::gh::open_in_system_browser(&format!("{url}&next={}", encode_query(&page)))
}

/// Writes a saved copy of a tab ("Save as HTML…") where the person picked in
/// the save panel. The window's own: a browser page downloads its copy instead.
#[tauri::command(async)]
pub fn save_copy_file(path: String, html: String) -> Result<(), String> {
    if !path.to_ascii_lowercase().ends_with(".html") {
        return Err(format!("not an HTML file: {path}"));
    }
    std::fs::write(&path, html).map_err(|e| format!("{path}: {e}"))
}

/// Starts the in-process server as "Open This Session in a Browser…" does,
/// but puts a link on the clipboard instead of opening one: a link with a
/// one-time code that expires (`Started::invite_url`), not the token, so a
/// clipboard history or a paste in the wrong place gives nobody a way in.
#[tauri::command(async)]
pub async fn copy_browser_link() -> Result<(), String> {
    let url = with_running(Started::invite_url).await?.ok_or("the browser server has no token to share")?;
    arboard::Clipboard::new().and_then(|mut clipboard| clipboard.set_text(url)).map_err(|e| e.to_string())
}

/// `f` of the in-process server, started first if it is not yet running.
async fn with_running<T>(f: impl FnOnce(&Started) -> T) -> Result<T, String> {
    let cell = RUNNING.get_or_init(|| Mutex::new(None));
    let mut guard = cell.lock().await;
    if guard.is_none() {
        let explicit = std::env::var("ROER_SERVER_PORT").is_ok_and(|p| !p.is_empty());
        let started = start_in_app(default_addr(), explicit).await.map_err(|e| e.to_string())?;
        let _ = IN_PROCESS_BUS.set(started.bus.clone());
        *guard = Some(started);
    }
    Ok(f(guard.as_ref().expect("started above")))
}

/// The app's server on `addr`, or, when another program has that port and
/// the person did not ask for it by `ROER_SERVER_PORT`, on one the system
/// picks as free. 4317 comes first so a tab kept open from before still
/// finds it; the link the app opens names whichever port it got.
async fn start_in_app(addr: SocketAddr, explicit: bool) -> std::io::Result<Started> {
    match start(addr, false, Auth::Token(generate_token())).await {
        Err(e) if e.kind() == std::io::ErrorKind::AddrInUse && !explicit => {
            eprintln!("roer: {addr} is taken by another program; the browser server takes a free port instead");
            start(SocketAddr::new(addr.ip(), 0), false, Auth::Token(generate_token())).await
        }
        Err(e) if e.kind() == std::io::ErrorKind::AddrInUse => Err(std::io::Error::new(
            e.kind(),
            format!("port {} (ROER_SERVER_PORT) is already in use by another program", addr.port()),
        )),
        started => started,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_landing_stays_on_this_server() {
        assert_eq!(landing(None), "/");
        assert_eq!(landing(Some("/?tab=ext%3Adeck%2Fmain")), "/?tab=ext%3Adeck%2Fmain");
        assert_eq!(landing(Some("//evil.example")), "/");
        assert_eq!(landing(Some("/\\evil.example")), "/");
        assert_eq!(landing(Some("https://evil.example")), "/");
    }

    #[test]
    fn a_query_value_is_encoded_whole() {
        assert_eq!(encode_query("/?tab=ext:deck/main"), "%2F%3Ftab%3Dext%3Adeck%2Fmain");
    }

    #[tokio::test]
    async fn a_taken_port_gives_way_to_a_free_one_unless_it_was_asked_for() {
        let taken = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = taken.local_addr().unwrap();

        let started = start_in_app(addr, false).await.unwrap();
        assert_ne!(started.addr.port(), addr.port());
        assert!(started.addr.ip().is_loopback());
        assert!(started.bootstrap_url().contains(&format!(":{}/", started.addr.port())));

        let refused = start_in_app(addr, true).await.err().expect("an asked-for port is not swapped");
        assert_eq!(refused.kind(), std::io::ErrorKind::AddrInUse);
        assert!(refused.to_string().contains("ROER_SERVER_PORT"), "{refused}");
    }

    fn configured_digest(token: Option<&str>, token_sha256: Option<&str>) -> Result<Option<Digest>, String> {
        configured_auth(token.map(String::from), token_sha256.map(String::from)).map(|a| a.map(|a| a.digest()))
    }

    #[test]
    fn takes_a_configured_token_only_if_it_is_long_and_url_safe() {
        assert_eq!(configured_digest(None, None), Ok(None));
        assert_eq!(configured_digest(Some(""), Some("")), Ok(None), "an empty variable is no token");
        let good = "a".repeat(31) + "-_Z9";
        assert_eq!(configured_digest(Some(&good), None), Ok(Some(digest(&good))));
        assert!(configured_digest(Some("short"), None).is_err());
        assert!(configured_digest(Some(&("a".repeat(40) + "+/=")), None).is_err(), "base64's +/= need escaping");
        assert!(configured_digest(Some(&("a".repeat(40) + ";")), None).is_err(), "would end the cookie early");
    }

    #[test]
    fn takes_a_token_hash_as_shasum_prints_it() {
        // `printf %s secret | shasum -a 256`
        let hex = "2bb80d537b1da3e38bd30361aa855686bde0eacd7162fef6a25fe97bf527a25b";
        assert_eq!(configured_digest(None, Some(hex)), Ok(Some(digest("secret"))));
        assert_eq!(configured_digest(None, Some(&hex.to_uppercase())), Ok(Some(digest("secret"))));
        assert!(configured_digest(None, Some(&hex[1..])).is_err(), "too short");
        assert!(configured_digest(None, Some(&format!("+{}", &hex[1..]))).is_err(), "a sign is not a hex digit");
        assert!(configured_digest(Some(&"a".repeat(40)), Some(hex)).is_err(), "both at once is ambiguous");
    }

    #[test]
    fn accepts_only_a_cookie_with_the_right_value() {
        let mut headers = HeaderMap::new();
        let secret = digest("secret");
        assert!(!carries_token(&headers, &secret), "no cookie header at all");

        headers.insert(header::COOKIE, HeaderValue::from_static("roer_token=wrong"));
        assert!(!carries_token(&headers, &secret));

        headers.insert(header::COOKIE, HeaderValue::from_static("roer_token=secret"));
        assert!(carries_token(&headers, &secret));

        // Alongside other cookies, in either order, with the usual spacing.
        headers.insert(header::COOKIE, HeaderValue::from_static("theme=dark; roer_token=secret"));
        assert!(carries_token(&headers, &secret));

        // A cookie whose name merely starts with "roer_token" is not a match.
        headers.insert(header::COOKIE, HeaderValue::from_static("roer_token_extra=secret"));
        assert!(!carries_token(&headers, &secret));
    }

    #[test]
    fn refuses_a_page_served_from_another_origin() {
        let with = |origin: Option<&'static str>, host: &'static str| {
            let mut headers = HeaderMap::new();
            headers.insert(header::HOST, HeaderValue::from_static(host));
            if let Some(origin) = origin {
                headers.insert(header::ORIGIN, HeaderValue::from_static(origin));
            }
            same_origin(&headers)
        };
        assert!(with(Some("http://127.0.0.1:4317"), "127.0.0.1:4317"));
        // Through the Vite dev proxy, which keeps the browser's Host.
        assert!(with(Some("http://localhost:1420"), "localhost:1420"));
        assert!(with(Some("https://roer.example"), "roer.example"));
        // Same host, different port: still a different origin.
        assert!(!with(Some("http://127.0.0.1:8080"), "127.0.0.1:4317"));
        assert!(!with(Some("http://evil.example"), "127.0.0.1:4317"));
        assert!(!with(Some("null"), "127.0.0.1:4317"));
        // Not a browser page, so no ambient cookie to worry about.
        assert!(with(None, "127.0.0.1:4317"));
    }

    #[test]
    fn advertises_an_address_a_browser_can_actually_open() {
        let loopback: SocketAddr = "127.0.0.1:4317".parse().unwrap();
        let wildcard: SocketAddr = "0.0.0.0:4317".parse().unwrap();
        let wildcard_v6: SocketAddr = "[::]:4317".parse().unwrap();
        assert_eq!(public_base(loopback, None), "http://127.0.0.1:4317");
        assert_eq!(public_base(wildcard, None), "http://localhost:4317");
        assert_eq!(public_base(wildcard_v6, None), "http://localhost:4317");
        assert_eq!(public_base(wildcard, Some("https://roer.example/")), "https://roer.example");
        assert_eq!(public_base(wildcard, Some("")), "http://localhost:4317");
    }

    #[test]
    fn an_invite_lets_one_browser_in_once() {
        let invites = Invites::default();
        let code = invites.mint("the-token");
        assert_eq!(invites.redeem("not-the-code"), None);
        assert_eq!(invites.redeem(&code).as_deref(), Some("the-token"));
        assert_eq!(invites.redeem(&code), None, "already spent");
    }

    #[test]
    fn an_invite_expires_unspent() {
        let invites = Invites::default();
        let code = invites.mint("the-token");
        invites.0.lock().unwrap().values_mut().for_each(|i| i.expires = std::time::Instant::now());
        assert_eq!(invites.redeem(&code), None);
        assert!(invites.0.lock().unwrap().is_empty(), "spent by the try, so not kept around either");
    }

    #[tokio::test]
    async fn an_invite_link_carries_a_code_not_the_token() {
        let started = start_in_app("127.0.0.1:0".parse().unwrap(), true).await.unwrap();
        let link = started.invite_url().unwrap();
        assert!(link.contains("/api/session?code="), "{link}");
        assert!(!link.contains(started.token.as_deref().unwrap()), "{link}");
        assert_ne!(started.invite_url().unwrap(), link, "a fresh code every copy");
    }

    #[tokio::test]
    async fn opening_an_invite_link_sets_the_cookie_and_spends_it() {
        let started = start_in_app("127.0.0.1:0".parse().unwrap(), true).await.unwrap();
        let link = started.invite_url().unwrap();
        let path = &link[link.find("/api/").unwrap()..];
        let get = |addr: SocketAddr, path: String| {
            tokio::task::spawn_blocking(move || {
                use std::io::{Read, Write};
                let mut stream = std::net::TcpStream::connect(addr).unwrap();
                write!(stream, "GET {path} HTTP/1.1\r\nHost: {addr}\r\nConnection: close\r\n\r\n").unwrap();
                let mut response = String::new();
                stream.read_to_string(&mut response).unwrap();
                response
            })
        };
        let first = get(started.addr, path.to_string()).await.unwrap();
        let token = started.token.as_deref().unwrap();
        assert!(first.starts_with("HTTP/1.1 303"), "{first}");
        assert!(first.contains(&format!("set-cookie: {TOKEN_COOKIE}={token};")), "{first}");
        let again = get(started.addr, path.to_string()).await.unwrap();
        assert!(again.starts_with("HTTP/1.1 403"), "{again}");
    }

    #[test]
    fn mints_a_fresh_url_safe_token_every_time() {
        let a = generate_token();
        let b = generate_token();
        assert_ne!(a, b);
        assert!(a.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_'), "{a}");
    }
}
