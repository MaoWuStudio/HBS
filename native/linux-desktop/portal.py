# SPDX-License-Identifier: MPL-2.0
"""One explicit, non-persistent XDG Desktop Portal share.

A PipeWire stream is not a window identity. Never attach it to a guessed
AT-SPI target or use a monitor when the caller requested a window.
"""
import os
import secrets

import gi
from gi.repository import Gio, GLib
from PIL import Image

from common import Rejected, require
from gestures import MODIFIERS

SERVICE = 'org.freedesktop.portal.Desktop'
PATH = '/org/freedesktop/portal/desktop'
REMOTE = 'org.freedesktop.portal.RemoteDesktop'
CAST = 'org.freedesktop.portal.ScreenCast'
SESSION = 'org.freedesktop.portal.Session'
REQUEST = 'org.freedesktop.portal.Request'
SOURCES = {'window': 2, 'monitor': 1}
KEYBOARD, POINTER = 1, 2
V = GLib.Variant


def media():
    gi.require_version('Gst', '1.0')
    gi.require_version('GstApp', '1.0')
    gi.require_version('GstVideo', '1.0')
    from gi.repository import Gst, GstApp, GstVideo
    Gst.init(None)
    return Gst, GstApp, GstVideo


def call(bus, owner, path, interface, method, args=None):
    return bus.call_sync(owner, path, interface, method, args, None, Gio.DBusCallFlags.NONE, -1).unpack()


def capabilities():
    """Discovery must never create a session or trigger a consent dialog."""
    def available(interface, key):
        try:
            return call(bus, SERVICE, PATH, 'org.freedesktop.DBus.Properties', 'Get',
                        V('(ss)', (interface, key)))[0]
        except GLib.Error:
            return 0

    try:
        gst, _, _ = media()
        if not all(gst.ElementFactory.find(name) for name in ('pipewiresrc', 'appsink')):
            return {}
        bus = Gio.bus_get_sync(Gio.BusType.SESSION)
        sources = available(CAST, 'AvailableSourceTypes')
        devices = available(REMOTE, 'AvailableDeviceTypes') if sources else 0
        if devices & KEYBOARD:
            try:
                gi.require_version('Gdk', '3.0')
            except ValueError:
                devices &= ~KEYBOARD
        return {'sources': [name for name, mask in SOURCES.items() if sources & mask],
                'pointer': bool(devices & POINTER), 'keyboard': bool(devices & KEYBOARD)}
    except (GLib.Error, ImportError, ValueError):
        return {}


class FrameStream:
    """Keep only the latest negotiated frame. PipeWire may not send a new
    frame for an unchanged window. Do not persist images or map a root screen."""
    def __init__(self, fd, node, serial):
        self.fd = fd
        self.pipeline = None
        self.sample = None
        self.failed = False
        try:
            self.gst, self.app, self.video = media()
            self.pipeline = self.gst.parse_launch(
                'pipewiresrc name=source always-copy=true ! '
                'video/x-raw,format=(string){ BGRx, BGRA, RGBx, RGBA, xRGB, ARGB, xBGR, ABGR, RGB, BGR } ! '
                'appsink name=frames max-buffers=1 drop=true sync=false')
            source = self.pipeline.get_by_name('source')
            source.set_property('fd', fd)
            if serial is not None:
                source.set_property('target-object', str(serial))
            else:
                source.set_property('path', str(node))
            self.sink = self.pipeline.get_by_name('frames')
            self.bus = self.pipeline.get_bus()
            self.bus.add_signal_watch()
            self.bus.connect('message::error', self._stop)
            self.bus.connect('message::eos', self._stop)
            if self.pipeline.set_state(self.gst.State.PLAYING) == self.gst.StateChangeReturn.FAILURE:
                raise Rejected('ERR_CAPTURE_UNAVAILABLE', 'Cannot start the selected PipeWire stream.')
        except BaseException:
            self.close()
            raise

    def _stop(self, *_):
        self.failed = True

    def read(self, ensure_open):
        # Wake the main context for the first frame, stream errors and revocation.
        context = GLib.MainContext.default()

        def ready(_sink):
            context.wakeup()
            return self.gst.FlowReturn.OK

        handler = self.sink.connect('new-sample', ready)
        self.sink.set_property('emit-signals', True)
        try:
            while True:
                ensure_open()
                if self.failed:
                    raise Rejected('ERR_CAPTURE_UNAVAILABLE', 'Shared stream ended or could not be read.')
                self.sample = self.app.AppSink.try_pull_sample(self.sink, 0) or self.sample
                if self.sample is not None:
                    break
                context.iteration(True)
        finally:
            self.sink.set_property('emit-signals', False)
            self.sink.disconnect(handler)
        info = self.video.VideoInfo.new_from_caps(self.sample.get_caps())
        buf = self.sample.get_buffer()
        meta = self.video.buffer_get_video_meta(buf)
        stride = meta.stride[0] if meta else info.stride[0]
        offset = meta.offset[0] if meta else info.offset[0]
        # Inspect the source buffer before conversion. Some compositors emit
        # metadata-only packets. They must never become uninitialized pixels.
        layout = info.finfo.name.upper().replace('A', 'X')
        row_bytes = info.width * len(layout)
        required = stride * (info.height - 1) + row_bytes
        if (stride < row_bytes or buf.get_size() < offset + required
                or buf.has_flags(self.gst.BufferFlags.CORRUPTED)):
            raise Rejected('ERR_CAPTURE_UNAVAILABLE', 'The portal did not provide a complete video frame.')
        return Image.frombytes('RGB', (info.width, info.height),
                               buf.extract_dup(offset, required), 'raw', layout, stride)

    def close(self):
        if self.pipeline:
            self.pipeline.set_state(self.gst.State.NULL)
            if hasattr(self, 'bus'):
                self.bus.remove_signal_watch()
            self.pipeline = None
        self.sample = None
        if self.fd >= 0:
            os.close(self.fd)
            self.fd = -1


