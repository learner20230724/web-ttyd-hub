#!/usr/bin/env bash
set -euo pipefail
scripts=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
app=/data-main/apps/cc-switch-web
cd "$app/cc-switch-web-0.21.0/src-tauri"
exec 9>"$app/.check-publish.lock"
flock 9
patchfile="$scripts/hub-backend-v0.21.0.patch"
if ! patch -d .. --force --reverse --dry-run -s -p1 < "$patchfile" >/dev/null 2>&1; then
  patch -d .. --batch --forward --dry-run -s -p1 < "$patchfile"
  patch -d .. --batch --forward -p1 < "$patchfile"
fi
if ! cmp -s "$scripts/hub.rs" src/services/stream_check/hub.rs; then
  install -D -m 0644 "$scripts/hub.rs" src/services/stream_check/hub.rs
fi
export CARGO_HOME=${CARGO_HOME:-/data-main/caches/cc-switch-cargo}
export CARGO_TARGET_DIR=${CARGO_TARGET_DIR:-/data-main/caches/cc-switch-target}
export CARGO_BUILD_JOBS=${CARGO_BUILD_JOBS:-2}
export CARGO_PROFILE_RELEASE_LTO=false CARGO_PROFILE_RELEASE_CODEGEN_UNITS=16
"${CARGO:-cargo}" build --release --locked --example server --no-default-features --features web-server
install -m 0755 "$CARGO_TARGET_DIR/release/examples/server" "$app/cc-switch-server-hub.next"
mv -f "$app/cc-switch-server-hub.next" "$app/cc-switch-server-hub"
install -m 0644 "$scripts/check-original.py" "$app/check-original.py"
install -m 0644 "$scripts/cc-switch-hub-check.socket" "$scripts/cc-switch-hub-check@.service" /etc/systemd/system/
install -d /etc/systemd/system/cc-switch-web.service.d
install -m 0644 "$scripts/hub-check.conf" /etc/systemd/system/cc-switch-web.service.d/hub-check.conf
systemctl daemon-reload
systemctl enable --now cc-switch-hub-check.socket
systemctl restart cc-switch-web
systemctl is-active --quiet cc-switch-web
bash "$scripts/publish-frontend.sh"
