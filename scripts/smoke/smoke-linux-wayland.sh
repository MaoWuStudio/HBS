#!/usr/bin/env bash
# SPDX-License-Identifier: MPL-2.0
# Ubuntu 24.04. This fixture never inherits a display or a bus from the user.
# Both Mutter and the simulated user see only the new 800x600 virtual monitor.
set -euo pipefail
cd "$(dirname -- "$0")/../.."
mkdir -p .tmp/test-artifacts
lab=$(mktemp -d "$PWD/.tmp/test-artifacts/wayland.XXXXXXXX")
trap 'if [[ "$lab" == "$PWD/.tmp/test-artifacts/wayland."* && ! -L "$lab" ]]; then fusermount3 -uz "$lab/doc" 2>/dev/null || fusermount -uz "$lab/doc" 2>/dev/null || true; rm -rf -- "$lab"; fi' EXIT
mkdir -p "$lab/.config/xdg-desktop-portal"
printf '[preferred]\ndefault=gnome;gtk;\n' >"$lab/.config/xdg-desktop-portal/portals.conf"

# Keep services which look for a system bus on a second private bus, too.
# Expand the address in the child shell after dbus-run-session assigns it.
# shellcheck disable=SC2016
env -i HOME="$lab" XDG_RUNTIME_DIR="$lab" PATH="$PATH" LANG=C.UTF-8 \
  XDG_CURRENT_DESKTOP=GNOME XDG_SESSION_DESKTOP=gnome XDG_SESSION_TYPE=wayland \
  LIBGL_ALWAYS_SOFTWARE=1 dbus-run-session -- bash -ec '
    export DBUS_SYSTEM_BUS_ADDRESS="$DBUS_SESSION_BUS_ADDRESS"
    unset DBUS_SESSION_BUS_ADDRESS
    exec dbus-run-session -- bash -se
  ' <<'LAB'
set -euo pipefail
pipewire >"$HOME/pipewire.log" 2>&1 &
pw=$!
wireplumber >"$HOME/wireplumber.log" 2>&1 &
wp=$!
mutter --sm-disable --headless --virtual-monitor 800x600 --wayland --no-x11 \
  --wayland-display wayland-hbs >"$HOME/mutter.log" 2>&1 &
wm=$!
trap 'kill "$wm" "$wp" "$pw" ${user_pid:+"$user_pid"} 2>/dev/null || true; wait || true' EXIT
export GDK_BACKEND=wayland WAYLAND_DISPLAY=wayland-hbs
dbus-update-activation-environment WAYLAND_DISPLAY GDK_BACKEND DBUS_SYSTEM_BUS_ADDRESS
until [[ -S "$XDG_RUNTIME_DIR/$WAYLAND_DISPLAY" ]]; do
  if ! kill -0 "$wm" 2>/dev/null; then cat "$HOME/mutter.log"; exit 1; fi
  sleep .05
done

# This process represents the test user and is separate from the HBS helper.
# Only interact with the GNOME chooser on Mutter's synthetic MetaVendor screen.
/usr/bin/python3 -IBu - <<'USER' &
import os
from pathlib import Path
import time
import gi
gi.require_version('Atspi', '2.0')
from gi.repository import Atspi, GLib

Atspi.init()


def children(node):
    for i in range(node.get_child_count()):
        child = node.get_child_at_index(i)
        if child:
            yield child


def walk(node):
    yield node
    for child in children(node):
        yield from walk(child)


def picker(title, seen):
    for app in children(Atspi.get_desktop(0)):
        if app.get_name() != 'xdg-desktop-portal-gnome':
            continue
        app.clear_cache()
        for frame in children(app):
            if frame.get_name() != title or frame.path in seen:
                continue
            frame.clear_cache()
            buttons = {(n.get_role_name(), n.get_name()): n for n in walk(frame)}
            if ('toggle button', 'MetaVendor') in buttons and ('push button', 'Share') in buttons:
                seen.add(frame.path)
                return buttons


seen = set()
for mode in ['cancel', 'deny-input', 'view', 'control', 'stop']:
    title = 'Share Screen' if mode == 'view' else 'Remote Desktop'
    while True:
        try:
            controls = picker(title, seen)
            if controls:
                break
        except GLib.Error:
            pass
        time.sleep(.05)
    if mode == 'stop':
        (Path(os.environ['HOME']) / 'picker-ready').write_text('pending')
        break
    if mode == 'control':
        assert controls['check box', 'Allow Remote Interaction'].do_action(0)
    assert controls['push button', 'Cancel' if mode == 'cancel' else 'Share'].do_action(0)
USER
user_pid=$!
export HBS_TEST_ISOLATED_WAYLAND=1 HBS_TEST_ISOLATED_PORTAL=1
node scripts/run-vitest.cjs electron/services/computer-use/linux-desktop.integration.test.ts
wait "$user_pid"
LAB
