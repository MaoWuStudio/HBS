# SPDX-License-Identifier: MPL-2.0
"""AT-SPI discovery and strictly object-directed actions on both Linux desktops."""
import html
import json

import gi
gi.require_version('Atspi', '2.0')
from gi.repository import Atspi, GLib

from common import Rejected, require

STATE = Atspi.StateType
ROLES = {'push_button': 'button', 'check_box': 'checkbox', 'text': 'edit',
         'radio_button': 'radio', 'combo_box': 'combobox', 'page_tab': 'tab_item'}
CHECKABLE = ('checkbox', 'toggle_button', 'check_menu_item')


def children(node):
    for index in range(node.get_child_count()):
        try:
            child = node.get_child_at_index(index)
            if child:
                yield child
        except GLib.Error:
            continue


def frames(pid=None):
    desktop = Atspi.get_desktop(0)
    if not desktop:
        return
    for app in children(desktop):
        try:
            app_pid = app.get_process_id()
            if not app_pid or (pid is not None and app_pid != pid):
                continue
            app.clear_cache()
            for frame in children(app):
                try:
                    frame.clear_cache()
                    if frame.get_process_id() == app_pid and 'Component' in frame.get_interfaces():
                        yield frame
                except GLib.Error:
                    continue
        except GLib.Error:
            continue


def identity(node):
    # Object paths are local to each accessibility bus connection.
    return node.app.bus_name, node.path


def box(rect, canvas):
    left, top, width, height = canvas
    return [round(1000 * (rect.x - left) / width), round(1000 * (rect.y - top) / height),
            round(1000 * (rect.x + rect.width - left) / width), round(1000 * (rect.y + rect.height - top) / height)]


def canvas_bounds(frame, pixels, decorations):
    # GTK 4 can report a screen origin of (0,0) for every control. Qt may
    # include the window origin even for WINDOW coordinates. Use one logical
    # frame for the whole tree, independent of the X11 pixmap scale.
    rect = frame.get_extents(Atspi.CoordType.WINDOW)
    if rect.width <= 0 or rect.height <= 0:
        return None
    if decorations and (rect.x < 0 or rect.y < 0):
        # GTK 3 reports window-manager borders outside the X11 client area.
        left, right, top, bottom = decorations
        width, height = pixels
        sx = (width + left + right) / rect.width
        sy = (height + top + bottom) / rect.height
        if abs(rect.x + left / sx) <= 1 and abs(rect.y + top / sy) <= 1:
            return 0, 0, width / sx, height / sy
    return rect.x, rect.y, rect.width, rect.height


def read_controls(frame, row, decorations=None):
    canvas = canvas_bounds(frame, row['bounds_px'][2:], decorations)
    if not canvas:
        return []
    nodes = []
    stack, seen = [(frame, None)], set()
    while stack:
        node, parent = stack.pop()
        try:
            node.clear_cache()
            key = identity(node)
            if key in seen or node.get_process_id() != row['pid']:
                continue
            seen.add(key)
            states = node.get_state_set()
            if not states.contains(STATE.SHOWING) or node.get_role() == Atspi.Role.PASSWORD_TEXT:
                continue
            interfaces = node.get_interfaces()
            index = None
            if 'Component' in interfaces:
                rect = node.get_extents(Atspi.CoordType.WINDOW)
                if rect.width > 0 and rect.height > 0:
                    role = node.get_role().value_nick.replace('-', '_')
                    role = ROLES.get(role, role)
                    name = node.get_name() or ''
                    try:
                        aid = node.get_accessible_id() or ''
                    except (AttributeError, GLib.Error):
                        aid = ''
                    flags = []
                    if role in CHECKABLE or role == 'radio':
                        flags.append('mixed' if states.contains(STATE.INDETERMINATE) else
                                     'checked' if states.contains(STATE.CHECKED) else 'unchecked')
                    for flag, state in [('selected', STATE.SELECTED), ('focused', STATE.FOCUSED),
                                        ('expanded', STATE.EXPANDED)]:
                        if states.contains(state):
                            flags.append(flag)
                    # GTK 4 exposes SENSITIVE without ENABLED for usable controls.
                    if not (states.contains(STATE.ENABLED) or states.contains(STATE.SENSITIVE)):
                        flags.append('disabled')
                    value = None
                    if 'Text' in interfaces and states.contains(STATE.EDITABLE):
                        try:
                            # GTK 4 treats -1 as an empty range on some entries.
                            value = Atspi.Text.get_text(node, 0, node.get_character_count())
                        except GLib.Error:
                            pass
                    index = len(nodes)
                    nodes.append({'node': node, 'parent': parent, 'key': (key, role, name, aid),
                                  'role': role, 'name': name, 'automation_id': aid,
                                  'box': box(rect, canvas), 'flags': flags, 'value': value})
            stack.extend((child, index if index is not None else parent) for child in reversed(list(children(node))))
        except GLib.Error:
            continue
    return nodes


