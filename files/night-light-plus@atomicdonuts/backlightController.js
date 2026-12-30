// -*- mode: js; js-indent-level: 4; indent-tabs-mode: nil -*-
// Asynchronous hardware backlight controller:
// - Internal laptop screen via org.cinnamon.SettingsDaemon.Power.Screen D-Bus
// - Optional external monitors via async, strictly debounced ddcutil subprocesses
// Zero synchronous IPC calls.

const Gio = imports.gi.Gio;
const GLib = imports.gi.GLib;
let SolarEngine = null;
try {
    const Me = imports.ui.extension.getCurrentExtension();
    SolarEngine = Me && Me.imports ? Me.imports.solarEngine : null;
} catch (e) {
    SolarEngine = null;
}

const POWER_BUS_NAME = 'org.cinnamon.SettingsDaemon.Power';
const POWER_OBJ_PATH = '/org/cinnamon/SettingsDaemon/Power';
const POWER_SCREEN_IFACE = 'org.cinnamon.SettingsDaemon.Power.Screen';
const DBUS_TIMEOUT_MS = 5000;
const SELF_SET_GRACE_MS = 1200;
const DDC_DEBOUNCE_MS = 600;

function _normalizeDrmConnector(raw) {
    if (SolarEngine && typeof SolarEngine.normalizeConnectorName === 'function')
        return SolarEngine.normalizeConnectorName(raw);
    if (typeof raw !== 'string')
        return '';
    let c = raw.trim().toLowerCase();
    c = c.replace(/^card\d+-/, '');
    c = c.replace(/^hdmi-a-/, 'hdmi-');
    return c;
}

