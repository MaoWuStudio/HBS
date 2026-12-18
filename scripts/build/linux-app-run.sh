#!/bin/sh
# SPDX-License-Identifier: MPL-2.0
set -eu
launcher=$0
if [ -L "$launcher" ]; then launcher=$(readlink -f -- "$launcher"); fi
appdir=$(CDPATH='' cd -- "$(dirname -- "$launcher")" && pwd -P)
# Only AppImage ships these directories. The Debian desktop entry uses the
# same font setup, without changing the system library or data search paths.
if [ -d "$appdir/usr/lib" ]; then
  export LD_LIBRARY_PATH="$appdir/usr/lib${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
fi
if [ -d "$appdir/usr/share" ]; then
  export XDG_DATA_DIRS="$appdir/usr/share:${XDG_DATA_DIRS:-/usr/local/share:/usr/share}"
fi
if [ -z "${FONTCONFIG_FILE:-}" ] && [ -r /etc/fonts/fonts.conf ]; then
  for config in "$appdir"/resources/document-components/linux-*/fonts.conf; do
    if [ -r "$config" ]; then export FONTCONFIG_FILE="$config"; fi
  done
fi
# WSLg advertises X11 as well as Wayland. Prefer its native surface on the
# default display, but keep explicit backends and isolated X servers intact.
if [ -n "${WSL_DISTRO_NAME:-}" ] && [ -n "${WAYLAND_DISPLAY:-}" ] &&
   [ "${XDG_SESSION_TYPE:-}" != x11 ] && [ -z "${ELECTRON_OZONE_PLATFORM_HINT:-}" ]; then
  case "${DISPLAY:-}" in
    ''|:0|:0.0)
      case "$WAYLAND_DISPLAY" in
        /*) socket=$WAYLAND_DISPLAY ;;
        *) socket=${XDG_RUNTIME_DIR:-}/$WAYLAND_DISPLAY ;;
      esac
      for arg do
        case "$arg" in
          --ozone-platform|--ozone-platform=*|--ozone-platform-hint|--ozone-platform-hint=*) socket=; break ;;
          --) break ;;
        esac
      done
      if [ -S "$socket" ]; then set -- --ozone-platform=wayland "$@"; fi
      ;;
  esac
fi
exec "$appdir/hongbaoshu-bin" "$@"