def select(nodes, selector):
    require(isinstance(selector, dict) and selector.keys() <= {'name', 'role', 'automation_id', 'index'},
            'Specify a control name, role or automation_id.')
    fields = {k: v for k, v in selector.items() if k != 'index'}
    require(fields and all(isinstance(v, str) and v for v in fields.values()), 'An empty selector is ambiguous.')
    matches = [node for node in nodes if all(node[k] == v for k, v in fields.items())]
    index = selector.get('index', 0)
    require(type(index) is int and index >= 0, 'Invalid selector index.')
    if index >= len(matches) or (len(matches) > 1 and 'index' not in selector):
        raise Rejected('ERR_STALE_REF', 'No unique matching control. Observe again or select by index.')
    return matches[index]


def quote(value):
    return json.dumps(html.escape(' '.join(value.splitlines()), quote=False), ensure_ascii=False)


def describe(item):
    role = item['role']
    coords = ','.join(map(str, item['box']))
    parts = [f'[{role}] [{coords}]', quote(item['name'])]
    if item['automation_id']:
        parts.append('aid=' + quote(item['automation_id']))
    if item['value'] is not None:
        parts.append('val=' + quote(item['value']))
    if item['flags']:
        parts.append('{' + ','.join(item['flags']) + '}')
    return ' '.join(parts)


def perform(item, step, interaction):
    node, action = item['node'], step['action']
    if 'disabled' in item['flags']:
        raise Rejected('ERR_STALE_REF', 'Target is disabled.')
    interfaces = node.get_interfaces()
    actions = [(node.get_action_name(i) or '').lower()
               for i in range(node.get_n_actions())] if 'Action' in interfaces else []
    if action in ('set_value', 'type_text') and 'EditableText' in interfaces and 'Text' in interfaces:
        text = step.get('text')
        require(isinstance(text, str) and '\x00' not in text and (not step.get('submit') or 'activate' in actions),
                'Invalid text or unsupported submit action.')
        if action == 'set_value':
            accepted = interaction.send(node.set_text_contents, text)
        else:
            caret = node.get_caret_offset()
            if caret < 0:
                raise Rejected('ERR_STALE_REF', 'No valid insertion position.')
            accepted = interaction.send(node.insert_text, caret, text, len(text.encode('utf-8')))
        if accepted and step.get('submit'):
            accepted = node.do_action(actions.index('activate'))
        return accepted
    if action in ('check', 'uncheck'):
        require(item['role'] in CHECKABLE, 'A checkable control is required.')
        if ('checked' if action == 'check' else 'unchecked') in item['flags']:
            return True
    if action in ('check', 'uncheck', 'click'):
        for verb in ('click', 'press', 'activate', 'toggle'):
            if verb in actions:
                return interaction.send(node.do_action, actions.index(verb))
    raise Rejected('ERR_INVALID_ARGS', 'This action is unavailable on the selected AT-SPI control.')
