# Windows native terminals

Windows uses PowerShell and node-pty/ConPTY instead of tmux/ttyd. Linux keeps
the native terminal stream and independent scrolling implementation.

## Requirements and configuration

- Install Node.js, npm, PowerShell and Codex CLI. Python is needed for optional
  Codex activity detection (`HUB_PYTHON` can select its executable).
- Install root and frontend dependencies with `npm ci` in each directory.
  Building node-pty from source may require the Windows C++ build tools.
- Configure `HUB_AUTH_FILE` before starting. Windows refuses to start without it.
  The private JSON file contains `salt`, `hash`, and `cookieKey` strings. Generate
  an independent random salt and cookie key. The adapter requires at least
  16 characters in `cookieKey`. Use 32 random bytes encoded as hex. Store
  `hash` as the hexadecimal SHA-256 of
  `salt + base64(UTF8(username + ':' + password))`. Never commit that file.
- Set `HOST=127.0.0.1` and expose the service only behind an authenticated HTTPS
  reverse proxy. Set `HUB_ALLOWED_ORIGINS` to the exact trusted origin(s),
  comma-separated. The proxy must set `X-Forwarded-Proto` correctly.
- Optional: `HUB_BASE_PATH` for a URL prefix (use the same value during frontend
  build and server startup), `HUB_STATE_FILE`, `HUB_PUBLIC_DIR`, `HUB_CWD`,
  `HUB_POWERSHELL`, and `HUB_CODEX_EXE`.
- Run `npm run build`, then `npm start` with the configured environment.

## Connect a Windows target

Choose the Windows device in the [gateway device bar](deployment.md#在同一个-hub-切换设备)
to use its complete Hub. Its PowerShell sessions, projects, Codex history,
usage, chat and attachments run under the selected Windows service account.

1. Keep the Windows Hub running on `127.0.0.1`. Set `HUB_AUTH_FILE` to an
   absolute local path and restrict the file to the accounts running the Hub
   and the local adapter. Include `http://127.0.0.1:3100` in
   `HUB_ALLOWED_ORIGINS` when using port 3100. Match this origin to your port
   even if the Hub has a URL prefix. The public login stays on the gateway.
2. Register a fixed SSH alias and a fixed command on the Linux gateway.
   The command can point to a local script such as `C:\HubLink\run.cmd`.
   Give write access only to the administrator managing that script. Example
   for a Hub already mounted at `/workspace` on port 3100:

```bat
@echo off
"C:\Program Files\nodejs\node.exe" "C:\Tools\Hub\server\services\hub-local.js" 3100 "C:\HubLink\auth.json" /workspace
```

3. Set the selected device’s `base` to `/workspace` in the gateway configuration.
   This must match the Windows service’s `HUB_BASE_PATH` and the script's
   last argument. For a root mount, omit all three. The script starts the
   adapter when the gateway connects. It needs a clean standard output stream
   and an already running Windows Hub.
4. Verify that an unauthenticated request to the local session endpoint
   returns 401. Sign in at the gateway, select the Windows device and run
   `hostname` and `Get-Location` in a PowerShell terminal. Switch away and
   back, then check that the working directory and session still match.

## Codex and session lifetime

New and resumed sessions use the target account’s Codex sandbox and approval
settings. Leave `HUB_CODEX_YOLO` unset on new devices. An existing installation
that explicitly needs its legacy behavior can set `HUB_CODEX_YOLO=1` on
that machine. This disables both protections for new Codex processes.
Programs retain the Windows account’s permissions.

The picker reads local project metadata, existing history directories and
`HUB_CWD`. Missing directories and unlisted launch paths are rejected.
See [project and history selection](codex-history.md).

Workers own their ConPTY processes independently. Closing the browser,
reconnecting, stopping access, or restarting the Hub does not end the shell.
Permanent session removal terminates its worker. Rebooting Windows or logging
out does not preserve running programs. Worker startup changes apply to new
sessions, not to existing Codex processes.

Keep `.env`, `data/`, worker secrets, session history, deployment credentials,
and machine-specific supervisor/tunnel configuration out of Git.

## Verification

`npm test` runs the portable tests plus Windows project and launch-command
regressions. Tests requiring Linux tmux/ttyd are excluded or explicitly skipped
on Windows. Unit tests do not replace authenticated end-to-end checks of a real
ConPTY terminal and its reverse proxy.
