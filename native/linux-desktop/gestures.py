# SPDX-License-Identifier: MPL-2.0
"""Translate the existing desktop gesture contract for X11 and the XDG portal."""
from contextlib import ExitStack, contextmanager
import time

from common import require

# X keysyms are also used by RemoteDesktop.NotifyKeyboardKeysym.
MODIFIERS = {'shift': 0xffe1, 'ctrl': 0xffe3, 'control': 0xffe3, 'alt': 0xffe9,
             'super': 0xffeb, 'meta': 0xffeb, 'win': 0xffeb}
KEYS = {
    **MODIFIERS, 'backspace': 0xff08, 'tab': 0xff09, 'enter': 0xff0d, 'return': 0xff0d,
    'esc': 0xff1b, 'escape': 0xff1b, 'space': 0x20, 'delete': 0xffff, 'del': 0xffff,
    'home': 0xff50, 'left': 0xff51, 'up': 0xff52, 'right': 0xff53, 'down': 0xff54,
    'pageup': 0xff55, 'pagedown': 0xff56, 'end': 0xff57, 'insert': 0xff63,
    **{f'f{i}': 0xffbd + i for i in range(1, 36)},
}
POINTER = ('click', 'double_click', 'right_click', 'hover', 'scroll', 'drag')


def symbol(char):
    if char == '\n':
        return KEYS['enter']
    if char == '\t':
        return KEYS['tab']
    require(char.isprintable(), 'Unsupported control character.')
    return ord(char) if ord(char) <= 0xff else 0x01000000 + ord(char)


def chord(names, modifiers=False):
    require(isinstance(names, list) and all(isinstance(name, str) for name in names), 'Expected key names.')
    keys = []
    for raw in names:
        name = raw.strip().lower()
        key = (MODIFIERS if modifiers else KEYS).get(name)
        if key is None:
            require(not modifiers and len(name) == 1, 'Unrecognized key or modifier.')
            key = symbol(name)
        require(key not in keys, 'A key may occur only once per chord.')
        keys.append(key)
    return keys


@contextmanager
def held(interaction, send, code):
    interaction.send(send, code, True)
    try:
        yield
    finally:
        send(code, False)


def dispatch(driver, step, start, end, interaction):
    action = step['action']
    modifiers = chord(step.get('modifiers', []), True)
    if action == 'hotkey':
        keys = chord(step.get('keys'))
        require(keys and not modifiers, 'Supply one chord in keys.')
        with ExitStack() as stack:
            for key in driver.key_sequence(keys):
                stack.enter_context(held(interaction, driver.key, key))
        return
    if action == 'type_text':
        text = step.get('text')
        require(isinstance(text, str) and not modifiers, 'Supply text without modifiers.')
        chars = [driver.key_sequence([symbol(ch)]) for ch in text + ('\n' if step.get('submit') else '')]
        for keys in chars:
            with ExitStack() as stack:
                for key in keys:
                    stack.enter_context(held(interaction, driver.key, key))
        return
    require(action in POINTER and start is not None, 'Supply a point or a current control for pointer input.')
    if action == 'drag':
        require(end is not None, 'Drag requires a destination.')
    if action == 'scroll':
        delta = step.get('scroll_delta')
        require(isinstance(delta, list) and len(delta) == 2 and all(type(v) is int for v in delta),
                'Expected scroll ticks [dx,dy].')
    driver.check_points(start, end)
    with ExitStack() as stack:
        for key in driver.key_sequence(modifiers):
            stack.enter_context(held(interaction, driver.key, key))
        interaction.send(driver.move, start)
        if action == 'hover':
            return
        if action == 'scroll':
            driver.scroll(*delta)
            return
        if action == 'drag':
            with held(interaction, driver.button, False):
                # Send intermediate motion, so applications cross their drag threshold.
                for i in range(1, 13):
                    time.sleep(1 / 100)
                    driver.move(tuple(round(a + (b - a) * i / 12) for a, b in zip(start, end)))
            return
        for index in range(2 if action == 'double_click' else 1):
            # A window manager may still be replaying the first press to the
            # focused client. Keep the physical handoff check on both clicks.
            if index:
                time.sleep(.04)
            with held(interaction, driver.button, action == 'right_click'):
                time.sleep(.02)
