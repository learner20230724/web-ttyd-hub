# Web TTYd Hub — Your terminal, ready to resume

[中文](README.md) · [Clipboard](docs/clipboard.md) · [Deployment](docs/deployment.md) · [AI-readable index](llms.txt)

**Start on your computer. Pick up on your phone. Close the tab while your task keeps running.**

A self-hosted **ttyd + tmux browser terminal session manager**, extending [sosopop/web-ttyd-hub](https://github.com/sosopop/web-ttyd-hub). Create named terminals, switch between installed shells, share sessions across browsers and reconnect to long-running command-line work.

New Session defaults to **Codex**, launching `codex --yolo` in tmux; Bash and other installed shells remain selectable. Codex must be installed and configured on the server and available in the Hub service's PATH. Reconnecting or restarting the Hub attaches to the existing session without relaunching Codex. Exiting Codex returns to a regular shell.

![Web terminal session interface](assets/72643b69-16e1-44ab-841f-cc1dee1b1c0b.png)

## What it solves

| Pain point | Approach |
| --- | --- |
| Too many terminal URLs and processes | Named sessions, sidebar switching and a unified HTTP/WebSocket proxy |
| Closing a tab interrupts access | tmux keeps work available across browser disconnections |
| tmux captures text selection | Optional mouse-off profile and clipboard troubleshooting |
| Too little output history | 20,000 browser scrollback lines with retained tmux history restored on reconnect |
| Distracting terminal prompts | Disabled leave confirmation and resize overlay |
| Repeated deployment setup | Loopback ttyd listeners, systemd and authenticated Caddy examples |

The upstream Hub already provides the Vue UI, session lifecycle, shell selection and proxy. This fork adds loopback binding, scrollback/prompt tuning, optional tmux settings and deployment/clipboard documentation. It uses official ttyd without patching its engine.

## Quick start

Requires Node.js 22.12+, npm, ttyd supporting `-W`, and tmux on Linux/macOS. Native Windows is unverified; use WSL.

```bash
sudo apt install ttyd tmux # macOS: brew install ttyd tmux
git clone https://github.com/learner20230724/web-ttyd-hub.git
cd web-ttyd-hub
npm ci --include=dev
npm ci --prefix frontend --include=dev
cp .env.example .env
npm run build
npm start
```

Open `http://localhost:3000`. The example uses loopback; configure authenticated HTTPS for remote access. Development: `npm run dev` (frontend 5173, backend 3000).

Configuration: `HOST` defaults to `0.0.0.0` in code, overridden to `127.0.0.1` in the example. `PORT` defaults to 3000; `TTYD_PORT_RANGE_START` / `TTYD_PORT_RANGE_END` default to 7681 / 7780.

## Native terminal scrolling

The desktop uses xterm.js with tmux control mode. Each browser scrolls independently without entering shared tmux copy mode or injecting arrow keys. In Codex Full view, scroll up to read earlier output while the live composer stays in place. You can edit a multiline draft and use Tab completion while reading. Scroll down, click the return bar, or press Esc on the keyboard or phone key strip to return to the latest output. At the bottom, Esc goes to Codex as usual.

Connections restore up to 20,000 retained history lines and screen state before streaming raw pane output. ANSI colors, IME, selection/copy and multiline bracketed paste are preserved. Paste does not append Enter. Full-screen applications keep their alternate screen and application mouse behavior. Their application state and the tmux pane geometry remain shared; browser scroll position does not. Discarded or overwritten output cannot be recovered. On phones and desktops, a running Codex session shares one xterm.js instance between Full and Live Terminal. Answers keeps its own reader and composer.

In Full, type `/` for native command hints or `/mod`, Tab, Enter to choose a model. The touch key row sends the same Tab, arrows, Escape and Enter as a keyboard. Ctrl+F or Command+F searches the current screen, scrollback and saved records. Keep scrolling above the first terminal row to read earlier records in place. Consecutive tool calls share one expandable summary with failure counts. Search also finds collapsed output. Saved replies include formatted Markdown, completion time in Beijing and duration when available. Press Escape to return to input.

On phones and desktops, Answer displays formatted text as Codex writes its final response. Scroll up or select text to pause following, then return to the latest message to resume. Hub enables this by default for new or resumed Linux terminals with a compatible Codex app-server. Existing standalone processes and providers without explicit final-answer events continue to show saved messages.

Switching views keeps Answer uploads, attachments and drafts intact. After the terminal accepts a message, its pending receipt survives a reload in the same tab until the matching conversation entry appears. The browser never resends it automatically.

Linux starts new and resumed Codex processes with `--no-alt-screen` to retain local scrollback. Existing processes keep their original display mode.

See [terminal stream architecture and tests](docs/terminal-stream.md). The original authenticated ttyd routes remain available for compatibility.

## Android client

Download the APK from the [direct download](http://42.192.115.30:8182/downloads/ttyd-hub/ttyd-hub-latest.apk) or [Releases](https://github.com/learner20230724/web-ttyd-hub/releases), enter your server URL and sign in. The lightweight Android 8+ WebView client supports touch history navigation, text selection and paste, terminal keys, and IME-aware resizing while using the live server's UI. Android 1.5 lists saved servers in the connection menu: tap to switch without logging out, with credentials encrypted separately for each origin and authentication realm. Switching leaves remote tasks running. No server credentials are embedded. M153 physical-device compatibility has not yet been verified. See [Android build and installation notes](android/README.md).

## Session ordering and pins

Drag the **⠿** handle to reorder sessions with a mouse or touch. Toggle the pin button to keep a session above ordinary sessions; reorder within each group. Focus the handle and use Up/Down for keyboard ordering, or Escape to cancel a drag. Read receipts, pins and ordering persist on the Hub and synchronize across computers, browsers and the Android app. Reading a completed reply clears its green indicator everywhere; stale receipts cannot mark a later reply as read. Clients reconcile after reconnecting, and pending operations survive a reload in the same tab/WebView. Selected sessions, drafts and reading preferences remain local. Reordering does not switch the selected session or recreate its terminal.

## Chinese names and renaming

Create sessions with Chinese text, spaces and symbols (1–80 Unicode characters after trimming; duplicate names and control characters are rejected). Empty creation names are generated automatically. Click **✎** in the sidebar to rename a running or stopped session; Enter saves and Escape cancels, with IME composition protected.

Labels are separate from stable internal IDs, so renaming preserves the terminal connection and running tasks. Other browsers receive the updated label. `POST /api/sessions` accepts a display name in `name`; responses expose a stable `name` ID and a `displayName` label. Rename via `PATCH /api/sessions/:name` with `{"name":"新的中文名称"}`. Existing ASCII IDs stay compatible. Labels, like the session list, are in memory and do not automatically survive a Hub restart; use the internal ID to reattach surviving tmux sessions.

Run `npm test` (requires ttyd and tmux) and `npm run build`.

## Copy and paste

Select text and use the browser Copy action. Common shortcuts are Ctrl+Shift+C / Ctrl+Shift+V or Cmd+C / Cmd+V; browser/OS behavior varies. Focus the terminal before pasting. Ctrl+C without a selection normally interrupts a command. Optional tmux settings disable mouse capture; application mouse mode may require Shift+drag. Mobile selection and clipboard permissions vary. There is no custom copy button or cross-device clipboard sync. See the [guide](docs/clipboard.md).

## Operational limits

Browser disconnect persistence does not imply reboot recovery. Session metadata is persisted and Hub restarts reconnect to surviving tmux panes. Deletion archives a session for 30 minutes before termination; permanent deletion terminates immediately. Retained history is restored on desktop reconnect. Keep systemd KillMode=process to preserve tasks during Hub deployment.

No built-in accounts, user isolation or fine-grained permissions: browsers share the service OS user's environment. Use an authenticated HTTPS proxy before public access.

## Discovery and attribution

Keywords: self-hosted web terminal, ttyd session manager, tmux browser terminal, mobile terminal, remote CLI, clipboard troubleshooting, command-line AI coding. [llms.txt](llms.txt) is a factual plain-text index; AI indexing/recommendations are not guaranteed.

MIT as declared in the upstream README. See [LICENSE](LICENSE) and [NOTICE](NOTICE). Thanks to sosopop and the ttyd/tmux maintainers. Independent extension, not an official ttyd release.
