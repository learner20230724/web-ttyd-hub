# Project and Codex history picker

When the [device bar](deployment.md#在同一个-hub-切换设备) is present, select
the target first. Open **New Session** on that device, choose Codex and a
project, then start a new conversation or resume an existing one. The selected
Hub on Linux, macOS or Windows supplies the project list, history, account
usage and session state. Matching project names on two devices remain separate.
Expand the sections to browse projects, or search by section or project name.
Pinned threads and threads filed directly under a section are selectable there.
The sidebar groups existing Hub sessions and keeps their manual order within each project.
Selecting a project immediately lists its history, most recently updated first.
The default is a blank session. Select any row to see a preview, then choose
**Resume / Open** to continue. Use search to filter by title or UUID, or load
more after 50 rows. Switching projects clears the filter and selection.
The read-only archive uses the same list without the blank-session option.
The preview contains only recent user/assistant text, never analysis, developer
instructions or tool output; text is escaped rather than rendered as HTML.

## Directory

The directory reads local project names, assignments and order from the desktop
settings database in read-only mode. For the default Codex home, Windows can
reuse its shared ProjectLayout file. On macOS the local sync worker can publish
`~/.local/share/codex-project-layout/layout.json` with section order and
membership mapped to Mac project IDs. The Hub keeps the Mac's own projects
under **项目** and reads pins, folders and history from that Mac. With no
usable shared layout it uses an unambiguous desktop view and keeps account
views separate. Refresh the directory after rearranging the desktop sidebar.

Projects may share roots or contain several folders. An explicit thread
assignment takes priority over a unique directory match. Pinned or directly
filed threads appear once. Ambiguous and older working directories stay in a
separate list. A resumed conversation always uses its original working
directory. New conversations can select a folder by name when necessary.

## Discovery

- The server reads the current account's `CODEX_HOME` (default `~/.codex`). It
  does not fetch history from other machines or change Codex configuration.
- Desktop project metadata is supplemented by project directories in Codex
  history and `HUB_CWD` (or the Hub working directory). Linux CLI-only installs
  do not require desktop metadata.
- When available, Node's built-in SQLite reader opens `state_*.sqlite` read-only.
  Older Node versions, missing databases, or incompatible databases fall back
  to rollout metadata under `sessions/`. `session_index.jsonl` supplies names.
- Archived Codex threads and subagents are excluded. Missing directories are
  filtered. Metadata is cached for up to ten seconds; refresh after this window
  to see newly created sessions. No transcript content is copied into Git.

## Resume behavior

The target validates the selected UUID, project directory and rollout metadata
before running `codex resume <UUID>` in that directory. New and resumed sessions
use the target account’s Codex approval and sandbox settings by default.
Only legacy installations that explicitly require unrestricted execution
should set `HUB_CODEX_YOLO=1` on the target. It disables both protections for
future launches. Leave it unset on new machines.

If that thread already has a Hub terminal, opening it reuses the terminal,
reconnects a stopped terminal, or restores an unexpired Hub archive. Concurrent
requests to resume the same thread in one Hub process share a single launch.
This does not detect an unrelated desktop/CLI process using the same thread;
avoid editing a conversation concurrently in separate applications.

Resume UUIDs and project directories persist across Hub restarts. Existing
ConPTY/tmux processes are reattached, not restarted. Recreating a terminated
terminal resumes its saved selected conversation. A deleted or mismatched
rollout is rejected rather than opening a different project.

## Verification and deployment

`npm test` covers discovery, SQLite/fallback readers, path validation, privacy,
pagination, API reuse, command construction and persistence. Linux integration
tests use real tmux/ttyd with a fake Codex executable, without model requests.
After `npm run build`, run `node tests/codex-picker-browser.cjs` for the dialog's
Windows/Linux API variants and mobile layout. CI runs on both operating systems.

Deploy matching backend versions on the gateway and each target. Rebuild the
gateway frontend with its configured `HUB_BASE_PATH`. Restart the Hub service
while preserving terminal workers and tmux. Verify that switching between two
devices with similarly named projects opens the selected device’s history and
working directory. See [Windows](windows.md) for native Windows targets.
