// -*- mode: js; js-indent-level: 4; indent-tabs-mode: nil -*-
// Asynchronous system lifecycle monitor:
// - Suspend/Resume recovery (org.freedesktop.login1 PrepareForSleep)
// - Screen lock/unlock recovery (org.cinnamon.ScreenSaver ActiveChanged)
// - Battery state (org.freedesktop.UPower OnBattery)
// - User idle tracking (Meta.IdleMonitor.get_core())
// Zero synchronous IPC calls.

const Gio = imports.gi.Gio;
const GLib = imports.gi.GLib;
const Meta = imports.gi.Meta;

const LOGIN_BUS = 'org.freedesktop.login1';
const LOGIN_PATH = '/org/freedesktop/login1';
const LOGIN_IFACE = 'org.freedesktop.login1.Manager';

const SS_BUS = 'org.cinnamon.ScreenSaver';
const SS_PATH = '/org/cinnamon/ScreenSaver';
const SS_IFACE = 'org.cinnamon.ScreenSaver';

const UPOWER_BUS = 'org.freedesktop.UPower';
const UPOWER_PATH = '/org/freedesktop/UPower';
const UPOWER_IFACE = 'org.freedesktop.UPower';

var SystemMonitor = class SystemMonitor {
    constructor(callbacks) {
        this._cb = callbacks || {};
        this._destroyed = false;
        this._cancellable = new Gio.Cancellable();

        this._loginProxy = null;
        this._loginSigId = 0;
        this._resumeTimers = [];

        this._ssProxy = null;
        this._ssSigId = 0;
        this._isLocked = false;

        this._upowerProxy = null;
        this._upowerSigId = 0;
        this._onBattery = false;

        this._idleMonitor = null;
        this._idleWatchId = 0;
        this._activeWatchId = 0;
        this._isIdle = false;
        this._idleEnabled = false;
        this._idleMinutes = 5;
    }

    start() {
        if (this._destroyed)
            return;
        this._initLogin1();
        this._initScreenSaver();
        this._initUPower();
        this._initIdleMonitor();
    }

    _initLogin1() {
        try {
            let flags = Gio.DBusProxyFlags.DO_NOT_LOAD_PROPERTIES |
                        Gio.DBusProxyFlags.DO_NOT_AUTO_START;
            Gio.DBusProxy.new_for_bus(
                Gio.BusType.SYSTEM,
                flags,
                null,
                LOGIN_BUS,
                LOGIN_PATH,
                LOGIN_IFACE,
                this._cancellable,
                (source, res) => {
                    let proxy = null;
                    try {
                        proxy = Gio.DBusProxy.new_for_bus_finish(res);
                    } catch (e) {
                        return;
                    }
                    if (this._destroyed)
                        return;
                    this._loginProxy = proxy;
                    this._loginSigId = proxy.connect('g-signal', (p, sender, signalName, params) => {
                        if (signalName === 'PrepareForSleep' && !this._destroyed) {
                            try {
                                let [goingToSleep] = params.deep_unpack();
                                if (!goingToSleep)
                                    this._scheduleResumeCallbacks();
                            } catch (e) {
                                // ignore
                            }
                        }
                    });
                }
            );
        } catch (e) {
            // ignore if logind unavailable
        }
    }

    _scheduleResumeCallbacks() {
        this._clearResumeTimers();
        for (const delayMs of [300, 1200]) {
            let id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, delayMs, () => {
                this._resumeTimers = this._resumeTimers.filter(x => x !== id);
                if (!this._destroyed && typeof this._cb.onResume === 'function')
                    this._cb.onResume();
                return GLib.SOURCE_REMOVE;
            });
            this._resumeTimers.push(id);
        }
    }

    _clearResumeTimers() {
        for (let i = 0; i < this._resumeTimers.length; i++) {
            try {
                GLib.source_remove(this._resumeTimers[i]);
            } catch (e) {
                // ignore
            }
        }
        this._resumeTimers = [];
    }

    _initScreenSaver() {
        try {
            let flags = Gio.DBusProxyFlags.DO_NOT_LOAD_PROPERTIES |
                        Gio.DBusProxyFlags.DO_NOT_AUTO_START;
            Gio.DBusProxy.new_for_bus(
                Gio.BusType.SESSION,
                flags,
                null,
                SS_BUS,
                SS_PATH,
                SS_IFACE,
                this._cancellable,
                (source, res) => {
                    let proxy = null;
                    try {
                        proxy = Gio.DBusProxy.new_for_bus_finish(res);
                    } catch (e) {
                        return;
                    }
                    if (this._destroyed)
                        return;
                    this._ssProxy = proxy;
                    this._ssSigId = proxy.connect('g-signal', (p, sender, signalName, params) => {
                        if (signalName === 'ActiveChanged' && !this._destroyed) {
                            try {
                                let [active] = params.deep_unpack();
                                this._isLocked = Boolean(active);
                                if (typeof this._cb.onLockChanged === 'function')
                                    this._cb.onLockChanged(this._isLocked);
                                if (!this._isLocked && typeof this._cb.onUnlock === 'function')
                                    this._cb.onUnlock();
                            } catch (e) {
                                // ignore
                            }
                        }
                    });
                    proxy.call(
                        'GetActive',
                        null,
                        Gio.DBusCallFlags.NONE,
                        -1,
                        this._cancellable,
                        (p, gRes) => {
                            if (this._destroyed)
                                return;
                            try {
                                let [active] = p.call_finish(gRes).deep_unpack();
                                this._isLocked = Boolean(active);
                                if (typeof this._cb.onLockChanged === 'function')
                                    this._cb.onLockChanged(this._isLocked);
                            } catch (e) {
                                // ignore
                            }
                        }
                    );
                }
            );
        } catch (e) {
            // ignore
        }
    }

    _initUPower() {
        try {
            let flags = Gio.DBusProxyFlags.DO_NOT_AUTO_START;
            Gio.DBusProxy.new_for_bus(
                Gio.BusType.SYSTEM,
                flags,
                null,
                UPOWER_BUS,
                UPOWER_PATH,
                UPOWER_IFACE,
                this._cancellable,
                (source, res) => {
                    let proxy = null;
                    try {
                        proxy = Gio.DBusProxy.new_for_bus_finish(res);
                    } catch (e) {
                        return;
                    }
                    if (this._destroyed)
                        return;
                    this._upowerProxy = proxy;
                    this._updateBatteryFromProxy();
                    this._upowerSigId = proxy.connect('g-properties-changed', (p, changed) => {
                        if (this._destroyed || !changed)
                            return;
                        try {
                            let dict = changed.deep_unpack();
                            if (Object.prototype.hasOwnProperty.call(dict, 'OnBattery')) {
                                let next = Boolean(dict.OnBattery);
                                if (next !== this._onBattery) {
                                    this._onBattery = next;
                                    if (typeof this._cb.onBatteryChanged === 'function')
                                        this._cb.onBatteryChanged(this._onBattery);
                                }
                            }
                        } catch (e) {
                            // ignore
                        }
                    });
                }
            );
        } catch (e) {
            // ignore
        }
    }

    _updateBatteryFromProxy() {
        if (!this._upowerProxy)
            return;
        try {
            let v = this._upowerProxy.get_cached_property('OnBattery');
            if (v) {
                let next = Boolean(v.deep_unpack());
                if (next !== this._onBattery) {
                    this._onBattery = next;
                    if (typeof this._cb.onBatteryChanged === 'function')
                        this._cb.onBatteryChanged(this._onBattery);
                }
            }
        } catch (e) {
            // ignore
        }
    }

    _initIdleMonitor() {
        try {
            if (Meta && Meta.IdleMonitor && typeof Meta.IdleMonitor.get_core === 'function')
                this._idleMonitor = Meta.IdleMonitor.get_core();
        } catch (e) {
            this._idleMonitor = null;
        }
        this._refreshIdleWatch();
    }

    setIdleDimConfig(enabled, minutes) {
        let nextEnabled = Boolean(enabled);
        let nextMinutes = Math.max(1, Math.min(30, Number(minutes) || 5));
        if (this._idleEnabled === nextEnabled && this._idleMinutes === nextMinutes)
            return;
        this._idleEnabled = nextEnabled;
        this._idleMinutes = nextMinutes;
        this._refreshIdleWatch();
    }

    _clearIdleWatches() {
        if (!this._idleMonitor)
            return;
        if (this._idleWatchId !== 0) {
            try {
                this._idleMonitor.remove_watch(this._idleWatchId);
            } catch (e) {
                // ignore
            }
            this._idleWatchId = 0;
        }
        if (this._activeWatchId !== 0) {
            try {
                this._idleMonitor.remove_watch(this._activeWatchId);
            } catch (e) {
                // ignore
            }
            this._activeWatchId = 0;
        }
    }

    _refreshIdleWatch() {
        this._clearIdleWatches();
        if (this._destroyed || !this._idleEnabled || !this._idleMonitor) {
            if (this._isIdle) {
                this._isIdle = false;
                if (typeof this._cb.onIdleChanged === 'function')
                    this._cb.onIdleChanged(false);
            }
            return;
        }

        let timeoutMs = this._idleMinutes * 60 * 1000;
        try {
            this._idleWatchId = this._idleMonitor.add_idle_watch(timeoutMs, () => {
                if (this._destroyed || this._isIdle)
                    return;
                this._isIdle = true;
                if (typeof this._cb.onIdleChanged === 'function')
                    this._cb.onIdleChanged(true);
                if (this._activeWatchId === 0 && this._idleMonitor) {
                    this._activeWatchId = this._idleMonitor.add_user_active_watch(() => {
                        this._activeWatchId = 0;
                        if (this._destroyed)
                            return;
                        if (this._isIdle) {
                            this._isIdle = false;
                            if (typeof this._cb.onIdleChanged === 'function')
                                this._cb.onIdleChanged(false);
                        }
                    });
                }
            });
        } catch (e) {
            this._idleWatchId = 0;
        }
    }

    getIdleTimeMs() {
        if (!this._idleMonitor || typeof this._idleMonitor.get_idletime !== 'function')
            return 0;
        try {
            return Number(this._idleMonitor.get_idletime()) || 0;
        } catch (e) {
            return 0;
        }
    }

    isOnBattery() {
        return this._onBattery;
    }

    isIdle() {
        return this._isIdle;
    }

    isLocked() {
        return this._isLocked;
    }

    destroy() {
        if (this._destroyed)
            return;
        this._destroyed = true;
        this._clearResumeTimers();
        this._clearIdleWatches();

        if (this._loginProxy && this._loginSigId) {
            try { this._loginProxy.disconnect(this._loginSigId); } catch (e) { /* ignore */ }
            this._loginSigId = 0;
        }
        if (this._ssProxy && this._ssSigId) {
            try { this._ssProxy.disconnect(this._ssSigId); } catch (e) { /* ignore */ }
            this._ssSigId = 0;
        }
        if (this._upowerProxy && this._upowerSigId) {
            try { this._upowerProxy.disconnect(this._upowerSigId); } catch (e) { /* ignore */ }
            this._upowerSigId = 0;
        }

        if (this._cancellable) {
            try { this._cancellable.cancel(); } catch (e) { /* ignore */ }
            this._cancellable = null;
        }

        this._loginProxy = null;
        this._ssProxy = null;
        this._upowerProxy = null;
        this._idleMonitor = null;
    }
};
