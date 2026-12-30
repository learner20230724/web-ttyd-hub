# Web TTYd Hub — Your terminal, ready to resume

[中文](README.md) · [Deployment](docs/deployment.md) · [Windows](docs/windows.md) · [Clipboard](docs/clipboard.md) · [AI-readable index](llms.txt)

**Start on your computer. Pick up on your phone. Close the tab while your task keeps running.**

Web TTYd Hub is a self-hosted browser workspace for Codex and terminal sessions, extending [sosopop/web-ttyd-hub](https://github.com/sosopop/web-ttyd-hub). Linux and macOS use ttyd and tmux. Native Windows uses PowerShell with ConPTY.

**New Session** defaults to Codex. You can also choose an installed shell. Each machine uses its own Codex installation, account and permission settings. Make the executable available to the Hub service through `PATH` or set `HUB_CODEX_EXE` to its full path.

![Web terminal session interface](assets/72643b69-16e1-44ab-841f-cc1dee1b1c0b.png)

## Switch machines in one Hub

When an administrator has connected multiple machines, tap the current machine name next to the menu on your phone. A check mark identifies the active machine. Tap another name to switch or tap outside to dismiss the list. On a desktop, use the device bar. Expand a section and project to open an existing conversation or start a new one. Pinned conversations and threads filed directly in a section are selectable in place. Use the search field to narrow the directory. You can skip the first-use guide.

Each selection opens the full Hub on that machine. Projects, [Codex history](docs/codex-history.md), account usage and remaining quota, conversations, attachments and live terminals all use the selected machine's services. Available features depend on its local software and account. Files you attach go to that machine. Switching keeps running tasks on their original hosts and separates browser drafts and session selections by device.

If a machine is unavailable, check its connection and retry, or select another machine. The Hub never redirects input to a different machine. After a disconnect, check the original session before repeating a command.

### Set up device access

1. Run a Hub on each target, bound to `127.0.0.1` with a separate private `HUB_AUTH_FILE`. Keep its credentials on that machine. See [native Windows setup](docs/windows.md) for PowerShell workers and existing URL prefixes.
2. On the Linux gateway, bind the Hub to loopback and point `HUB_DEVICES_FILE` to a private configuration file. Register exactly one local entry. Give each connected target a fixed SSH alias and a fixed command that launches `server/services/hub-local.js` on that target. Configure the matching local port, authentication file and optional base path. Verify SSH host keys before connecting.
3. Put the gateway behind an authenticated HTTPS reverse proxy. For `/api/devices` and `/devices/*`, including WebSocket upgrades, discard any client-supplied `X-Hub-Device-Proxy` header and inject the configured secret only after successful authentication. Preserve the original host and origin, and set `X-Forwarded-Proto` to `https`. See the [deployment guide](docs/deployment.md) for configuration and checks.

The gateway reuses one SSH connection per active target. Only the approved Hub routes use this connection. Browser requests cannot supply an SSH destination or launch command. Anyone who can access these sessions can run commands with the target account's permissions. Restrict access accordingly.

**Codex permissions.** Leave `HUB_CODEX_YOLO` unset on new machines. The optional legacy setting `HUB_CODEX_YOLO=1` adds `--yolo` to new and resumed Codex launches on that machine, bypassing approval prompts and sandbox protections. It is unsafe for general use.

## What it solves

| Pain point | Approach |
| --- | --- |
| Too many terminal URLs and processes | Named sessions, sidebar switching and a unified HTTP/WebSocket proxy |
| Closing a tab interrupts access | tmux keeps work available across browser disconnections |
| tmux captures text selection | Optional mouse-off profile and clipboard troubleshooting |
| Too little output history | 20,000 browser scrollback lines with retained tmux history restored on reconnect |
| Distracting terminal prompts | Disabled leave confirmation and resize overlay |
| Repeated deployment setup | Loopback ttyd listeners, systemd and authenticated Caddy examples |

The upstream Hub provides the Vue interface, session lifecycle, shell selection and proxy. This fork adds device switching, Codex views, native Windows workers and scrollback controls. It uses official ttyd without patching its engine.

## Quick start

Linux and macOS require Node.js 22.12+, npm, ttyd supporting `-W`, and tmux. For native Windows, follow the [Windows guide](docs/windows.md). For Linux or macOS, open a terminal at the root of your checkout.

```bash
sudo apt install ttyd tmux # macOS: brew install ttyd tmux
npm ci --include=dev
npm ci --prefix frontend --include=dev
cp .env.example .env
npm run build
npm start
```

Open `http://localhost:3000`. The example binds to loopback. Configure authenticated HTTPS for remote access. For development, `npm run dev` starts the frontend on port 5173 and the backend on port 3000.

Set `HOST=127.0.0.1` explicitly as in the example. Without it, the application defaults to `0.0.0.0`. `PORT` defaults to 3000. The default ttyd port range is 7681–7780, controlled by `TTYD_PORT_RANGE_START` and `TTYD_PORT_RANGE_END`.

## Native terminal scrolling

The desktop uses xterm.js with tmux control mode. Each browser scrolls independently without entering shared tmux copy mode or injecting arrow keys. In Live Terminal, scroll up to read earlier output while the live composer stays in place. You can edit a multiline draft and use Tab completion while reading. Scroll down, click the return bar, or press Esc on the keyboard or phone key strip to return to the latest output. At the bottom, Esc goes to Codex as usual.

Connections restore up to 20,000 retained history lines and screen state before streaming raw pane output. ANSI colors, IME, selection/copy and multiline bracketed paste are preserved. Paste does not append Enter. Full-screen Codex uses local scrolling when records are available and passes the wheel to Codex otherwise. Other applications retain their mouse behavior. Their application state and the tmux pane geometry remain shared; browser scroll position does not. Discarded or overwritten output cannot be recovered. On phones and desktops a running Codex session has two views. Answers keeps its own reader and composer. Live Terminal opens one interactive xterm.js instance, including when restoring a previous Full preference.

In Live Terminal, type `/` for native command hints or `/mod`, Tab, Enter to choose a model. The touch key row sends the same Tab, arrows, Escape and Enter as a keyboard. Keep scrolling above the first terminal row to read earlier records in place. Consecutive tool calls share one expandable summary with failure counts. Saved replies include formatted Markdown, completion time in Beijing and duration when available. Press Escape to return to input.

On phones and desktops, Answer displays formatted text as Codex writes its final response. Scroll up or select text to pause following, then return to the latest message to resume. Hub enables this by default for new or resumed Linux terminals with a compatible Codex app-server. Existing standalone processes and providers without explicit final-answer events continue to show saved messages.

Switching views keeps Answer uploads, attachments and drafts intact. After the terminal accepts a message, its pending receipt survives a reload in the same tab until the matching conversation entry appears. The browser never resends it automatically.

Linux starts new and resumed Codex processes with `--no-alt-screen` to retain local scrollback. Existing processes keep their original display mode.

See [terminal stream architecture and tests](docs/terminal-stream.md). The original authenticated ttyd routes remain available for compatibility.

## Android client

Use the [Android download and installation instructions](android/README.md#安装与使用), enter the gateway URL and sign in. Tap the current machine name to switch machines within that Hub. The app's connection menu also lets you switch between saved servers, with credentials encrypted separately for each origin and authentication realm. The Android 8+ WebView client supports touch history navigation, text selection and paste, terminal keys and keyboard-aware resizing.

On a legacy HTTP connection, choose “切换到多机版” and copy the advertised HTTPS address. Press Android Back, choose “添加服务器”, paste the address and sign in once. Saved connections and unsent drafts stay with their original site. Transient device list failures retry in the foreground. A standalone Hub keeps its single-machine interface.

## Session ordering and pins

Drag the **⠿** handle to reorder sessions with a mouse or touch. Toggle the pin button to keep a session above ordinary sessions; reorder within each group. Focus the handle and use Up/Down for keyboard ordering, or Escape to cancel a drag. Read receipts, pins and ordering persist on the Hub and synchronize across computers, browsers and the Android app. Reading a completed reply clears its green indicator everywhere; stale receipts cannot mark a later reply as read. Clients reconcile after reconnecting, and pending operations survive a reload in the same tab/WebView. Selected sessions, drafts and reading preferences remain local. Reordering does not switch the selected session or recreate its terminal.

## Chinese names and renaming

Create sessions with Chinese text, spaces and symbols (1–80 Unicode characters after trimming; duplicate names and control characters are rejected). Empty creation names are generated automatically. Click **✎** in the sidebar to rename a running or stopped session; Enter saves and Escape cancels, with IME composition protected.

Labels are separate from stable internal IDs, so renaming preserves the terminal connection and running tasks. Other browsers receive the updated label. `POST /api/sessions` accepts a display name in `name`. Responses expose a stable `name` ID and a `displayName` label. Rename via `PATCH /api/sessions/:name` with `{"name":"新的中文名称"}`. Each Hub persists its own labels and session metadata.

Run `npm test` (requires ttyd and tmux) and `npm run build`.

## Copy and paste

Select text and use the browser Copy action. Common shortcuts are Ctrl+Shift+C / Ctrl+Shift+V or Cmd+C / Cmd+V; browser/OS behavior varies. Focus the terminal before pasting. Ctrl+C without a selection normally interrupts a command. Optional tmux settings disable mouse capture; application mouse mode may require Shift+drag. Mobile selection and clipboard permissions vary. There is no custom copy button or cross-device clipboard sync. See the [guide](docs/clipboard.md).

## Operational limits

Browser disconnect persistence does not imply reboot recovery. Session metadata is persisted and Hub restarts reconnect to surviving tmux panes. Deletion archives a session for 30 minutes before termination; permanent deletion terminates immediately. Retained history is restored on desktop reconnect. Keep systemd KillMode=process to preserve tasks during Hub deployment.

Hub sessions share the operating system account that runs the selected service. Authentication does not isolate users from one another. Keep the gateway behind an authenticated HTTPS proxy and protect the target services with separate local authentication.

## Discovery and attribution

Keywords: self-hosted web terminal, ttyd session manager, tmux browser terminal, mobile terminal, remote CLI, clipboard troubleshooting, command-line AI coding. [llms.txt](llms.txt) is a factual plain-text index; AI indexing/recommendations are not guaranteed.

MIT as declared in the upstream README. See [LICENSE](LICENSE) and [NOTICE](NOTICE). Thanks to sosopop and the ttyd/tmux maintainers. Independent extension, not an official ttyd release.
