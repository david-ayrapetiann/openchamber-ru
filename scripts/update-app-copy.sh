#!/usr/bin/env bash
# Makes a user-owned copy of the installed OpenChamber desktop app and points
# the menu entry at it, so the RU extension can patch its web-dist.
#
# Why: the package openchamber-desktop-bin lives in /opt under root, and the
# extension cannot write there. The desktop app also ignores
# OPENCHAMBER_DIST_DIR (its main resolves web-dist from resources), so a
# shadow dist is not read by the app. A user-owned copy of the whole app is
# the only writable place the app will actually serve from.
#
# Run after every OpenChamber package update: the script refreshes the copy
# from /opt (only changed files are rewritten), and the extension re-applies
# the translation on the next app start.
set -euo pipefail

SRC=/opt/openchamber-desktop-bin
DST="$HOME/.local/opt/openchamber-desktop-bin"
DESKTOP="$HOME/.local/share/applications/openchamber-desktop.desktop"

if [ ! -d "$SRC" ]; then
  echo "not found: $SRC (another install layout?)" >&2
  exit 1
fi

mkdir -p "$(dirname "$DST")"
if command -v rsync >/dev/null 2>&1; then
  rsync -a --delete "$SRC/" "$DST/"
else
  rm -rf "$DST"
  cp -a "$SRC" "$DST"
fi
chmod -R u+w "$DST/resources/web-dist" 2>/dev/null || true

mkdir -p "$(dirname "$DESKTOP")"
cat > "$DESKTOP" <<EOF
[Desktop Entry]
Name=OpenChamber
Exec=$DST/openchamber %U
MimeType=x-scheme-handler/openchamber;
Terminal=false
Type=Application
Icon=openchamber
StartupWMClass=openchamber
Comment=Agentic Development Environment based on OpenCode AI agent
Categories=Development;
EOF

echo "app copy: $DST"
echo "launcher: $DESKTOP"
echo "Now quit OpenChamber (tray → Quit) and start it from the menu."