var BacklightController = class BacklightController {
    constructor(options) {
        this._opts = options || {};
        this._destroyed = false;
        this._cancellable = new Gio.Cancellable();
        this._procs = new Set();

        this._proxy = null;
        this._proxySignalId = 0;
        this._available = false;

        this._baselineHwPct = null;
        this._lastWrittenHwPct = null;
        this._lastSelfSetMs = 0;
        this._yieldedToUser = false;
        this._hwDirty = false;
        this._hwWriteInFlight = false;
        this._pendingHwPct = null;

        this._ddcutilPath = null;
        this._ddcutilResolved = false;
        this._ddcDisplays = []; // [{ id, connector }]
        this._ddcDisplayIds = []; // [1, 2, ...]
        this._ddcBaseline = new Map(); // displayId -> pct
        this._ddcOverrides = null;
        this._ddcDetectInFlight = false;
        this._ddcBaselineQueryInFlight = false;
        this._ddcDebounceId = 0;
        this._ddcWriteInFlight = false;
        this._ddcPendingTargets = null; // [{ id, pct }]
    }

    _logWarn(msg) {
        if (typeof global !== 'undefined' && typeof global.logWarning === 'function')
            global.logWarning(`[night-light-plus] ${msg}`);
    }

    _isCancelled(err) {
        return Boolean(err && err.matches && err.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED));
    }

    _ensureDdcutil() {
        if (this._ddcutilResolved)
            return this._ddcutilPath;
        this._ddcutilResolved = true;
        try {
            this._ddcutilPath = GLib.find_program_in_path('ddcutil');
        } catch (e) {
            this._ddcutilPath = null;
        }
        return this._ddcutilPath;
    }

    start() {
        if (this._destroyed)
            return;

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
                this._cancellable,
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
            this._cancellable,
            (proxy, res) => {
                if (this._destroyed)
                    return;
                try {
                    let [pct] = proxy.call_finish(res).deep_unpack();
                    if (typeof pct === 'number' && pct >= 0 && pct <= 100) {
                        let rounded = Math.round(pct);
                        this._available = true;
                        this._lastWrittenHwPct = rounded;
                        if (this._baselineHwPct === null)
                            this._baselineHwPct = rounded;
                    }
                } catch (e) {
                    if (!this._isCancelled(e))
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
            this._cancellable,
            (proxy, res) => {
                if (this._destroyed)
                    return;
                let now2 = GLib.get_monotonic_time() / 1000.0;
                if ((now2 - this._lastSelfSetMs) < SELF_SET_GRACE_MS)
                    return;
                try {
                    let [pct] = proxy.call_finish(res).deep_unpack();
                    let rounded = Math.round(pct);
                    if (this._lastWrittenHwPct !== null && Math.abs(pct - this._lastWrittenHwPct) >= 2) {
                        this._baselineHwPct = rounded;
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
        return Boolean(this._ensureDdcutil());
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
        if (this._destroyed || this._ddcDetectInFlight)
            return;
        let ddcutilPath = this._ensureDdcutil();
        if (!ddcutilPath)
            return;
        this._ddcDetectInFlight = true;

        try {
            let proc = Gio.Subprocess.new(
                [ddcutilPath, 'detect', '--brief'],
                Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE
            );
            this._procs.add(proc);
            proc.communicate_utf8_async(null, this._cancellable, (p, res) => {
                this._procs.delete(p);
                this._ddcDetectInFlight = false;
                if (this._destroyed)
                    return;
                try {
                    let [ok, stdout] = p.communicate_utf8_finish(res);
                    if (!ok || !stdout) {
                        this._ddcDisplays = [];
                        this._ddcDisplayIds = [];
                        return;
                    }
                    let displays = [];
                    let current = null;
                    let lines = stdout.split('\n');
                    for (let i = 0; i < lines.length; i++) {
                        let dm = lines[i].match(/^\s*Display\s+(\d+)\b/i);
                        if (dm) {
                            current = { id: parseInt(dm[1], 10), connector: '' };
                            displays.push(current);
                            continue;
                        }
                        if (current) {
                            let cm = lines[i].match(/^\s*DRM\s+connector:\s*(\S+)/i);
                            if (cm)
                                current.connector = _normalizeDrmConnector(cm[1]);
                        }
                    }
                    this._ddcDisplays = displays;
                    this._ddcDisplayIds = displays.map(d => d.id);
                    this._queryMissingDdcBaselines();
                } catch (e) {
                    if (!this._isCancelled(e)) {
                        this._ddcDisplays = [];
                        this._ddcDisplayIds = [];
                    }
                }
            });
        } catch (e) {
            this._ddcDetectInFlight = false;
            this._ddcDisplays = [];
            this._ddcDisplayIds = [];
        }
    }

    _queryMissingDdcBaselines() {
        if (this._destroyed || this._ddcBaselineQueryInFlight || !this._ddcutilPath)
            return;
        let missing = this._ddcDisplayIds.filter(id => !this._ddcBaseline.has(id));
        if (missing.length === 0)
            return;
        this._ddcBaselineQueryInFlight = true;

        const next = (idx) => {
            if (this._destroyed || idx >= missing.length) {
                this._ddcBaselineQueryInFlight = false;
                return;
            }
            let displayNum = missing[idx];
            try {
                let proc = Gio.Subprocess.new(
                    [this._ddcutilPath, '--display', String(displayNum), 'getvcp', '10', '--brief'],
                    Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE
                );
                this._procs.add(proc);
                proc.communicate_utf8_async(null, this._cancellable, (p, res) => {
                    this._procs.delete(p);
                    if (this._destroyed) {
                        this._ddcBaselineQueryInFlight = false;
                        return;
                    }
                    try {
                        let [ok, stdout] = p.communicate_utf8_finish(res);
                        if (ok && stdout) {
                            let m = stdout.match(/VCP\s+10\s+C\s+(\d+)\s+(\d+)/i);
                            if (m) {
                                let cur = parseInt(m[1], 10);
                                let max = parseInt(m[2], 10);
                                if (max > 0)
                                    this._ddcBaseline.set(displayNum, Math.round((cur / max) * 100));
                            }
                        }
                    } catch (e) {
                        if (this._isCancelled(e)) {
                            this._ddcBaselineQueryInFlight = false;
                            return;
                        }
                    }
                    next(idx + 1);
                });
            } catch (e) {
                next(idx + 1);
            }
        };
        next(0);
    }

    setHardwareBrightness(percent, hasExternalMonitors, enableDdcutil, overridesMap) {
        if (this._destroyed || this._yieldedToUser)
            return;

        let clamped = Math.round(Math.max(10, Math.min(100, Number(percent) || 100)));
        this._ddcOverrides = overridesMap || null;

        // Internal laptop backlight via Power.Screen D-Bus
        if (this._available && this._proxy) {
            if (this._lastWrittenHwPct === null || Math.abs(clamped - this._lastWrittenHwPct) >= 2) {
                this._hwDirty = true;
                this._pendingHwPct = clamped;
                this._flushInternalHw();
            }
        }

        // Optional external monitors via debounced async ddcutil
        if (enableDdcutil && hasExternalMonitors) {
            let ddcutilPath = this._ensureDdcutil();
            if (ddcutilPath) {
                this._hwDirty = true;
                if (this._ddcDisplays.length === 0)
                    this.detectDdcDisplays();
                this._scheduleDdcUniformWrite(clamped);
            }
        }
    }

    restoreBaseline(teardown) {
        if (!this._hwDirty || this._yieldedToUser)
            return;
        if (this._destroyed && !teardown)
            return;

        if (this._ddcDebounceId !== 0) {
            GLib.source_remove(this._ddcDebounceId);
            this._ddcDebounceId = 0;
        }
        this._ddcPendingTargets = null;

        // Internal laptop backlight
        if (this._available && this._proxy && this._baselineHwPct !== null) {
            let target = this._baselineHwPct;
            if (teardown) {
                try {
                    this._proxy.call(
                        'SetPercentage',
                        new GLib.Variant('(u)', [target]),
                        Gio.DBusCallFlags.NONE,
                        DBUS_TIMEOUT_MS,
                        null,
                        null
                    );
                } catch (e) {
                    // ignore during teardown
                }
            } else {
                this._pendingHwPct = target;
                this._flushInternalHw();
            }
        }

        // External DDC monitors
        if (this._ddcutilPath && this._ddcBaseline.size > 0) {
            let restoreTargets = [];
            for (let i = 0; i < this._ddcDisplays.length; i++) {
                let disp = this._ddcDisplays[i];
                if (this._ddcBaseline.has(disp.id))
                    restoreTargets.push({ id: disp.id, pct: this._ddcBaseline.get(disp.id) });
            }
            if (restoreTargets.length > 0) {
                if (teardown) {
                    for (let i = 0; i < restoreTargets.length; i++) {
                        let t = restoreTargets[i];
                        try {
                            let proc = Gio.Subprocess.new(
                                [this._ddcutilPath, '--display', String(t.id), 'setvcp', '10', String(t.pct), '--noverify'],
                                Gio.SubprocessFlags.STDERR_SILENCE | Gio.SubprocessFlags.STDOUT_SILENCE
                            );
                            proc.wait_async(null, null);
                        } catch (e) {
                            // ignore during teardown
                        }
                    }
                } else {
                    this._scheduleDdcTargets(restoreTargets);
                }
            }
        }

        this._hwDirty = false;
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
                this._cancellable,
                (proxy, res) => {
                    this._hwWriteInFlight = false;
                    if (this._destroyed)
                        return;
                    try {
                        let [applied] = proxy.call_finish(res).deep_unpack();
                        this._lastWrittenHwPct = typeof applied === 'number' ? Math.round(applied) : pct;
                        this._lastSelfSetMs = GLib.get_monotonic_time() / 1000.0;
                    } catch (e) {
                        // ignore transient power daemon or cancellation errors
                    }
                    if (this._pendingHwPct !== null)
                        this._flushInternalHw();
                }
            );
        } catch (e) {
            this._hwWriteInFlight = false;
        }
    }

    _scheduleDdcUniformWrite(pct) {
        let targets = [];
        for (let i = 0; i < this._ddcDisplays.length; i++) {
            let disp = this._ddcDisplays[i];
            if (disp.connector && this._ddcOverrides && this._ddcOverrides[disp.connector] &&
                this._ddcOverrides[disp.connector].enabled === false) {
                continue;
            }
            targets.push({ id: disp.id, pct: pct });
        }
        if (targets.length === 0)
            return;
        this._scheduleDdcTargets(targets);
    }

    _scheduleDdcTargets(targets) {
        if (this._ddcDebounceId !== 0)
            GLib.source_remove(this._ddcDebounceId);
        this._ddcPendingTargets = targets;
        this._ddcDebounceId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, DDC_DEBOUNCE_MS, () => {
            this._ddcDebounceId = 0;
            if (!this._destroyed && this._ddcPendingTargets && this._ddcPendingTargets.length > 0)
                this._flushDdcWrite();
            return GLib.SOURCE_REMOVE;
        });
    }

    _flushDdcWrite() {
        if (this._destroyed || this._ddcWriteInFlight || !this._ddcPendingTargets || this._ddcPendingTargets.length === 0)
            return;
        if (!this._ddcutilPath) {
            this._ddcPendingTargets = null;
            return;
        }

        let targets = this._ddcPendingTargets.slice();
        this._ddcPendingTargets = null;
        this._ddcWriteInFlight = true;

        let next = (idx) => {
            if (this._destroyed || idx >= targets.length) {
                this._ddcWriteInFlight = false;
                if (!this._destroyed && this._ddcPendingTargets && this._ddcPendingTargets.length > 0)
                    this._flushDdcWrite();
                return;
            }
            let item = targets[idx];
            try {
                let proc = Gio.Subprocess.new(
                    [this._ddcutilPath, '--display', String(item.id), 'setvcp', '10', String(item.pct), '--noverify'],
                    Gio.SubprocessFlags.STDERR_SILENCE | Gio.SubprocessFlags.STDOUT_SILENCE
                );
                this._procs.add(proc);
                proc.wait_check_async(this._cancellable, (p, res) => {
                    this._procs.delete(p);
                    if (this._destroyed) {
                        this._ddcWriteInFlight = false;
                        return;
                    }
                    try {
                        p.wait_check_finish(res);
                    } catch (e) {
                        if (!this._isCancelled(e))
                            this._logWarn(`ddcutil display ${item.id} failed: ${e.message || e}`);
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
        for (let proc of this._procs) {
            try {
                proc.force_exit();
            } catch (e) {
                // ignore
            }
        }
        this._procs.clear();

        // Issue teardown restore with null cancellable BEFORE cancelling _cancellable
        this.restoreBaseline(true);

        if (this._proxy && this._proxySignalId) {
            try {
                this._proxy.disconnect(this._proxySignalId);
            } catch (e) {
                // ignore
            }
            this._proxySignalId = 0;
        }
        if (this._cancellable) {
            try {
                this._cancellable.cancel();
            } catch (e) {
                // ignore
            }
            this._cancellable = null;
        }
        this._proxy = null;
        this._pendingHwPct = null;
        this._ddcPendingTargets = null;
    }
};