class Share:
    def __init__(self, source, requested_devices):
        require(source in SOURCES, 'Select a window or a monitor.')
        self.source = source
        self.requested_devices = requested_devices
        self.handle = 'portal:' + secrets.token_hex(16)
        self.session = None
        self.closed = False
        self.stream = None
        self.listeners = []
        self.bus = Gio.bus_get_sync(Gio.BusType.SESSION)
        proxy = Gio.DBusProxy.new_sync(self.bus, Gio.DBusProxyFlags.DO_NOT_LOAD_PROPERTIES, None,
                                       SERVICE, PATH, CAST, None)
        self.owner = proxy.get_name_owner()
        if not self.owner:
            raise Rejected('ERR_PORTAL_UNAVAILABLE', 'The desktop sharing portal is unavailable.')
        try:
            self.listeners.append(self.bus.signal_subscribe(
                'org.freedesktop.DBus', 'org.freedesktop.DBus', 'NameOwnerChanged',
                '/org/freedesktop/DBus', SERVICE, Gio.DBusSignalFlags.NONE, self._closed))
            self._start()
        except BaseException:
            self.close()
            raise

    def _closed(self, *_):
        self.closed = True

    def ensure_open(self, selecting=False):
        context = GLib.MainContext.default()
        while context.pending():
            context.iteration(False)
        if self.closed or self.bus.is_closed():
            # Backends may close the session just before the cancellation
            # response to Start. No share exists until the user has selected it.
            if selecting:
                raise Rejected('ERR_SHARE_CANCELLED', 'Source selection ended without a grant. Do not retry automatically.')
            raise Rejected('ERR_SHARE_ENDED', 'The desktop share has ended. Do not restart it automatically.')

    def _request(self, interface, method, signature='', args=(), **options):
        # Subscribe before dispatch. A fast response can precede the method reply.
        token = 'hbs' + secrets.token_hex(16)
        sender = self.bus.get_unique_name()[1:].replace('.', '_')
        path = f'{PATH}/request/{sender}/{token}'
        responses = {}

        def response(_bus, _sender, object_path, _iface, _signal, value, *_):
            responses[object_path] = value.unpack()

        sub = self.bus.signal_subscribe(self.owner, REQUEST, 'Response', None, None,
                                        Gio.DBusSignalFlags.NONE, response)
        try:
            options['handle_token'] = V('s', token)
            path, = call(self.bus, self.owner, PATH, interface, method,
                         V(f'({signature}a{{sv}})', (*args, options)))
            while path not in responses:
                self.ensure_open(selecting=method == 'Start')
                if path not in responses:
                    GLib.MainContext.default().iteration(True)
            status, result = responses[path]
            if status:
                if status == 1:
                    raise Rejected('ERR_SHARE_CANCELLED', 'Desktop sharing was cancelled. Do not retry automatically.')
                raise Rejected('ERR_SHARE_DENIED', 'The desktop did not grant this share.')
            return result
        finally:
            self.bus.signal_unsubscribe(sub)
            if path not in responses and not self.closed:
                try:
                    call(self.bus, self.owner, path, REQUEST, 'Close')
                except GLib.Error:
                    pass

    def _start(self):
        interface = REMOTE if self.requested_devices else CAST
        result = self._request(interface, 'CreateSession', session_handle_token=V('s', 'hbs' + secrets.token_hex(16)))
        self.session = result['session_handle']
        self.listeners.append(self.bus.signal_subscribe(
            self.owner, SESSION, 'Closed', self.session, None, Gio.DBusSignalFlags.NONE, self._closed))
        if self.requested_devices:
            self._request(REMOTE, 'SelectDevices', 'o', (self.session,), types=V('u', self.requested_devices))
        self._request(CAST, 'SelectSources', 'o', (self.session,),
                      types=V('u', SOURCES[self.source]), multiple=V('b', False))
        result = self._request(interface, 'Start', 'os', (self.session, ''))
        streams = result.get('streams', [])
        if len(streams) != 1:
            raise Rejected('ERR_SHARE_DENIED', 'Select exactly one source.')
        self.node, props = streams[0]
        if props.get('source_type') != SOURCES[self.source]:
            raise Rejected('ERR_SHARE_DENIED', 'The portal did not confirm the requested source type.')
        self.devices = result.get('devices', 0) & self.requested_devices
        if self.requested_devices and not self.devices:
            raise Rejected('ERR_SHARE_DENIED', 'The portal did not grant input control.')
        self.logical_size = props.get('logical_size') or props.get('size')
        response, fds = self.bus.call_with_unix_fd_list_sync(
            self.owner, PATH, CAST, 'OpenPipeWireRemote', V('(oa{sv})', (self.session, {})), None,
            Gio.DBusCallFlags.NONE, -1, None)
        self.stream = FrameStream(fds.get(response.unpack()[0]), self.node, props.get('pipewire-serial'))
        self.frame_size = self.capture().size

    def capture(self):
        frame = self.stream.read(self.ensure_open)
        self.ensure_open()
        return frame

    def close(self):
        if self.session and not self.closed:
            try:
                call(self.bus, self.owner, self.session, SESSION, 'Close')
            except GLib.Error:
                pass
        self.closed = True
        for sub in self.listeners:
            self.bus.signal_unsubscribe(sub)
        self.listeners.clear()
        if self.stream:
            self.stream.close()
            self.stream = None

    def _notify(self, device, method, signature, *args):
        self.ensure_open()
        if not self.devices & device:
            raise Rejected('ERR_SHARE_DENIED', 'Input device not granted by the portal.')
        call(self.bus, self.owner, PATH, REMOTE, 'Notify' + method,
             V('(oa{sv}' + signature + ')', (self.session, {}, *args)))

    def key_sequence(self, keys):
        if keys and not self.devices & KEYBOARD:
            raise Rejected('ERR_SHARE_DENIED', 'The keyboard was not granted.')
        if not keys:
            return []
        # Mutter maps NotifyKeyboardKeysym to a physical key without the
        # level modifiers. Resolve the actual seat keymap so "A!" stays "A!".
        gi.require_version('Gdk', '3.0')
        from gi.repository import Gdk
        display = Gdk.Display.get_default()
        if not display:
            raise Rejected('ERR_INPUT_UNAVAILABLE', 'Cannot read the Wayland keymap.')
        keymap = Gdk.Keymap.get_for_display(display)

        def binding(symbol):
            _, entries = keymap.get_entries_for_keyval(symbol)
            for entry in entries:
                if entry.group == 0 and entry.level in (0, 1) and entry.keycode >= 8:
                    # Wayland xkbcommon keycodes have the evdev offset.
                    return entry.keycode - 8, entry.level
            raise Rejected('ERR_INVALID_ARGS', 'Unmapped key. Use an editable AT-SPI ref for text.')

        result = []
        for symbol in keys:
            code, level = binding(symbol)
            if level:
                shift, _ = binding(MODIFIERS['shift'])
                if shift not in result:
                    result.append(shift)
            require(code not in result, 'Duplicate physical key.')
            result.append(code)
        return result

    def check_points(self, start, end):
        if not self.devices & POINTER:
            raise Rejected('ERR_SHARE_DENIED', 'The pointer was not granted.')

    def move(self, point):
        # Use stream logical coordinates, not screen offsets or buffer pixels.
        size = self.logical_size or self.frame_size
        x, y = (value * logical / pixels for value, logical, pixels in zip(point, size, self.frame_size))
        self._notify(POINTER, 'PointerMotionAbsolute', 'udd', self.node, x, y)

    def button(self, right, pressed):
        self._notify(POINTER, 'PointerButton', 'iu', 0x111 if right else 0x110, int(pressed))

    def key(self, code, pressed):
        self._notify(KEYBOARD, 'KeyboardKeycode', 'iu', code, int(pressed))

    def scroll(self, dx, dy):
        if dx:
            self._notify(POINTER, 'PointerAxisDiscrete', 'ui', 1, dx)
        if dy:
            self._notify(POINTER, 'PointerAxisDiscrete', 'ui', 0, -dy)
