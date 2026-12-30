// -*- mode: js; js-indent-level: 4; indent-tabs-mode: nil -*-
// Native Muffin DisplayConfig D-Bus gamma controller (Wayland & X11).
// Supports multi-monitor exclusion & independent offsets (keyed by connector)
// and smooth transitions into/out of red-only Darkroom mode.
// IMPORTANT: Cinnamon and Muffin share the same process and GLib mainloop.
// Every D-Bus call to org.cinnamon.Muffin.DisplayConfig MUST be asynchronous.

const Gio = imports.gi.Gio;
const GLib = imports.gi.GLib;
const Extension = imports.ui.extension;

const Me = Extension.getCurrentExtension();
const SolarEngine = Me.imports.solarEngine;

const DISPLAY_BUS_NAME = 'org.cinnamon.Muffin.DisplayConfig';
const DISPLAY_OBJ_PATH = '/org/cinnamon/Muffin/DisplayConfig';
const DISPLAY_IFACE = 'org.cinnamon.Muffin.DisplayConfig';
const COLOR_SCHEMA = 'org.cinnamon.settings-daemon.plugins.color';
const COLOR_KEY_ENABLED = 'night-light-enabled';
const COLOR_KEY_COORDS = 'night-light-last-coordinates';
const DBUS_TIMEOUT_MS = 5000;

function _unwrap(v) {
    if (v && typeof v === 'object' && typeof v.deep_unpack === 'function')
        return v.deep_unpack();
    return v;
}

