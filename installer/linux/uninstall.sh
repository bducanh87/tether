#!/usr/bin/env bash
set -euo pipefail

if [ "$(id -u)" -eq 0 ]; then
  if command -v systemctl >/dev/null 2>&1; then
    systemctl disable --now tether.service 2>/dev/null || true
  fi
  rm -f /etc/systemd/system/tether.service
  rm -f /usr/local/bin/tether
  rm -f /usr/share/icons/hicolor/scalable/apps/tether.svg
  rm -f /usr/share/applications/tether.desktop
  command -v systemctl >/dev/null 2>&1 && systemctl daemon-reload 2>/dev/null || true
  command -v update-desktop-database >/dev/null 2>&1 && update-desktop-database /usr/share/applications 2>/dev/null || true
  echo "Tether system-wide installation removed. (/etc/default/tether preserved if present.)"
else
  rm -f "${HOME}/.local/bin/tether"
  rm -f "${HOME}/.local/share/icons/hicolor/scalable/apps/tether.svg"
  rm -f "${HOME}/.local/share/applications/tether.desktop"
  command -v update-desktop-database >/dev/null 2>&1 && update-desktop-database "${HOME}/.local/share/applications" 2>/dev/null || true
  echo "Tether user installation removed."
fi
