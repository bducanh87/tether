#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ENABLE_SYSTEMD=false

for arg in "$@"; do
  case "$arg" in
    --systemd) ENABLE_SYSTEMD=true ;;
    -h|--help)
      cat <<'EOF'
Tether Linux Installer (v1.0.0)

Usage:
  ./install.sh              Install for current user (~/.local/bin + desktop icon)
  sudo ./install.sh         Install system-wide (/usr/local/bin + desktop icon + systemd unit)
  sudo ./install.sh --systemd
                            Install system-wide AND enable/start tether.service immediately
EOF
      exit 0
      ;;
    *)
      echo "Unknown option: $arg (use --help)" >&2
      exit 1
      ;;
  esac
done

if [ ! -f "$SCRIPT_DIR/tether" ]; then
  echo "Error: 'tether' binary not found next to install.sh" >&2
  exit 1
fi

if [ "$(id -u)" -eq 0 ]; then
  BIN_DIR="/usr/local/bin"
  ICON_DIR="/usr/share/icons/hicolor/scalable/apps"
  APP_DIR="/usr/share/applications"

  install -Dm755 "$SCRIPT_DIR/tether" "$BIN_DIR/tether"
  install -Dm644 "$SCRIPT_DIR/tether.svg" "$ICON_DIR/tether.svg"
  sed "s|^Exec=.*|Exec=$BIN_DIR/tether --app|" "$SCRIPT_DIR/tether.desktop" > "$APP_DIR/tether.desktop"
  chmod 644 "$APP_DIR/tether.desktop"

  if [ -d /etc/systemd/system ]; then
    sed "s|^ExecStart=.*|ExecStart=$BIN_DIR/tether|" "$SCRIPT_DIR/tether.service" > /etc/systemd/system/tether.service
    chmod 644 /etc/systemd/system/tether.service
    if [ ! -f /etc/default/tether ]; then
      install -Dm644 "$SCRIPT_DIR/tether.env" /etc/default/tether
    fi
    if command -v systemctl >/dev/null 2>&1; then
      systemctl daemon-reload || true
      if [ "$ENABLE_SYSTEMD" = true ]; then
        systemctl enable --now tether.service
      fi
    fi
  fi

  command -v update-desktop-database >/dev/null 2>&1 && update-desktop-database "$APP_DIR" 2>/dev/null || true
  command -v gtk-update-icon-cache >/dev/null 2>&1 && gtk-update-icon-cache -f -t /usr/share/icons/hicolor 2>/dev/null || true

  echo "Tether installed system-wide to $BIN_DIR/tether"
  echo "  - Desktop app : Open 'Tether' in Applications menu or run: tether --app"
  if [ "$ENABLE_SYSTEMD" = true ]; then
    echo "  - Service     : Running on port 54321 (config: /etc/default/tether)"
  else
    echo "  - Server mode : sudo systemctl enable --now tether  (config: /etc/default/tether)"
  fi
else
  if [ "$ENABLE_SYSTEMD" = true ]; then
    echo "Error: --systemd requires root (run: sudo ./install.sh --systemd)" >&2
    exit 1
  fi
  BIN_DIR="${HOME}/.local/bin"
  ICON_DIR="${HOME}/.local/share/icons/hicolor/scalable/apps"
  APP_DIR="${HOME}/.local/share/applications"

  install -Dm755 "$SCRIPT_DIR/tether" "$BIN_DIR/tether"
  install -Dm644 "$SCRIPT_DIR/tether.svg" "$ICON_DIR/tether.svg"
  mkdir -p "$APP_DIR"
  sed "s|^Exec=.*|Exec=$BIN_DIR/tether --app|" "$SCRIPT_DIR/tether.desktop" > "$APP_DIR/tether.desktop"
  chmod 644 "$APP_DIR/tether.desktop"

  command -v update-desktop-database >/dev/null 2>&1 && update-desktop-database "$APP_DIR" 2>/dev/null || true

  echo "Tether installed for current user to $BIN_DIR/tether"
  case ":$PATH:" in
    *":$BIN_DIR:"*) ;;
    *) echo "Note: Add '$BIN_DIR' to your PATH (export PATH=\"\$HOME/.local/bin:\$PATH\")." ;;
  esac
  echo "  - Run now: $BIN_DIR/tether --app"
fi
