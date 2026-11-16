// neo-shot: a VM-only GNOME Shell extension that takes screenshots without
// asking. GNOME 41+ lets only allowlisted callers use org.gnome.Shell.Screenshot
// (and the portal shows a dialog), so test scripts cannot capture the screen
// from outside. This extension runs inside gnome-shell, where Shell.Screenshot
// is unrestricted, and exports it on the session bus:
//
//   gdbus call --session --dest org.mumbleneo.Shot --object-path /org/mumbleneo/Shot \
//     --method org.mumbleneo.Shot.Screenshot /tmp/out.png
//
// Screenshot(path)      the whole screen, as PNG at path; returns true
// ScreenshotArea(path, x, y, w, h)
//
// It also leaves the overview GNOME opens at login, so app windows show on
// the desktop instead of as overview thumbnails.
//
// It is installed by linux/vm/provision.sh into the test VM only. Never ship it.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Shell from 'gi://Shell';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

const IFACE = `<node>
  <interface name="org.mumbleneo.Shot">
    <method name="Screenshot">
      <arg type="s" direction="in" name="path"/>
      <arg type="b" direction="out" name="ok"/>
    </method>
    <method name="ScreenshotArea">
      <arg type="s" direction="in" name="path"/>
      <arg type="i" direction="in" name="x"/>
      <arg type="i" direction="in" name="y"/>
      <arg type="i" direction="in" name="width"/>
      <arg type="i" direction="in" name="height"/>
      <arg type="b" direction="out" name="ok"/>
    </method>
  </interface>
</node>`;

export default class NeoShotExtension extends Extension {
    enable() {
        this._dbus = Gio.DBusExportedObject.wrapJSObject(IFACE, this);
        this._dbus.export(Gio.DBus.session, '/org/mumbleneo/Shot');
        this._nameId = Gio.bus_own_name_on_connection(Gio.DBus.session,
            'org.mumbleneo.Shot', Gio.BusNameOwnerFlags.REPLACE, null, null);
        if (Main.layoutManager._startingUp) {
            this._startupId = Main.layoutManager.connect('startup-complete', () => {
                Main.layoutManager.disconnect(this._startupId);
                this._startupId = 0;
                Main.overview.hide();
            });
        }
    }

    disable() {
        if (this._startupId) {
            Main.layoutManager.disconnect(this._startupId);
            this._startupId = 0;
        }
        if (this._nameId) {
            Gio.bus_unown_name(this._nameId);
            this._nameId = 0;
        }
        this._dbus?.unexport();
        this._dbus = null;
    }

    _shoot(invocation, path, start) {
        let stream;
        try {
            const file = Gio.File.new_for_path(path);
            stream = file.replace(null, false, Gio.FileCreateFlags.REPLACE_DESTINATION, null);
        } catch (e) {
            invocation.return_error_literal(Gio.IOErrorEnum, Gio.IOErrorEnum.FAILED, `${path}: ${e.message}`);
            return;
        }
        const shooter = new Shell.Screenshot();
        start(shooter, stream, (obj, res) => {
            try {
                if (obj.screenshot_area_finish && start.area)
                    obj.screenshot_area_finish(res);
                else
                    obj.screenshot_finish(res);
                stream.close(null);
                invocation.return_value(new GLib.Variant('(b)', [true]));
            } catch (e) {
                try {
                    stream.close(null);
                } catch {}
                invocation.return_error_literal(Gio.IOErrorEnum, Gio.IOErrorEnum.FAILED, e.message);
            }
        });
    }

    ScreenshotAsync([path], invocation) {
        this._shoot(invocation, path, (s, stream, cb) => s.screenshot(false, stream, cb));
    }

    ScreenshotAreaAsync([path, x, y, width, height], invocation) {
        const start = (s, stream, cb) => s.screenshot_area(x, y, width, height, stream, cb);
        start.area = true;
        this._shoot(invocation, path, start);
    }
}
