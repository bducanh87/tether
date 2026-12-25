#!/usr/bin/env bash
set -euo pipefail

# Builds both:
#   1. dist/tether_<VERSION>_amd64.deb         (Debian / Ubuntu native installer)
#   2. dist/tether-<VERSION>-linux-x86_64.tar.gz (Universal Linux static binary + install.sh)
#
# Usage: ./build-packages.sh <path-to-static-tether-binary> <output-dir> [version]

BIN_PATH="${1:?Provide path to compiled static linux x86_64 tether binary}"
OUT_DIR="${2:?Provide output directory}"
VERSION="${3:-1.3.0}"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "$SCRIPT_DIR/../.." && pwd)"
ICON_PATH="$ROOT_DIR/web/assets/icon.svg"
README_PATH="$ROOT_DIR/README.md"

mkdir -p "$OUT_DIR"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

# ---------------------------------------------------------------------------
# 1. Build Debian / Ubuntu .deb package (tether_<version>_amd64.deb)
# ---------------------------------------------------------------------------
DEB_ROOT="$WORK/deb"
mkdir -p \
  "$DEB_ROOT/DEBIAN" \
  "$DEB_ROOT/usr/bin" \
  "$DEB_ROOT/usr/share/applications" \
  "$DEB_ROOT/usr/share/icons/hicolor/scalable/apps" \
  "$DEB_ROOT/usr/share/doc/tether" \
  "$DEB_ROOT/lib/systemd/system" \
  "$DEB_ROOT/etc/default"

install -m 755 "$BIN_PATH" "$DEB_ROOT/usr/bin/tether"
install -m 644 "$ICON_PATH" "$DEB_ROOT/usr/share/icons/hicolor/scalable/apps/tether.svg"
sed 's|^Exec=.*|Exec=/usr/bin/tether --app|' "$SCRIPT_DIR/tether.desktop" > "$DEB_ROOT/usr/share/applications/tether.desktop"
chmod 644 "$DEB_ROOT/usr/share/applications/tether.desktop"
install -m 644 "$SCRIPT_DIR/tether.service" "$DEB_ROOT/lib/systemd/system/tether.service"
install -m 644 "$SCRIPT_DIR/tether.env" "$DEB_ROOT/etc/default/tether"
[ -f "$README_PATH" ] && install -m 644 "$README_PATH" "$DEB_ROOT/usr/share/doc/tether/README.md"
install -Dm644 -t "$DEB_ROOT/usr/share/doc/tether/docs/screenshots" "$ROOT_DIR"/docs/screenshots/*.png

INSTALLED_KB="$(du -sk "$DEB_ROOT" | awk '{print $1}')"

cat > "$DEB_ROOT/DEBIAN/control" <<EOF
Package: tether
Version: ${VERSION}
Section: net
Priority: optional
Architecture: amd64
Installed-Size: ${INSTALLED_KB}
Maintainer: ANHBUI1987 <bducanh87@gmail.com>
Homepage: https://github.com/bducanh87/tether
Description: Post-Quantum P2P E2EE File Transfer & Live Workspace
 Tether is an ultra-lightweight, zero-cloud single-binary peer-to-peer
 file transfer, LAN Radar, live media preview, E2EE chat/code clipboard,
 and screen sharing workspace secured by hybrid X-Wing (ML-KEM-768 + X25519).
EOF

cat > "$DEB_ROOT/DEBIAN/conffiles" <<'EOF'
/etc/default/tether
EOF

cat > "$DEB_ROOT/DEBIAN/postinst" <<'EOF'
#!/bin/sh
set -e
if [ -d /run/systemd/system ] && command -v systemctl >/dev/null 2>&1; then
  systemctl daemon-reload || true
  if systemctl is-active --quiet tether.service 2>/dev/null; then
    systemctl restart tether.service || true
  fi
fi
command -v update-desktop-database >/dev/null 2>&1 && update-desktop-database /usr/share/applications 2>/dev/null || true
command -v gtk-update-icon-cache >/dev/null 2>&1 && gtk-update-icon-cache -f -t /usr/share/icons/hicolor 2>/dev/null || true
echo "Tether installed! Run 'tether --app' for desktop mode, or 'sudo systemctl enable --now tether' for server mode."
EOF
chmod 755 "$DEB_ROOT/DEBIAN/postinst"

cat > "$DEB_ROOT/DEBIAN/prerm" <<'EOF'
#!/bin/sh
set -e
if [ "$1" = "remove" ] && [ -d /run/systemd/system ] && command -v systemctl >/dev/null 2>&1; then
  systemctl stop tether.service 2>/dev/null || true
  systemctl disable tether.service 2>/dev/null || true
fi
EOF
chmod 755 "$DEB_ROOT/DEBIAN/prerm"

cat > "$DEB_ROOT/DEBIAN/postrm" <<'EOF'
#!/bin/sh
set -e
if [ -d /run/systemd/system ] && command -v systemctl >/dev/null 2>&1; then
  systemctl daemon-reload || true
fi
command -v update-desktop-database >/dev/null 2>&1 && update-desktop-database /usr/share/applications 2>/dev/null || true
EOF
chmod 755 "$DEB_ROOT/DEBIAN/postrm"

DEB_FILE="$OUT_DIR/tether_${VERSION}_amd64.deb"
dpkg-deb --root-owner-group --build "$DEB_ROOT" "$DEB_FILE"

# ---------------------------------------------------------------------------
# 2. Build Universal Linux tarball (tether-<version>-linux-x86_64.tar.gz)
# ---------------------------------------------------------------------------
TAR_DIR="$WORK/tether-${VERSION}-linux-x86_64"
mkdir -p "$TAR_DIR"
install -m 755 "$BIN_PATH" "$TAR_DIR/tether"
install -m 755 "$SCRIPT_DIR/install.sh" "$TAR_DIR/install.sh"
install -m 755 "$SCRIPT_DIR/uninstall.sh" "$TAR_DIR/uninstall.sh"
install -m 644 "$ICON_PATH" "$TAR_DIR/tether.svg"
install -m 644 "$SCRIPT_DIR/tether.desktop" "$TAR_DIR/tether.desktop"
install -m 644 "$SCRIPT_DIR/tether.service" "$TAR_DIR/tether.service"
install -m 644 "$SCRIPT_DIR/tether.env" "$TAR_DIR/tether.env"
[ -f "$README_PATH" ] && install -m 644 "$README_PATH" "$TAR_DIR/README.md"
install -Dm644 -t "$TAR_DIR/docs/screenshots" "$ROOT_DIR"/docs/screenshots/*.png

cat > "$TAR_DIR/README-LINUX.txt" <<EOF
Tether v${VERSION} for Linux (x86_64 Static Binary - zero glibc/musl dependency)
================================================================================

Quick Run (no install):
  ./tether --app

Install for current user (~/.local/bin + Application Menu icon):
  ./install.sh

Install system-wide (/usr/local/bin + Application Menu icon + systemd unit):
  sudo ./install.sh

Install system-wide AND start background server on port 54321:
  sudo ./install.sh --systemd

Uninstall:
  ./uninstall.sh        (or: sudo ./uninstall.sh)

Custom Domain / Reverse Proxy:
  tether --public-url https://tether.example.com --trust-proxy
EOF

TAR_FILE="$OUT_DIR/tether-${VERSION}-linux-x86_64.tar.gz"
tar -C "$WORK" -czf "$TAR_FILE" "tether-${VERSION}-linux-x86_64"

echo "Built: $DEB_FILE"
echo "Built: $TAR_FILE"
