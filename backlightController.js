// -*- mode: js; js-indent-level: 4; indent-tabs-mode: nil -*-
// Asynchronous hardware backlight controller:
// - Internal laptop screen via org.cinnamon.SettingsDaemon.Power.Screen D-Bus
// - Optional external monitors via async, strictly debounced ddcutil subprocesses
// Zero synchronous IPC calls.

const Gio = imports.gi.Gio;
const GLib = imports.gi.GLib;

const POWER_BUS_NAME = 'org.cinnamon.SettingsDaemon.Power';
const POWER_OBJ_PATH = '/org/cinnamon/SettingsDaemon/Power';
const POWER_SCREEN_IFACE = 'org.cinnamon.SettingsDaemon.Power.Screen';
const DBUS_TIMEOUT_MS = 5000;
const SELF_SET_GRACE_MS = 1200;
const DDC_DEBOUNCE_MS = 600;

var BacklightController = class BacklightController {
    constructor(options) {
        this._opts = options || {};
        this._destroyed = false;

        this._proxy = null;
        this._proxySignalId = 0;
        this._available = false;

        this._lastWrittenHwPct = null;
        this._lastSelfSetMs = 0;
        this._yieldedToUser = false;
        this._hwWriteInFlight = false;
        this._pendingHwPct = null;

        this._ddcutilPath = null;
        this._ddcDisplayIds = []; // [1, 2, ...]
        this._ddcDetectInFlight = false;
        this._ddcDebounceId = 0;
        this._ddcWriteInFlight = false;
        this._ddcPendingPct = null;
    }

    _logWarn(msg) {
        if (typeof global !== 'undefined' && typeof global.logWarning === 'function')
            global.logWarning(`[night-light-plus] ${msg}`);
    }

    start() {
        if (this._destroyed)
            return;

        try {
            this._ddcutilPath = GLib.find_program_in_path('ddcutil');
        } catch (e) {
            this._ddcutilPath = null;
        }

        try {
            let flags = Gio.DBusProxyFlags.DO_NOT_LOAD_PROPERTIES |
                        Gio.DBusProxyFlags.DO_NOT_AUTO_START;
            Gio.DBusProxy.new_for_bus(
                Gio.BusType.SESSION,
                flags,
                null,
                POWER_BUS_NAME,
                POWER_OBJ_PATH,
                POWER_SCREEN_IFACE,
                null,
                (source, res) => {
                    let proxy = null;
                    try {
                        proxy = Gio.DBusProxy.new_for_bus_finish(res);
                    } catch (e) {
                        this._available = false;
                        return;
                    }
                    if (this._destroyed)
                        return;
                    this._proxy = proxy;
                    this._proxySignalId = proxy.connect('g-signal', (p, sender, signalName) => {
                        if (signalName === 'Changed' && !this._destroyed)
                            this._onExternalBacklightChanged();
                    });
                    this._queryInitialPercentage();
                }
            );
        } catch (e) {
            this._available = false;
        }
    }

    _queryInitialPercentage() {
        if (!this._proxy || this._destroyed)
            return;
        this._proxy.call(
            'GetPercentage',
            null,
            Gio.DBusCallFlags.NONE,
            DBUS_TIMEOUT_MS,
            null,
            (proxy, res) => {
                if (this._destroyed)
                    return;
                try {
                    let [pct] = proxy.call_finish(res).deep_unpack();
                    if (typeof pct === 'number' && pct >= 0 && pct <= 100) {
                        this._available = true;
                        this._lastWrittenHwPct = Math.round(pct);
                    }
                } catch (e) {
                    this._available = false;
                }
            }
        );
    }

    _onExternalBacklightChanged() {
        if (this._destroyed || !this._proxy || !this._available)
            return;
        let nowMs = GLib.get_monotonic_time() / 1000.0;
        if ((nowMs - this._lastSelfSetMs) < SELF_SET_GRACE_MS)
            return;

        this._proxy.call(
            'GetPercentage',
            null,
            Gio.DBusCallFlags.NONE,
            DBUS_TIMEOUT_MS,
            null,
            (proxy, res) => {
                if (this._destroyed)
                    return;
                let now2 = GLib.get_monotonic_time() / 1000.0;
                if ((now2 - this._lastSelfSetMs) < SELF_SET_GRACE_MS)
                    return;
                try {
                    let [pct] = proxy.call_finish(res).deep_unpack();
                    if (this._lastWrittenHwPct !== null && Math.abs(pct - this._lastWrittenHwPct) >= 2) {
                        if (!this._yieldedToUser) {
                            this._yieldedToUser = true;
                            if (typeof this._opts.onUserOverride === 'function')
                                this._opts.onUserOverride(true);
                        }
                    }
                } catch (e) {
                    // ignore
                }
            }
        );
    }

    isAvailable() {
        return this._available;
    }

    hasDdcutil() {
        return Boolean(this._ddcutilPath);
    }

    isYielded() {
        return this._yieldedToUser;
    }

    clearYield() {
        if (!this._yieldedToUser)
            return;
        this._yieldedToUser = false;
        this._lastWrittenHwPct = null;
        if (typeof this._opts.onUserOverride === 'function')
            this._opts.onUserOverride(false);
    }

    detectDdcDisplays() {
        if (this._destroyed || !this._ddcutilPath || this._ddcDetectInFlight)
            return;
        this._ddcDetectInFlight = true;

        try {
            let proc = Gio.Subprocess.new(
                [this._ddcutilPath, 'detect', '--brief'],
                Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE
            );
            proc.communicate_utf8_async(null, null, (p, res) => {
                this._ddcDetectInFlight = false;
                if (this._destroyed)
                    return;
                try {
                    let [ok, stdout] = p.communicate_utf8_finish(res);
                    if (!ok || !stdout) {
                        this._ddcDisplayIds = [];
                        return;
                    }
                    let ids = [];
                    let lines = stdout.split('\n');
                    for (let i = 0; i < lines.length; i++) {
                        let m = lines[i].match(/^\s*Display\s+(\d+)\b/i);
                        if (m)
                            ids.push(parseInt(m[1], 10));
                    }
                    this._ddcDisplayIds = ids;
                } catch (e) {
                    this._ddcDisplayIds = [];
                }
            });
        } catch (e) {
            this._ddcDetectInFlight = false;
            this._ddcDisplayIds = [];
        }
    }

    setHardwareBrightness(percent, hasExternalMonitors, enableDdcutil) {
        if (this._destroyed || this._yieldedToUser)
            return;

        let clamped = Math.round(Math.max(10, Math.min(100, Number(percent) || 100)));

        // Internal laptop backlight via Power.Screen D-Bus
        if (this._available && this._proxy) {
            if (this._lastWrittenHwPct === null || Math.abs(clamped - this._lastWrittenHwPct) >= 2) {
                this._pendingHwPct = clamped;
                this._flushInternalHw();
            }
        }

        // Optional external monitors via debounced async ddcutil
        if (enableDdcutil && hasExternalMonitors && this._ddcutilPath) {
            if (this._ddcDisplayIds.length === 0)
                this.detectDdcDisplays();
            this._scheduleDdcWrite(clamped);
        }
    }

    _flushInternalHw() {
        if (this._destroyed || this._hwWriteInFlight || this._pendingHwPct === null || !this._proxy)
            return;

        let pct = this._pendingHwPct;
        this._pendingHwPct = null;
        this._hwWriteInFlight = true;
        this._lastSelfSetMs = GLib.get_monotonic_time() / 1000.0;

        try {
            this._proxy.call(
                'SetPercentage',
                new GLib.Variant('(u)', [pct]),
                Gio.DBusCallFlags.NONE,
                DBUS_TIMEOUT_MS,
                null,
                (proxy, res) => {
                    this._hwWriteInFlight = false;
                    if (this._destroyed)
                        return;
                    try {
                        let [applied] = proxy.call_finish(res).deep_unpack();
                        this._lastWrittenHwPct = typeof applied === 'number' ? Math.round(applied) : pct;
                        this._lastSelfSetMs = GLib.get_monotonic_time() / 1000.0;
                    } catch (e) {
                        // ignore transient power daemon errors
                    }
                    if (this._pendingHwPct !== null)
                        this._flushInternalHw();
                }
            );
        } catch (e) {
            this._hwWriteInFlight = false;
        }
    }

    _scheduleDdcWrite(pct) {
        if (this._ddcDebounceId !== 0)
            GLib.source_remove(this._ddcDebounceId);
        this._ddcPendingPct = pct;
        this._ddcDebounceId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, DDC_DEBOUNCE_MS, () => {
            this._ddcDebounceId = 0;
            if (!this._destroyed && this._ddcPendingPct !== null)
                this._flushDdcWrite();
            return GLib.SOURCE_REMOVE;
        });
    }

    _flushDdcWrite() {
        if (this._destroyed || this._ddcWriteInFlight || this._ddcPendingPct === null)
            return;
        if (!this._ddcutilPath || this._ddcDisplayIds.length === 0) {
            this._ddcPendingPct = null;
            return;
        }

        let pct = this._ddcPendingPct;
        this._ddcPendingPct = null;
        this._ddcWriteInFlight = true;

        let ids = this._ddcDisplayIds.slice();
        let next = (idx) => {
            if (this._destroyed || idx >= ids.length) {
                this._ddcWriteInFlight = false;
                if (!this._destroyed && this._ddcPendingPct !== null)
                    this._flushDdcWrite();
                return;
            }
            let displayNum = ids[idx];
            try {
                let proc = Gio.Subprocess.new(
                    [this._ddcutilPath, '--display', String(displayNum), 'setvcp', '10', String(pct), '--noverify'],
                    Gio.SubprocessFlags.STDERR_SILENCE | Gio.SubprocessFlags.STDOUT_SILENCE
                );
                proc.wait_check_async(null, (p, res) => {
                    try {
                        p.wait_check_finish(res);
                    } catch (e) {
                        this._logWarn(`ddcutil display ${displayNum} failed: ${e.message || e}`);
                    }
                    next(idx + 1);
                });
            } catch (e) {
                next(idx + 1);
            }
        };
        next(0);
    }

    destroy() {
        if (this._destroyed)
            return;
        this._destroyed = true;
        if (this._ddcDebounceId !== 0) {
            GLib.source_remove(this._ddcDebounceId);
            this._ddcDebounceId = 0;
        }
        if (this._proxy && this._proxySignalId) {
            try {
                this._proxy.disconnect(this._proxySignalId);
            } catch (e) {
                // ignore
            }
            this._proxySignalId = 0;
        }
        this._proxy = null;
        this._pendingHwPct = null;
        this._ddcPendingPct = null;
    }
};