var GammaController = class GammaController {
    constructor(options) {
        this._opts = options || {};
        this._destroyed = false;
        this._cancellable = new Gio.Cancellable();
        this._proxy = null;
        this._proxySignalId = 0;

        this._serial = 0;
        this._activeCrtcs = []; // [{ id, lutSize, connector, displayName, isInternal, primary }]
        this._monitorOverrides = {}; // lowercase connector -> { enabled, tempOffset, brightOffset }
        this._available = false;
        this._refreshInFlight = false;
        this._refreshQueued = false;
        this._writeInFlight = false;
        this._pendingGamma = null; // { temp, bright, darkroomMix, force }
        this._retriedAfterRefresh = false;

        this._currentTemp = SolarEngine.NEUTRAL_TEMP;
        this._currentBright = SolarEngine.NEUTRAL_BRIGHTNESS;
        this._currentDarkroomMix = 0.0;
        this._targetTemp = SolarEngine.NEUTRAL_TEMP;
        this._targetBright = SolarEngine.NEUTRAL_BRIGHTNESS;
        this._targetDarkroomMix = 0.0;

        this._fadeTimerId = 0;
        this._fadeStartMs = 0;
        this._fadeDurationMs = 0;
        this._fadeFromTemp = SolarEngine.NEUTRAL_TEMP;
        this._fadeFromBright = SolarEngine.NEUTRAL_BRIGHTNESS;
        this._fadeFromDarkroomMix = 0.0;
        this._lastAppliedTemp = null;
        this._lastAppliedBright = null;
        this._lastAppliedDarkroomMix = null;

        this._colorSettings = null;
        this._colorSignalId = 0;
        this._suppressedSystemNightLight = false;
        this._internalColorChange = false;

        this._initColorSettings();
    }

    _logError(msg, err) {
        let detail = err ? (err.message || String(err)) : '';
        if (typeof global !== 'undefined' && typeof global.logError === 'function')
            global.logError(`[night-light-plus] ${msg}${detail ? ': ' + detail : ''}`);
        else if (typeof logError === 'function')
            logError(err || new Error(msg), `[night-light-plus] ${msg}`);
    }

    _initColorSettings() {
        try {
            let source = Gio.SettingsSchemaSource.get_default();
            if (!source || !source.lookup(COLOR_SCHEMA, true))
                return;
            this._colorSettings = new Gio.Settings({ schema_id: COLOR_SCHEMA });
            this._colorSignalId = this._colorSettings.connect(
                `changed::${COLOR_KEY_ENABLED}`,
                () => this._onSystemNightLightChanged()
            );
        } catch (e) {
            this._logError('Unable to access Cinnamon color settings', e);
            this._colorSettings = null;
        }
    }

    _onSystemNightLightChanged() {
        if (this._destroyed || this._internalColorChange || !this._colorSettings)
            return;
        let enabled = false;
        try {
            enabled = this._colorSettings.get_boolean(COLOR_KEY_ENABLED);
        } catch (e) {
            return;
        }
        if (enabled)
            this._setSuppressed(false);
        if (typeof this._opts.onSystemNightLightConflict === 'function')
            this._opts.onSystemNightLightConflict(enabled);
    }

    _setSuppressed(val) {
        let next = Boolean(val);
        if (this._suppressedSystemNightLight === next)
            return;
        this._suppressedSystemNightLight = next;
        if (typeof this._opts.onSuppressionChanged === 'function') {
            try {
                this._opts.onSuppressionChanged(next);
            } catch (e) {
                // ignore
            }
        }
    }

    adoptPersistedSuppression() {
        if (!this._colorSettings)
            return false;
        if (!this.isSystemNightLightEnabled()) {
            this._suppressedSystemNightLight = true;
            return true;
        }
        return false;
    }

    isSystemNightLightEnabled() {
        if (!this._colorSettings)
            return false;
        try {
            return this._colorSettings.get_boolean(COLOR_KEY_ENABLED);
        } catch (e) {
            return false;
        }
    }

    getSystemCoordinates() {
        if (!this._colorSettings)
            return null;
        try {
            let v = this._colorSettings.get_value(COLOR_KEY_COORDS);
            if (!v)
                return null;
            let [lat, lon] = v.deep_unpack();
            if (typeof lat === 'number' && typeof lon === 'number' &&
                Math.abs(lat) <= 90 && Math.abs(lon) <= 180) {
                return { lat: lat, lon: lon };
            }
        } catch (e) {
            // ignore invalid or missing coordinates
        }
        return null;
    }

    suppressSystemNightLight(shouldSuppress) {
        if (!this._colorSettings)
            return false;
        try {
            if (shouldSuppress) {
                if (this._colorSettings.get_boolean(COLOR_KEY_ENABLED)) {
                    this._internalColorChange = true;
                    this._colorSettings.set_boolean(COLOR_KEY_ENABLED, false);
                    this._setSuppressed(true);
                    this._internalColorChange = false;
                    return true;
                }
            } else if (this._suppressedSystemNightLight) {
                this._internalColorChange = true;
                this._colorSettings.set_boolean(COLOR_KEY_ENABLED, true);
                this._setSuppressed(false);
                this._internalColorChange = false;
                return true;
            }
        } catch (e) {
            this._internalColorChange = false;
            this._logError('Failed to toggle built-in Night Light state', e);
        }
        return false;
    }

    setMonitorOverrides(list) {
        let map = {};
        if (Array.isArray(list)) {
            for (let i = 0; i < list.length; i++) {
                let row = list[i];
                if (!row || typeof row.connector !== 'string')
                    continue;
                let key = SolarEngine.normalizeConnectorName(row.connector);
                if (!key)
                    continue;
                map[key] = {
                    enabled: row.enabled !== false,
                    tempOffset: Number(row.tempOffset) || 0,
                    brightOffset: Number(row.brightOffset) || 0
                };
            }
        }
        this._monitorOverrides = map;
        this._lastAppliedTemp = null;
        this._lastAppliedBright = null;
        this._lastAppliedDarkroomMix = null;
    }

    getConnectedMonitors() {
        return this._activeCrtcs.map(c => ({
            id: c.id,
            connector: c.connector,
            displayName: c.displayName,
            isInternal: c.isInternal,
            primary: c.primary
        }));
    }

    start() {
        if (this._destroyed || this._proxy)
            return false;
        try {
            let flags = Gio.DBusProxyFlags.DO_NOT_LOAD_PROPERTIES |
                        Gio.DBusProxyFlags.DO_NOT_AUTO_START;
            Gio.DBusProxy.new_for_bus(
                Gio.BusType.SESSION,
                flags,
                null,
                DISPLAY_BUS_NAME,
                DISPLAY_OBJ_PATH,
                DISPLAY_IFACE,
                this._cancellable,
                (source, res) => {
                    let proxy = null;
                    try {
                        proxy = Gio.DBusProxy.new_for_bus_finish(res);
                    } catch (e) {
                        if (!this._destroyed && !(e && e.matches && e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED)))
                            this._logError('Failed to connect to Muffin DisplayConfig D-Bus', e);
                        this._available = false;
                        return;
                    }
                    if (this._destroyed)
                        return;
                    this._proxy = proxy;
                    this._proxySignalId = this._proxy.connect('g-signal', (p, sender, signalName) => {
                        if (signalName === 'MonitorsChanged' && !this._destroyed)
                            this.refreshAndReapply();
                    });
                    this._refreshResources();
                }
            );
            return true;
        } catch (e) {
            this._logError('Failed to initiate Muffin DisplayConfig proxy', e);
            this._available = false;
            return false;
        }
    }

    refreshAndReapply() {
        if (this._destroyed)
            return;
        this._lastAppliedTemp = null;
        this._lastAppliedBright = null;
        this._lastAppliedDarkroomMix = null;
        this._retriedAfterRefresh = false;
        this._pendingGamma = {
            temp: this._currentTemp,
            bright: this._currentBright,
            darkroomMix: this._currentDarkroomMix,
            force: true
        };
        this._refreshResources();
    }

    isAvailable() {
        return this._available && this._activeCrtcs.length > 0;
    }

    getCurrentState() {
        return {
            temperature: Math.round(this._currentTemp),
            brightness: Math.round(this._currentBright),
            darkroomMix: this._currentDarkroomMix,
            available: this.isAvailable()
        };
    }

    _refreshResources() {
        if (this._destroyed || !this._proxy)
            return;
        if (this._refreshInFlight) {
            this._refreshQueued = true;
            return;
        }
        this._refreshInFlight = true;
        this._refreshQueued = false;

        try {
            this._proxy.call(
                'GetResources',
                null,
                Gio.DBusCallFlags.NONE,
                DBUS_TIMEOUT_MS,
                this._cancellable,
                (proxy, res) => {
                    let unpacked = null;
                    try {
                        unpacked = proxy.call_finish(res).deep_unpack();
                    } catch (e) {
                        this._refreshInFlight = false;
                        if (!this._destroyed && !(e && e.matches && e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))) {
                            this._logError('Failed to query display resources', e);
                            this._available = false;
                            this._activeCrtcs = [];
                        }
                        if (this._refreshQueued && !this._destroyed)
                            this._refreshResources();
                        return;
                    }

                    if (this._destroyed) {
                        this._refreshInFlight = false;
                        return;
                    }

                    let serial = unpacked[0];
                    let crtcs = unpacked[1] || [];
                    let outputs = unpacked[2] || [];

                    // Map CRTC ID -> output metadata (connector name, primary, internal)
                    let crtcOutputMap = {};
                    for (let i = 0; i < outputs.length; i++) {
                        let o = outputs[i];
                        let currentCrtc = o[2];
                        let connector = (typeof o[4] === 'string' && o[4].trim()) ? o[4].trim() : `output-${i}`;
                        let props = o[7] || {};
                        let dispName = _unwrap(props['display-name']) || connector;
                        let connType = String(_unwrap(props['connector-type']) || '');
                        let primary = Boolean(_unwrap(props['primary']));
                        let isInternal = connType === 'eDP' ||
                                         connType === 'LVDS' ||
                                         connector.startsWith('eDP') ||
                                         connector.startsWith('LVDS');
                        if (currentCrtc !== undefined && currentCrtc !== null && currentCrtc < 0xffffffff) {
                            crtcOutputMap[currentCrtc] = {
                                connector: connector,
                                displayName: String(dispName),
                                isInternal: isInternal,
                                primary: primary
                            };
                        }
                    }

                    let candidates = [];
                    for (let i = 0; i < crtcs.length; i++) {
                        let c = crtcs[i];
                        let id = c[0];
                        if (c[4] > 0 && c[5] > 0) {
                            let meta = crtcOutputMap[id] || {
                                connector: `crtc-${id}`,
                                displayName: `Display ${id}`,
                                isInternal: false,
                                primary: i === 0
                            };
                            candidates.push({
                                id: id,
                                connector: meta.connector,
                                displayName: meta.displayName,
                                isInternal: meta.isInternal,
                                primary: meta.primary
                            });
                        }
                    }

                    if (candidates.length === 0) {
                        this._serial = serial;
                        this._activeCrtcs = [];
                        this._available = false;
                        this._refreshInFlight = false;
                        if (this._refreshQueued && !this._destroyed)
                            this._refreshResources();
                        return;
                    }

                    let results = [];
                    let remaining = candidates.length;
                    const finalizeRefresh = () => {
                        this._refreshInFlight = false;
                        if (this._destroyed)
                            return;
                        // Preserve deterministic order by primary then connector
                        results.sort((a, b) => {
                            if (a.primary !== b.primary)
                                return a.primary ? -1 : 1;
                            return a.connector.localeCompare(b.connector);
                        });
                        this._serial = serial;
                        this._activeCrtcs = results;
                        this._available = results.length > 0;

                        if (typeof this._opts.onMonitorsChanged === 'function')
                            this._opts.onMonitorsChanged(this.getConnectedMonitors());
                        if (typeof this._opts.onReady === 'function')
                            this._opts.onReady();

                        if (this._refreshQueued) {
                            this._refreshResources();
                            return;
                        }
                        this._flushPendingGamma();
                    };

                    for (let i = 0; i < candidates.length; i++) {
                        let cand = candidates[i];
                        proxy.call(
                            'GetCrtcGamma',
                            new GLib.Variant('(uu)', [serial, cand.id]),
                            Gio.DBusCallFlags.NONE,
                            DBUS_TIMEOUT_MS,
                            this._cancellable,
                            (p, gRes) => {
                                let lutSize = 256;
                                try {
                                    let [red] = p.call_finish(gRes).deep_unpack();
                                    if (red && red.length >= 2)
                                        lutSize = red.length;
                                } catch (ge) {
                                    lutSize = 256;
                                }
                                results.push({
                                    id: cand.id,
                                    lutSize: lutSize,
                                    connector: cand.connector,
                                    displayName: cand.displayName,
                                    isInternal: cand.isInternal,
                                    primary: cand.primary
                                });
                                remaining -= 1;
                                if (remaining === 0)
                                    finalizeRefresh();
                            }
                        );
                    }
                }
            );
        } catch (e) {
            this._refreshInFlight = false;
            this._logError('Failed to start GetResources call', e);
            this._available = false;
            this._activeCrtcs = [];
        }
    }

    _cancelFade() {
        if (this._fadeTimerId !== 0) {
            GLib.source_remove(this._fadeTimerId);
            this._fadeTimerId = 0;
        }
    }

    _normalizeDarkroomMix(val) {
        if (val === 'darkroom')
            return 1.0;
        if (typeof val === 'number')
            return SolarEngine.clamp(val, 0.0, 1.0);
        return 0.0;
    }

    applyImmediate(tempK, brightPct, force, darkroomMix) {
        if (this._destroyed)
            return false;

        let t = SolarEngine.clamp(tempK, SolarEngine.MIN_TEMP, SolarEngine.MAX_TEMP);
        let b = SolarEngine.clamp(brightPct, 10, SolarEngine.MAX_BRIGHTNESS);
        let dm = (darkroomMix !== undefined) ? this._normalizeDarkroomMix(darkroomMix) : 0.0;

        if (!force &&
            this._lastAppliedTemp !== null &&
            this._lastAppliedBright !== null &&
            this._lastAppliedDarkroomMix !== null &&
            Math.abs(t - this._lastAppliedTemp) < 3 &&
            Math.abs(b - this._lastAppliedBright) < 0.5 &&
            Math.abs(dm - this._lastAppliedDarkroomMix) < 0.01) {
            this._currentTemp = t;
            this._currentBright = b;
            this._currentDarkroomMix = dm;
            return true;
        }

        this._currentTemp = t;
        this._currentBright = b;
        this._currentDarkroomMix = dm;
        this._pendingGamma = { temp: t, bright: b, darkroomMix: dm, force: Boolean(force) };

        if (!this._proxy)
            return false;

        if (!this._activeCrtcs.length) {
            this._refreshResources();
            return false;
        }

        this._flushPendingGamma();
        return true;
    }

    _flushPendingGamma() {
        if (this._destroyed || this._writeInFlight || !this._pendingGamma)
            return;
        if (!this._proxy || !this._activeCrtcs.length)
            return;

        let next = this._pendingGamma;
        this._pendingGamma = null;

        if (!next.force &&
            this._lastAppliedTemp !== null &&
            this._lastAppliedBright !== null &&
            this._lastAppliedDarkroomMix !== null &&
            Math.abs(next.temp - this._lastAppliedTemp) < 3 &&
            Math.abs(next.bright - this._lastAppliedBright) < 0.5 &&
            Math.abs(next.darkroomMix - this._lastAppliedDarkroomMix) < 0.01) {
            return;
        }

        this._writeInFlight = true;
        let crtcs = this._activeCrtcs.slice();
        let lutCache = {};
        let remaining = crtcs.length;
        let hadError = false;

        const onBatchDone = () => {
            this._writeInFlight = false;
            if (this._destroyed)
                return;
            if (hadError) {
                if (!this._retriedAfterRefresh) {
                    this._retriedAfterRefresh = true;
                    this._pendingGamma = next;
                    this._refreshResources();
                }
                return;
            }
            this._retriedAfterRefresh = false;
            this._lastAppliedTemp = next.temp;
            this._lastAppliedBright = next.bright;
            this._lastAppliedDarkroomMix = next.darkroomMix;
            if (this._pendingGamma)
                this._flushPendingGamma();
        };

        for (let i = 0; i < crtcs.length; i++) {
            let crtc = crtcs[i];
            let size = crtc.lutSize || 256;
            let key = SolarEngine.normalizeConnectorName(crtc.connector || '');
            let override = this._monitorOverrides[key];

            let cTemp = next.temp;
            let cBright = next.bright;
            let cDm = next.darkroomMix;
            if (override && override.enabled === false) {
                cTemp = SolarEngine.NEUTRAL_TEMP;
                cBright = SolarEngine.NEUTRAL_BRIGHTNESS;
                cDm = 0.0;
            } else if (override) {
                cTemp = SolarEngine.clamp(cTemp + override.tempOffset, SolarEngine.MIN_TEMP, SolarEngine.MAX_TEMP);
                cBright = SolarEngine.clamp(cBright + override.brightOffset, 10, SolarEngine.MAX_BRIGHTNESS);
            }

            let cacheKey = `${size}:${Math.round(cTemp)}:${Math.round(cBright)}:${cDm.toFixed(2)}`;
            if (!lutCache[cacheKey])
                lutCache[cacheKey] = SolarEngine.buildGammaLut(size, cTemp, cBright, cDm);
            let lut = lutCache[cacheKey];

            try {
                let params = new GLib.Variant('(uuaqaqaq)', [
                    this._serial,
                    crtc.id,
                    lut.red,
                    lut.green,
                    lut.blue
                ]);
                this._proxy.call(
                    'SetCrtcGamma',
                    params,
                    Gio.DBusCallFlags.NONE,
                    DBUS_TIMEOUT_MS,
                    this._cancellable,
                    (proxy, res) => {
                        try {
                            proxy.call_finish(res);
                        } catch (e) {
                            if (e && e.matches && e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED)) {
                                remaining -= 1;
                                if (remaining === 0)
                                    onBatchDone();
                                return;
                            }
                            hadError = true;
                            if (!this._destroyed)
                                this._logError(`SetCrtcGamma failed on CRTC ${crtc.id}`, e);
                        }
                        remaining -= 1;
                        if (remaining === 0)
                            onBatchDone();
                    }
                );
            } catch (e) {
                hadError = true;
                this._logError(`SetCrtcGamma dispatch failed on CRTC ${crtc.id}`, e);
                remaining -= 1;
                if (remaining === 0)
                    onBatchDone();
            }
        }
    }

    transitionTo(targetTempK, targetBrightPct, durationMs, darkroomMix) {
        if (this._destroyed)
            return;

        let t = SolarEngine.clamp(targetTempK, SolarEngine.MIN_TEMP, SolarEngine.MAX_TEMP);
        let b = SolarEngine.clamp(targetBrightPct, 10, SolarEngine.MAX_BRIGHTNESS);
        let dm = (darkroomMix !== undefined) ? this._normalizeDarkroomMix(darkroomMix) : 0.0;
        let dur = Math.max(0, Number(durationMs) || 0);

        this._targetTemp = t;
        this._targetBright = b;
        this._targetDarkroomMix = dm;
        this._cancelFade();

        if (dur <= 40 || (
            Math.abs(t - this._currentTemp) < 3 &&
            Math.abs(b - this._currentBright) < 0.5 &&
            Math.abs(dm - this._currentDarkroomMix) < 0.01
        )) {
            this.applyImmediate(t, b, false, dm);
            return;
        }

        this._fadeFromTemp = this._currentTemp;
        this._fadeFromBright = this._currentBright;
        this._fadeFromDarkroomMix = this._currentDarkroomMix;
        this._fadeStartMs = GLib.get_monotonic_time() / 1000.0;
        this._fadeDurationMs = dur;

        this._fadeTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 33, () => {
            if (this._destroyed) {
                this._fadeTimerId = 0;
                return GLib.SOURCE_REMOVE;
            }
            let elapsed = (GLib.get_monotonic_time() / 1000.0) - this._fadeStartMs;
            let raw = SolarEngine.clamp(elapsed / this._fadeDurationMs, 0.0, 1.0);
            let k = SolarEngine.smoothstep(raw);

            let nextTemp = this._fadeFromTemp + (this._targetTemp - this._fadeFromTemp) * k;
            let nextBright = this._fadeFromBright + (this._targetBright - this._fadeFromBright) * k;
            let nextDm = this._fadeFromDarkroomMix + (this._targetDarkroomMix - this._fadeFromDarkroomMix) * k;
            this.applyImmediate(nextTemp, nextBright, false, nextDm);

            if (raw >= 1.0) {
                this._fadeTimerId = 0;
                return GLib.SOURCE_REMOVE;
            }
            return GLib.SOURCE_CONTINUE;
        });
    }

    resetImmediate() {
        this._cancelFade();
        this._targetTemp = SolarEngine.NEUTRAL_TEMP;
        this._targetBright = SolarEngine.NEUTRAL_BRIGHTNESS;
        this._targetDarkroomMix = 0.0;
        this.applyImmediate(SolarEngine.NEUTRAL_TEMP, SolarEngine.NEUTRAL_BRIGHTNESS, true, 0.0);
    }

    destroy() {
        if (this._destroyed)
            return;
        this._destroyed = true;
        this._cancelFade();
        this._pendingGamma = null;

        let proxy = this._proxy;
        let serial = this._serial;
        let crtcs = this._activeCrtcs.slice();

        if (proxy && this._proxySignalId) {
            try {
                proxy.disconnect(this._proxySignalId);
            } catch (e) {
                // ignore
            }
            this._proxySignalId = 0;
        }

        // Fire-and-forget async reset to neutral on all known active CRTCs (never call_sync!)
        if (proxy && crtcs.length > 0) {
            let lutCache = {};
            for (let i = 0; i < crtcs.length; i++) {
                let crtc = crtcs[i];
                let size = crtc.lutSize || 256;
                if (!lutCache[size]) {
                    lutCache[size] = SolarEngine.buildGammaLut(
                        size,
                        SolarEngine.NEUTRAL_TEMP,
                        SolarEngine.NEUTRAL_BRIGHTNESS,
                        0.0
                    );
                }
                let lut = lutCache[size];
                try {
                    let params = new GLib.Variant('(uuaqaqaq)', [
                        serial,
                        crtc.id,
                        lut.red,
                        lut.green,
                        lut.blue
                    ]);
                    proxy.call(
                        'SetCrtcGamma',
                        params,
                        Gio.DBusCallFlags.NONE,
                        DBUS_TIMEOUT_MS,
                        null,
                        (p, res) => {
                            try {
                                p.call_finish(res);
                            } catch (e) {
                                // ignore during teardown
                            }
                        }
                    );
                } catch (e) {
                    // ignore during teardown
                }
            }
        }

        if (this._colorSettings && this._colorSignalId) {
            try {
                this._colorSettings.disconnect(this._colorSignalId);
            } catch (e) {
                // ignore
            }
            this._colorSignalId = 0;
        }

        if (this._suppressedSystemNightLight && this._colorSettings) {
            try {
                this._internalColorChange = true;
                this._colorSettings.set_boolean(COLOR_KEY_ENABLED, true);
                this._internalColorChange = false;
                this._setSuppressed(false);
            } catch (e) {
                this._internalColorChange = false;
            }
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
        this._colorSettings = null;
    }
};
