// -*- mode: js; js-indent-level: 4; indent-tabs-mode: nil -*-

const Applet = imports.ui.applet;
const Clutter = imports.gi.Clutter;
const Gettext = imports.gettext;
const GLib = imports.gi.GLib;
const Main = imports.ui.main;
const Meta = imports.gi.Meta;
const PopupMenu = imports.ui.popupMenu;
const Settings = imports.ui.settings;
const St = imports.gi.St;
const Tooltips = imports.ui.tooltips;
const SignalManager = imports.misc.signalManager;
const Extension = imports.ui.extension;

const Me = Extension.getCurrentExtension();
const SolarEngine = Me.imports.solarEngine;
const GammaController = Me.imports.gammaController;
const BacklightController = Me.imports.backlightController;
const SystemMonitor = Me.imports.systemMonitor;
const EyeBreakController = Me.imports.eyeBreakController;
const HookRunner = Me.imports.hookRunner;
const LocationService = Me.imports.locationService;
const Widgets = Me.imports.lightbulbWidgets;

const UUID = 'night-light-plus@atomicdonuts';
const PREVIEW_SPEEDS = [0.5, 1, 2];
const GEO_REFRESH_MS = 24 * 60 * 60 * 1000;
const GEO_RETRY_BACKOFF_MS = [5 * 60000, 15 * 60000, 30 * 60000, 60 * 60000, 180 * 60000, 360 * 60000];
const SCROLL_DEBOUNCE_MS = 80;

Gettext.bindtextdomain(UUID, GLib.build_filenamev([GLib.get_user_data_dir(), 'locale']));

function _(str) {
    return Gettext.dgettext(UUID, str);
}

const HOTKEY_IDS = [
    'open-popup',
    'toggle-enabled',
    'pause-until-next',
    'movie-mode',
    'darkroom-mode'
];

class NightLightPlusApplet extends Applet.TextIconApplet {
    constructor(metadata, orientation, panel_height, instanceId) {
        super(orientation, panel_height, instanceId);

        this.metadata = metadata;
        this.instanceId = instanceId;
        this._signals = new SignalManager.SignalManager();
        this._destroyed = false;

        this.setAllowedLayout(Applet.AllowedLayout.BOTH);
        if (typeof this.set_show_label_in_vertical_panels === 'function')
            this.set_show_label_in_vertical_panels(false);

        this.settings = new Settings.AppletSettings(this, metadata.uuid, instanceId);
        this._bindSettings();

        // Runtime state
        this._lastAppliedEnabled = Boolean(this.enabled);
        this._pauseUntilMs = 0;
        this._pauseReason = '';
        this._specialMode = 'none'; // 'none' | 'movie' | 'darkroom' | 'force-night'
        this._specialModeUntilMs = 0;
        this._lastRealPhase = null;
        this._lastScheduledPhase = null;
        this._pausedBySystemNightLight = false;
        this._isFullscreenPaused = false;
        this._excludedAppName = '';
        this._lastTrackableApp = null;
        this._focusedWindow = null;
        this._focusedWindowSignalId = 0;
        this._windowDebounceId = 0;
        this._reapplyTimerIds = [];
        this._scrollDebounceId = 0;
        this._pendingScrollTemp = 0;
        this._pendingScrollBright = 0;

        this._preview24hId = 0;
        this._preview24hHour = null;
        this._previewSpeedIndex = 1; // 1x default (6s)
        this._scrubHour = null;
        this._scrubRevertId = 0;
        this._returnAnimId = 0;
        this._returnHour = null;
        this._returnFromHour = 0;
        this._returnTargetHour = 0;
        this._returnStartMs = 0;
        this._returnDurationMs = 0;
        this._sliderPreviewProfile = null;
        this._sliderPreviewTemp = null;
        this._sliderPreviewBright = null;
        this._sliderRevertId = 0;
        this._selectedKeyframeIdx = -1;
        this._draftKeyframes = null;
        this._tickId = 0;
        this._lastGeoFetchMs = 0;
        this._nextGeoAttemptMs = 0;
        this._geoFailCount = 0;

        // Backend services (100% async!)
        this._location = new LocationService.LocationService();
        this._hooks = new HookRunner.HookRunner();
        this._backlight = new BacklightController.BacklightController({
            onUserOverride: () => {
                if (!this._destroyed)
                    this._refreshUI();
            }
        });
        this._sysMonitor = new SystemMonitor.SystemMonitor({
            onResume: () => {
                if (!this._destroyed && this._gamma)
                    this._gamma.refreshAndReapply();
            },
            onUnlock: () => {
                if (!this._destroyed && this._gamma)
                    this._gamma.refreshAndReapply();
            },
            onLockChanged: () => {
                if (!this._destroyed)
                    this._refreshUI();
            },
            onBatteryChanged: () => {
                if (!this._destroyed && this.batteryDimEnabled)
                    this._evaluateAndApply(false);
            },
            onIdleChanged: () => {
                if (!this._destroyed && this.idleDimEnabled)
                    this._evaluateAndApply(false);
            }
        });
        this._eyeBreak = new EyeBreakController.EyeBreakController({
            getIdleTimeMs: () => this._sysMonitor ? this._sysMonitor.getIdleTimeMs() : 0,
            isContextPaused: () => (
                !this._lastAppliedEnabled ||
                this._isManuallyPaused() ||
                this._isFullscreenPaused ||
                Boolean(this._excludedAppName) ||
                (this._sysMonitor ? this._sysMonitor.isLocked() : false)
            ),
            onBreakStart: (durSec) => {
                if (this._destroyed)
                    return;
                Main.notify(
                    _('Night Light Plus'),
                    _('20-20-20 Eye Break — Look at something distant for %ds').format(durSec)
                );
                if (this.eyeBreakSoftDim)
                    this._evaluateAndApply(false);
            },
            onBreakEnd: () => {
                if (!this._destroyed && this.eyeBreakSoftDim)
                    this._evaluateAndApply(false);
            },
            onTick: (state) => {
                if (!this._destroyed && this.menu && this.menu.isOpen && this._eyeBreakBar)
                    this._eyeBreakBar.update(state);
            }
        });

        this._gamma = new GammaController.GammaController({
            onReady: () => {
                if (!this._destroyed)
                    this._evaluateAndApply(true);
            },
            onMonitorsChanged: () => {
                if (!this._destroyed && this.menu && this.menu.isOpen)
                    this._refreshUI();
            },
            onSystemNightLightConflict: (enabled) => this._onSystemNightLightConflict(enabled),
            onSuppressionChanged: (flag) => {
                if (this.settings)
                    this.didSuppressSystemNightLight = Boolean(flag);
            }
        });
        this._gamma.setMonitorOverrides(this.monitorOverrides);
        this._systemCoords = this._gamma.getSystemCoordinates();

        // Popup menu
        this.menuManager = new PopupMenu.PopupMenuManager(this);
        this.menu = new Applet.AppletPopupMenu(this, orientation);
        this.menu.box.add_style_class_name('nlp-popup');
        this.menuManager.addMenu(this.menu);

        this._buildMenu();
        this._applyPopupWidth();

        // Signals
        this._signals.connect(this.menu, 'open-state-changed', (menu, isOpen) => {
            if (isOpen) {
                this._syncProfileTabToCurrentPhase();
                this._refreshUI();
            } else {
                this._stopSliderPreview(true);
                this._stopScrub(true);
                this._stopReturnGlide(true);
                this._stopPreview24h(true);
            }
        });
        this._signals.connect(this.actor, 'scroll-event', (actor, event) => this._onPanelScroll(event));

        this._connectWindowMonitoring();
        this._setKeybindings();

        // Start async backends
        this._gamma.start();
        this._backlight.start();
        this._sysMonitor.start();
        this._sysMonitor.setIdleDimConfig(this.idleDimEnabled, this.idleDimMinutes);
        this._eyeBreak.configure({
            enabled: this.eyeBreakEnabled,
            intervalMin: this.eyeBreakIntervalMin,
            durationSec: this.eyeBreakDurationSec
        });

        if (this.didSuppressSystemNightLight) {
            let adopted = this._gamma.adoptPersistedSuppression();
            if (!adopted) {
                this.didSuppressSystemNightLight = false;
            } else if (!(this.enabled && this.disableSystemNightLight)) {
                this._gamma.suppressSystemNightLight(false);
            }
        }

        if (this.enabled && this.disableSystemNightLight) {
            let disabledNow = this._gamma.suppressSystemNightLight(true);
            if (disabledNow)
                this._schedulePostSuppressReapply();
        } else if (this.enabled && this._gamma.isSystemNightLightEnabled()) {
            this._pausedBySystemNightLight = true;
        }

        if (this.scheduleMode === 'solar' && this.locationMode === 'auto')
            this._detectLocation(false);

        // Initial apply & periodic scheduler (every 10 seconds)
        this._checkFocusedWindow();
        this._evaluateAndApply(true);
        this._tickId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 10, () => {
            if (this._destroyed) {
                this._tickId = 0;
                return GLib.SOURCE_REMOVE;
            }
            if (this.scheduleMode === 'solar' && this.locationMode === 'auto' &&
                Date.now() >= this._nextGeoAttemptMs) {
                this._detectLocation(false);
            }
            this._evaluateAndApply(false);
            return GLib.SOURCE_CONTINUE;
        });
    }

    _bindSettings() {
        const bind = (key, prop, cb) => {
            this.settings.bind(key, prop, cb);
        };

        // Profiles & Modes
        bind('enabled', 'enabled', () => this._onEnabledChanged());
        bind('dayTemperature', 'dayTemperature', () => this._onProfileSettingChanged());
        bind('dayBrightness', 'dayBrightness', () => this._onProfileSettingChanged());
        bind('nightTemperature', 'nightTemperature', () => this._onProfileSettingChanged());
        bind('nightBrightness', 'nightBrightness', () => this._onProfileSettingChanged());
        bind('movieTemperature', 'movieTemperature', () => this._evaluateAndApply(false));
        bind('movieBrightness', 'movieBrightness', () => this._evaluateAndApply(false));
        bind('darkroomBrightness', 'darkroomBrightness', () => this._evaluateAndApply(false));
        bind('specialModeDuration', 'specialModeDuration', null);

        // Schedule
        bind('scheduleMode', 'scheduleMode', () => this._evaluateAndApply(false));
        bind('locationMode', 'locationMode', () => this._onLocationModeChanged());
        bind('latitude', 'latitude', () => this._evaluateAndApply(false));
        bind('longitude', 'longitude', () => this._evaluateAndApply(false));
        bind('manualSunrise', 'manualSunrise', () => this._evaluateAndApply(false));
        bind('manualSunset', 'manualSunset', () => this._evaluateAndApply(false));
        bind('transitionDuration', 'transitionDuration', () => this._evaluateAndApply(false));
        bind('transitionOffset', 'transitionOffset', () => this._evaluateAndApply(false));

        // Curve
        bind('curveMode', 'curveMode', () => this._onCurveSettingChanged());
        bind('solarCurveSpread', 'solarCurveSpread', () => this._onCurveSettingChanged());
        bind('solarSeasonalAdapt', 'solarSeasonalAdapt', () => this._onCurveSettingChanged());
        bind('curvePreset', 'curvePreset', null);
        bind('curveKeyframes', 'curveKeyframes', () => this._onCurveSettingChanged());

        // Displays & Backlight
        bind('monitorOverrides', 'monitorOverrides', () => this._onMonitorOverridesChanged());
        bind('hardwareBacklightSync', 'hardwareBacklightSync', () => this._onBacklightSettingChanged());
        bind('subZeroThreshold', 'subZeroThreshold', () => this._evaluateAndApply(false));
        bind('enableDdcutil', 'enableDdcutil', () => this._onBacklightSettingChanged());

        // Automation
        bind('pauseOnFullscreen', 'pauseOnFullscreen', () => this._scheduleWindowCheck());
        bind('excludedApps', 'excludedApps', () => this._scheduleWindowCheck());
        bind('smoothTransitionMs', 'smoothTransitionMs', null);
        bind('disableSystemNightLight', 'disableSystemNightLight', () => this._onCoexistenceSettingChanged());
        bind('batteryDimEnabled', 'batteryDimEnabled', () => this._evaluateAndApply(false));
        bind('batteryBrightOffset', 'batteryBrightOffset', () => this._evaluateAndApply(false));
        bind('idleDimEnabled', 'idleDimEnabled', () => this._onIdleSettingChanged());
        bind('idleDimMinutes', 'idleDimMinutes', () => this._onIdleSettingChanged());
        bind('idleDimAmount', 'idleDimAmount', () => this._evaluateAndApply(false));
        bind('eyeBreakEnabled', 'eyeBreakEnabled', () => this._onEyeBreakSettingChanged());
        bind('eyeBreakIntervalMin', 'eyeBreakIntervalMin', () => this._onEyeBreakSettingChanged());
        bind('eyeBreakDurationSec', 'eyeBreakDurationSec', () => this._onEyeBreakSettingChanged());
        bind('eyeBreakSoftDim', 'eyeBreakSoftDim', () => this._evaluateAndApply(false));
        bind('eyeBreakDimAmount', 'eyeBreakDimAmount', () => this._evaluateAndApply(false));

        // Extras & Shortcuts
        bind('showTempLabel', 'showTempLabel', () => this._refreshUI());
        bind('scrollAction', 'scrollAction', null);
        bind('popupWidth', 'popupWidth', () => this._applyPopupWidth());
        bind('hookScriptPath', 'hookScriptPath', null);
        bind('keyOpen', 'keyOpen', () => this._setKeybindings());
        bind('keyToggle', 'keyToggle', () => this._setKeybindings());
        bind('keyPauseUntilNext', 'keyPauseUntilNext', () => this._setKeybindings());
        bind('keyMovieMode', 'keyMovieMode', () => this._setKeybindings());
        bind('keyDarkroomMode', 'keyDarkroomMode', () => this._setKeybindings());
        bind('didSuppressSystemNightLight', 'didSuppressSystemNightLight', null);
    }

    _buildMenu() {
        // Header row: Title + Live status | Gear button + On/Off switch
        this._headerBox = new St.BoxLayout({
            vertical: false,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
            style_class: 'nlp-header'
        });

        let headerText = new St.BoxLayout({
            vertical: true,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
            style_class: 'nlp-header-text'
        });
        this._titleLabel = new St.Label({
            text: _('Night Light Plus'),
            style_class: 'nlp-title'
        });
        this._subtitleLabel = new St.Label({
            text: _('Initializing…'),
            style_class: 'nlp-subtitle'
        });
        headerText.add_child(this._titleLabel);
        headerText.add_child(this._subtitleLabel);
        this._headerBox.add_child(headerText);

        let headerControls = new St.BoxLayout({
            vertical: false,
            y_align: Clutter.ActorAlign.CENTER,
            style_class: 'nlp-header-controls'
        });

        this._settingsBtn = new St.Button({
            style_class: 'nlp-icon-button',
            reactive: true,
            can_focus: true,
            track_hover: true,
            y_align: Clutter.ActorAlign.CENTER,
            child: new St.Icon({
                icon_name: 'xsi-preferences-symbolic',
                icon_type: St.IconType.SYMBOLIC,
                icon_size: 16
            })
        });
        this._settingsTooltip = new Tooltips.Tooltip(this._settingsBtn, _('Configure Night Light Plus'));
        this._signals.connect(this._settingsBtn, 'clicked', () => {
            this.menu.close();
            this.configureApplet();
        });

        this._enableSwitch = new PopupMenu.Switch(Boolean(this.enabled));
        this._enableBtn = new St.Button({
            reactive: true,
            can_focus: true,
            track_hover: true,
            y_align: Clutter.ActorAlign.CENTER,
            child: this._enableSwitch.actor
        });
        this._signals.connect(this._enableBtn, 'clicked', () => {
            this._setEnabledImmediate(!this._lastAppliedEnabled);
        });

        headerControls.add_child(this._settingsBtn);
        headerControls.add_child(this._enableBtn);
        this._headerBox.add_child(headerControls);
        this.menu.box.add_child(this._headerBox);

        // Adaptive multi-monitor chips (hidden if <= 1 monitor)
        this._monitorBar = new Widgets.MonitorChipsBar({
            onToggleMonitor: (connector) => this._toggleMonitorEnabled(connector)
        });
        this.menu.box.add_child(this._monitorBar.actor);

        // Interactive 24h Solar curve chart + embedded Preview & Speed controls
        this._chart = new Widgets.SolarCurveChart({
            onScrubStart: (hour) => this._onScrubStart(hour),
            onScrubMove: (hour) => this._onScrubMove(hour),
            onScrubEnd: () => this._onScrubEnd(),
            onTogglePreview: () => this._togglePreview24h(),
            onCycleSpeed: () => this._cyclePreviewSpeed(),
            onSelectKeyframe: (rawIdx) => this._onSelectKeyframe(rawIdx)
        });
        this.menu.box.add_child(this._chart.actor);

        // Day / Night profile tabs, keyframe navigator, sliders, and quick presets
        this._profileControls = new Widgets.ProfileControls({
            onProfileChanged: (profile, temp, bright) => this._onSliderProfileChanged(profile, temp, bright),
            onProfileCommit: (profile, temp, bright) => this._onSliderProfileCommit(profile, temp, bright),
            onPreviewEnd: () => this._scheduleSliderRevert(),
            onApplyPreset: (preset) => this._onApplyPreset(preset),
            onSelectKeyframe: (rawIdx) => this._onSelectKeyframe(rawIdx),
            onKeyframeChanged: (rawIdx, temp, bright) => this._onKeyframeChanged(rawIdx, temp, bright),
            onKeyframeCommit: (rawIdx, temp, bright) => this._onKeyframeCommit(rawIdx, temp, bright),
            onOpenSettings: () => {
                this.menu.close();
                this.configureApplet();
            }
        });
        this.menu.box.add_child(this._profileControls.actor);

        // Adaptive 20-20-20 eye-break bar (hidden when timer is off)
        this._eyeBreakBar = new Widgets.EyeBreakBar({
            onSnooze: (mins) => { if (this._eyeBreak) this._eyeBreak.snooze(mins); },
            onSkip: () => { if (this._eyeBreak) this._eyeBreak.skipBreak(); },
            onReset: () => { if (this._eyeBreak) this._eyeBreak.reset(); }
        });
        this.menu.box.add_child(this._eyeBreakBar.actor);

        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        // Quick action bar: "Pause for" + Viewing Modes + Exclude active app + Re-sync backlight
        this._actionBar = new Widgets.QuickActionBar({
            onPauseMinutes: (mins) => this._pauseForMinutes(mins),
            onPauseUntilNext: () => this._pauseUntilNextTransition(),
            onToggleMovie: () => this._toggleSpecialMode('movie'),
            onToggleDarkroom: () => this._toggleSpecialMode('darkroom'),
            onForceNight: () => this._forceNightUntilSunrise(),
            onResume: () => this._resume(),
            onToggleExcludeApp: () => this._toggleExcludeLastApp(),
            onResyncBacklight: () => this._resyncBacklight()
        });
        this.menu.box.add_child(this._actionBar.actor);
    }

    _applyPopupWidth() {
        let w = SolarEngine.clamp(Number(this.popupWidth) || 340, 300, 480);
        if (this.menu && this.menu.box)
            this.menu.box.set_style(`width: ${w}px;`);
    }

    _buildConfig() {
        let lat = Number(this.latitude);
        let lon = Number(this.longitude);
        if (this.scheduleMode === 'solar' && this.locationMode === 'timezone') {
            let tzName = 'UTC';
            try {
                tzName = GLib.TimeZone.new_local().get_identifier();
            } catch (e) {
                tzName = 'UTC';
            }
            let coords = SolarEngine.getTimezoneCoords(tzName, this._systemCoords);
            lat = coords.lat;
            lon = coords.lon;
        }
        return {
            scheduleMode: this.scheduleMode || 'solar',
            latitude: isNaN(lat) ? 41.90 : lat,
            longitude: isNaN(lon) ? 12.48 : lon,
            manualSunrise: this.manualSunrise || '07:00',
            manualSunset: this.manualSunset || '20:00',
            transitionDuration: Number(this.transitionDuration) || 40,
            transitionOffset: Number(this.transitionOffset) || 0,
            curveMode: this.curveMode || 'trapezoid',
            solarCurveSpread: (this.solarCurveSpread !== undefined) ? Number(this.solarCurveSpread) : 60,
            solarSeasonalAdapt: Boolean(this.solarSeasonalAdapt),
            curveKeyframes: this._draftKeyframes || this.curveKeyframes || SolarEngine.CURVE_PRESETS.circadian,
            dayTemperature: Number(this.dayTemperature) || SolarEngine.NEUTRAL_TEMP,
            dayBrightness: Number(this.dayBrightness) || SolarEngine.NEUTRAL_BRIGHTNESS,
            nightTemperature: Number(this.nightTemperature) || 3400,
            nightBrightness: Number(this.nightBrightness) || 85
        };
    }

    _isCustomCurveMode() {
        let cm = this.curveMode || 'trapezoid';
        return cm === 'custom-polygon' || cm === 'custom-spline';
    }

    _getNormalizedKeyframes(cfg) {
        let c = cfg || this._buildConfig();
        return SolarEngine.normalizeKeyframes(
            c.curveKeyframes,
            c.dayTemperature,
            c.dayBrightness,
            c.nightTemperature,
            c.nightBrightness
        );
    }

    _ensureValidSelectedKeyframe(now, cfg) {
        let pts = this._getNormalizedKeyframes(cfg);
        let found = pts.some(p => p.rawIndex >= 0 && p.rawIndex === this._selectedKeyframeIdx);
        if (!found) {
            let nowH = this._currentFractionalHour(now || new Date());
            let best = pts[0];
            let bestDist = 999.0;
            for (let i = 0; i < pts.length; i++) {
                if (pts[i].rawIndex < 0)
                    continue;
                let diff = Math.abs(pts[i].hour - nowH);
                let dist = Math.min(diff, 24.0 - diff);
                if (dist < bestDist) {
                    bestDist = dist;
                    best = pts[i];
                }
            }
            this._selectedKeyframeIdx = (best && best.rawIndex >= 0) ? best.rawIndex : -1;
        }
        return pts;
    }

    _getOverridesMap() {
        let map = {};
        let list = Array.isArray(this.monitorOverrides) ? this.monitorOverrides : [];
        for (let i = 0; i < list.length; i++) {
            let r = list[i];
            if (r && typeof r.connector === 'string') {
                let k = SolarEngine.normalizeConnectorName(r.connector);
                if (k)
                    map[k] = r;
            }
        }
        return map;
    }

    _currentFractionalHour(date) {
        let d = date || new Date();
        return d.getHours() + d.getMinutes() / 60.0 + d.getSeconds() / 3600.0;
    }

    _isManuallyPaused() {
        return this._pauseUntilMs > 0 && Date.now() < this._pauseUntilMs;
    }

    _onMonitorOverridesChanged() {
        if (this._destroyed || !this._gamma)
            return;
        this._gamma.setMonitorOverrides(this.monitorOverrides);
        this._evaluateAndApply(true);
    }

    _toggleMonitorEnabled(connector) {
        let list = Array.isArray(this.monitorOverrides) ? this.monitorOverrides.map(r => Object.assign({}, r)) : [];
        let key = SolarEngine.normalizeConnectorName(connector);
        let found = false;
        for (let i = 0; i < list.length; i++) {
            if (SolarEngine.normalizeConnectorName(list[i].connector || '') === key) {
                list[i].enabled = list[i].enabled === false;
                found = true;
                break;
            }
        }
        if (!found) {
            list.push({ connector: connector, enabled: false, tempOffset: 0, brightOffset: 0 });
        }
        this.monitorOverrides = list;
        this._onMonitorOverridesChanged();
    }

    onRefreshMonitors() {
        if (!this._gamma)
            return;
        let connected = this._gamma.getConnectedMonitors();
        let list = Array.isArray(this.monitorOverrides) ? this.monitorOverrides.map(r => Object.assign({}, r)) : [];
        let existingKeys = {};
        for (let i = 0; i < list.length; i++) {
            if (list[i] && list[i].connector)
                existingKeys[SolarEngine.normalizeConnectorName(list[i].connector)] = true;
        }
        let added = 0;
        for (let i = 0; i < connected.length; i++) {
            let conn = connected[i].connector;
            let k = SolarEngine.normalizeConnectorName(conn);
            if (!existingKeys[k]) {
                list.push({ connector: conn, enabled: true, tempOffset: 0, brightOffset: 0 });
                existingKeys[k] = true;
                added += 1;
            }
        }
        this.monitorOverrides = list;
        this._gamma.setMonitorOverrides(list);
        this._refreshUI();
        Main.notify(
            _('Night Light Plus'),
            added > 0
                ? _('Detected %d new monitor(s).').format(added)
                : _('Monitor list is up to date (%d connected).').format(connected.length)
        );
    }

    _onBacklightSettingChanged() {
        if (this._destroyed)
            return;
        if (this._backlight) {
            this._backlight.clearYield();
            if (this.hardwareBacklightSync && this.enableDdcutil)
                this._backlight.detectDdcDisplays();
        }
        this._evaluateAndApply(false);
    }

    _resyncBacklight() {
        if (this._backlight)
            this._backlight.clearYield();
        this._evaluateAndApply(false);
    }

    _onIdleSettingChanged() {
        if (this._destroyed)
            return;
        if (this._sysMonitor)
            this._sysMonitor.setIdleDimConfig(this.idleDimEnabled, this.idleDimMinutes);
        this._evaluateAndApply(false);
    }

    _onEyeBreakSettingChanged() {
        if (this._destroyed)
            return;
        if (this._eyeBreak) {
            this._eyeBreak.configure({
                enabled: this.eyeBreakEnabled,
                intervalMin: this.eyeBreakIntervalMin,
                durationSec: this.eyeBreakDurationSec
            });
        }
        this._evaluateAndApply(false);
    }

    _clearReapplyTimers() {
        for (let i = 0; i < this._reapplyTimerIds.length; i++) {
            try { GLib.source_remove(this._reapplyTimerIds[i]); } catch (e) { /* ignore */ }
        }
        this._reapplyTimerIds = [];
    }

    _schedulePostSuppressReapply() {
        this._clearReapplyTimers();
        for (const delayMs of [1500, 3000]) {
            let id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, delayMs, () => {
                this._reapplyTimerIds = this._reapplyTimerIds.filter(x => x !== id);
                if (!this._destroyed && this._lastAppliedEnabled && !this._pausedBySystemNightLight) {
                    if (this._preview24hId === 0 && this._scrubHour === null &&
                        this._returnHour === null && this._sliderPreviewProfile === null) {
                        this._evaluateAndApply(true);
                    }
                }
                return GLib.SOURCE_REMOVE;
            });
            this._reapplyTimerIds.push(id);
        }
    }

    _setEnabledImmediate(next) {
        let enabled = Boolean(next);
        this._lastAppliedEnabled = enabled;
        if (this._enableSwitch)
            this._enableSwitch.setToggleState(enabled);
        this.enabled = enabled;
        this._applyEnabledState(enabled);
    }

    _onEnabledChanged() {
        if (this._destroyed)
            return;
        let next = Boolean(this.enabled);
        if (next === this._lastAppliedEnabled)
            return;
        this._lastAppliedEnabled = next;
        this._applyEnabledState(next);
    }

    _applyEnabledState(enabled) {
        if (this._enableSwitch)
            this._enableSwitch.setToggleState(enabled);

        if (enabled) {
            if (this.disableSystemNightLight) {
                let disabledNow = this._gamma.suppressSystemNightLight(true);
                this._pausedBySystemNightLight = false;
                if (disabledNow)
                    this._schedulePostSuppressReapply();
            } else {
                this._pausedBySystemNightLight = this._gamma.isSystemNightLightEnabled();
            }
        } else {
            this._clearReapplyTimers();
            this._stopPreview24h(false);
            this._stopScrub(false);
            this._stopReturnGlide(false);
            this._stopSliderPreview(false);
            this._pauseUntilMs = 0;
            this._pauseReason = '';
            this._specialMode = 'none';
            this._specialModeUntilMs = 0;
            this._gamma.suppressSystemNightLight(false);
            this._pausedBySystemNightLight = false;
        }
        this._evaluateAndApply(false);
    }

    _onCoexistenceSettingChanged() {
        if (this._destroyed)
            return;
        if (this._lastAppliedEnabled && this.disableSystemNightLight) {
            let disabledNow = this._gamma.suppressSystemNightLight(true);
            this._pausedBySystemNightLight = false;
            if (disabledNow)
                this._schedulePostSuppressReapply();
        } else if (!this.disableSystemNightLight) {
            this._clearReapplyTimers();
            this._gamma.suppressSystemNightLight(false);
            this._pausedBySystemNightLight = this._gamma.isSystemNightLightEnabled();
        }
        this._evaluateAndApply(false);
    }

    _onSystemNightLightConflict(systemEnabled) {
        if (this._destroyed)
            return;
        if (systemEnabled) {
            this._clearReapplyTimers();
            this._pausedBySystemNightLight = true;
            if (this._backlight)
                this._backlight.restoreBaseline(false);
            this._gamma.resetImmediate();
        } else {
            this._pausedBySystemNightLight = false;
        }
        this._evaluateAndApply(false);
    }

    _onProfileSettingChanged() {
        if (this._destroyed)
            return;
        if (this._profileControls && this._sliderPreviewProfile === null) {
            this._profileControls.setProfiles(
                this.dayTemperature,
                this.dayBrightness,
                this.nightTemperature,
                this.nightBrightness
            );
        }
        this._evaluateAndApply(false);
    }

    _onApplyPreset(preset) {
        if (this._destroyed || !preset)
            return;
        this.nightTemperature = preset.temp;
        this.nightBrightness = preset.bright;
        if (this._profileControls) {
            this._profileControls.selectProfile('night');
            this._profileControls.setProfiles(
                this.dayTemperature,
                this.dayBrightness,
                preset.temp,
                preset.bright
            );
        }
        this._onSliderProfileChanged('night', preset.temp, preset.bright);
        this._scheduleSliderRevert();
    }

    _onLocationModeChanged() {
        if (this._destroyed)
            return;
        if (this.scheduleMode === 'solar' && this.locationMode === 'auto') {
            this._geoFailCount = 0;
            this._nextGeoAttemptMs = 0;
            this._detectLocation(false);
        }
        this._evaluateAndApply(false);
    }

    onDetectLocation() {
        this._detectLocation(true);
    }

    _detectLocation(notifyUser) {
        if (this._destroyed || !this._location)
            return;
        // Guard against overlapping scheduler ticks while request is in flight
        this._nextGeoAttemptMs = Date.now() + GEO_RETRY_BACKOFF_MS[0];
        this._location.detect((err, loc) => {
            if (this._destroyed)
                return;
            if (err || !loc) {
                let idx = Math.min(this._geoFailCount, GEO_RETRY_BACKOFF_MS.length - 1);
                this._nextGeoAttemptMs = Date.now() + GEO_RETRY_BACKOFF_MS[idx];
                this._geoFailCount += 1;
                let msg = err ? (err.message || String(err)) : 'Unknown error';
                global.logError(`[night-light-plus] Geolocation failed: ${msg}`);
                if (notifyUser)
                    Main.notify(_('Night Light Plus'), _('Could not detect location: %s').format(msg));
                return;
            }
            this._geoFailCount = 0;
            this.latitude = loc.lat;
            this.longitude = loc.lon;
            this._lastGeoFetchMs = Date.now();
            this._nextGeoAttemptMs = this._lastGeoFetchMs + GEO_REFRESH_MS;
            if (notifyUser && this.locationMode === 'timezone')
                this.locationMode = 'manual';
            this._evaluateAndApply(false);
            if (notifyUser) {
                let body = loc.city
                    ? _('Location detected: %s (%.2f°, %.2f°)').format(loc.city, loc.lat, loc.lon)
                    : _('Location detected: %.2f°, %.2f°').format(loc.lat, loc.lon);
                Main.notify(_('Night Light Plus'), body);
            }
        });
    }

    _onCurveSettingChanged() {
        if (this._destroyed)
            return;
        if (this._isCustomCurveMode())
            this._ensureValidSelectedKeyframe(new Date(), this._buildConfig());
        this._evaluateAndApply(false);
    }

    _onSelectKeyframe(rawIndex) {
        if (this._destroyed || typeof rawIndex !== 'number' || rawIndex < 0)
            return;
        this._selectedKeyframeIdx = rawIndex;
        this._refreshUI();
    }

    _cloneKeyframesWithIndexMap(rawList, targetRawIndex) {
        if (!Array.isArray(rawList))
            return { list: [], mappedIndex: -1 };
        let list = [];
        let mappedIndex = -1;
        for (let i = 0; i < rawList.length; i++) {
            let item = rawList[i];
            if (!item || typeof item !== 'object')
                continue;
            if (i === targetRawIndex)
                mappedIndex = list.length;
            list.push({
                time: typeof item.time === 'string' ? item.time : '12:00',
                temp: Math.round(SolarEngine.clamp(Number(item.temp), SolarEngine.MIN_TEMP, SolarEngine.MAX_TEMP)),
                bright: Math.round(SolarEngine.clamp(Number(item.bright), SolarEngine.MIN_BRIGHTNESS, SolarEngine.MAX_BRIGHTNESS))
            });
        }
        return { list, mappedIndex };
    }

    _onKeyframeChanged(rawIndex, temp, bright) {
        if (this._destroyed || typeof rawIndex !== 'number' || rawIndex < 0)
            return;
        let base = this._draftKeyframes || this.curveKeyframes;
        let { list: nextList, mappedIndex } = this._cloneKeyframesWithIndexMap(base, rawIndex);
        if (mappedIndex < 0 || !nextList[mappedIndex])
            return;
        nextList[mappedIndex].temp = Math.round(SolarEngine.clamp(temp, SolarEngine.MIN_TEMP, SolarEngine.MAX_TEMP));
        nextList[mappedIndex].bright = Math.round(SolarEngine.clamp(bright, SolarEngine.MIN_BRIGHTNESS, SolarEngine.MAX_BRIGHTNESS));
        this._draftKeyframes = nextList;
        this._selectedKeyframeIdx = mappedIndex;

        if (this._lastAppliedEnabled && !this._pausedBySystemNightLight &&
            this._preview24hId === 0 && this._scrubHour === null && this._returnHour === null &&
            !this._isManuallyPaused() && !this._isFullscreenPaused &&
            !this._excludedAppName && this._specialMode === 'none') {
            this._cancelSliderRevert();
            this._sliderPreviewProfile = 'keyframe';
            this._sliderPreviewTemp = nextList[mappedIndex].temp;
            this._sliderPreviewBright = nextList[mappedIndex].bright;
            this._gamma.applyImmediate(nextList[mappedIndex].temp, nextList[mappedIndex].bright, false, 0.0);
        }
        this._refreshUI();
    }

    _onKeyframeCommit(rawIndex, temp, bright) {
        if (this._destroyed || typeof rawIndex !== 'number' || rawIndex < 0)
            return;
        let base = this._draftKeyframes || this.curveKeyframes;
        let { list: nextList, mappedIndex } = this._cloneKeyframesWithIndexMap(base, rawIndex);
        if (mappedIndex < 0 || !nextList[mappedIndex]) {
            this._draftKeyframes = null;
            return;
        }
        nextList[mappedIndex].temp = Math.round(SolarEngine.clamp(temp, SolarEngine.MIN_TEMP, SolarEngine.MAX_TEMP));
        nextList[mappedIndex].bright = Math.round(SolarEngine.clamp(bright, SolarEngine.MIN_BRIGHTNESS, SolarEngine.MAX_BRIGHTNESS));
        this._draftKeyframes = null;
        this._selectedKeyframeIdx = mappedIndex;
        this.curveKeyframes = nextList;
        this._refreshUI();
    }

    onApplyCurvePreset() {
        let key = this.curvePreset || 'circadian';
        let preset = SolarEngine.CURVE_PRESETS[key] || SolarEngine.CURVE_PRESETS.circadian;
        this._draftKeyframes = null;
        this.curveKeyframes = SolarEngine.cloneKeyframes(preset);
        this._selectedKeyframeIdx = -1;
        if (this._isCustomCurveMode())
            this._ensureValidSelectedKeyframe(new Date(), this._buildConfig());
        this._evaluateAndApply(false);
        Main.notify(_('Night Light Plus'), _('Applied curve preset: %s').format(key));
    }

    onResetCurve() {
        this._draftKeyframes = null;
        this.curveMode = SolarEngine.DEFAULTS.curveMode;
        this.solarCurveSpread = SolarEngine.DEFAULTS.solarCurveSpread;
        this.solarSeasonalAdapt = SolarEngine.DEFAULTS.solarSeasonalAdapt;
        this.curvePreset = SolarEngine.DEFAULTS.curvePreset;
        this.curveKeyframes = SolarEngine.cloneKeyframes(SolarEngine.CURVE_PRESETS.circadian);
        this._selectedKeyframeIdx = -1;
        this._evaluateAndApply(false);
    }

    _syncProfileTabToCurrentPhase() {
        if (!this._profileControls)
            return;
        let now = new Date();
        let cfg = this._buildConfig();
        if (this._isCustomCurveMode()) {
            this._selectedKeyframeIdx = -1;
            let pts = this._ensureValidSelectedKeyframe(now, cfg);
            this._profileControls.setCurveMode(this.curveMode, pts, this._selectedKeyframeIdx);
            if (this._chart)
                this._chart.setSelectedKeyframe(this._selectedKeyframeIdx);
            return;
        }
        let state = SolarEngine.evaluateCycleAtHour(this._currentFractionalHour(now), cfg, now);
        let tab = (this._specialMode === 'force-night' || state.phase === 'night' || state.phase === 'transition-sunset')
            ? 'night'
            : 'day';
        this._profileControls.selectProfile(tab);
        this._profileControls.setProfiles(
            this.dayTemperature,
            this.dayBrightness,
            this.nightTemperature,
            this.nightBrightness
        );
        this._profileControls.setCurveMode(this.curveMode || 'trapezoid', [], -1);
        if (this._chart)
            this._chart.setSelectedKeyframe(-1);
    }

    _onSliderProfileChanged(profile, temp, bright) {
        if (this._destroyed)
            return;
        if (profile === 'day') {
            this.dayTemperature = temp;
            this.dayBrightness = bright;
        } else {
            this.nightTemperature = temp;
            this.nightBrightness = bright;
        }

        if (!this._lastAppliedEnabled || this._pausedBySystemNightLight ||
            this._preview24hId !== 0 || this._scrubHour !== null || this._returnHour !== null)
            return;

        let now = new Date();
        let cfg = this._buildConfig();
        let state = SolarEngine.evaluateCycleAtHour(this._currentFractionalHour(now), cfg, now);
        let isActiveProfile =
            (profile === 'day' && state.phase === 'day' && this._specialMode === 'none') ||
            (profile === 'night' && (state.phase === 'night' || this._specialMode === 'force-night'));

        if (!isActiveProfile && !this._isManuallyPaused() && !this._isFullscreenPaused &&
            !this._excludedAppName && this._specialMode === 'none') {
            this._cancelSliderRevert();
            this._sliderPreviewProfile = profile;
            this._sliderPreviewTemp = temp;
            this._sliderPreviewBright = bright;
            this._gamma.applyImmediate(temp, bright, false, 0.0);
            this._refreshUI();
        } else {
            this._evaluateAndApply(true);
        }
    }

    _onSliderProfileCommit(profile, temp, bright) {
        if (profile === 'day') {
            this.dayTemperature = temp;
            this.dayBrightness = bright;
        } else {
            this.nightTemperature = temp;
            this.nightBrightness = bright;
        }
    }

    _scheduleSliderRevert() {
        this._cancelSliderRevert();
        if (this._sliderPreviewProfile === null)
            return;
        this._sliderRevertId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 2000, () => {
            this._sliderRevertId = 0;
            this._stopSliderPreview(true);
            return GLib.SOURCE_REMOVE;
        });
    }

    _cancelSliderRevert() {
        if (this._sliderRevertId !== 0) {
            GLib.source_remove(this._sliderRevertId);
            this._sliderRevertId = 0;
        }
    }

    _stopSliderPreview(reapply) {
        this._cancelSliderRevert();
        this._draftKeyframes = null;
        if (this._sliderPreviewProfile === null)
            return;
        this._sliderPreviewProfile = null;
        this._sliderPreviewTemp = null;
        this._sliderPreviewBright = null;
        if (reapply && !this._destroyed)
            this._evaluateAndApply(false);
    }

    // Interactive chart scrubbing
    _onScrubStart(hour) {
        if (this._destroyed)
            return;
        this._stopPreview24h(false);
        this._stopReturnGlide(false);
        this._stopSliderPreview(false);
        this._cancelScrubRevert();
        this._scrubHour = SolarEngine.wrap24(hour);
        this._applyScrubPreview();
    }

    _onScrubMove(hour) {
        if (this._destroyed || this._scrubHour === null)
            return;
        this._scrubHour = SolarEngine.wrap24(hour);
        this._applyScrubPreview();
    }

    _onScrubEnd() {
        if (this._destroyed || this._scrubHour === null)
            return;
        this._cancelScrubRevert();
        this._scrubRevertId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 1200, () => {
            this._scrubRevertId = 0;
            if (this._scrubHour === null || this._destroyed)
                return GLib.SOURCE_REMOVE;
            let fromHour = this._scrubHour;
            this._scrubHour = null;
            this._startReturnGlide(fromHour);
            return GLib.SOURCE_REMOVE;
        });
    }

    _applyScrubPreview() {
        let now = new Date();
        let cfg = this._buildConfig();
        let state = SolarEngine.evaluateCycleAtHour(this._scrubHour, cfg, now);
        if (this._lastAppliedEnabled && !this._pausedBySystemNightLight)
            this._gamma.applyImmediate(state.temperature, state.brightness, false, 0.0);
        this._refreshUI(state, cfg, now);
    }

    _cancelScrubRevert() {
        if (this._scrubRevertId !== 0) {
            GLib.source_remove(this._scrubRevertId);
            this._scrubRevertId = 0;
        }
    }

    _stopScrub(reapply) {
        this._cancelScrubRevert();
        if (this._chart && typeof this._chart.cancelScrub === 'function')
            this._chart.cancelScrub();
        if (this._scrubHour === null)
            return;
        this._scrubHour = null;
        if (reapply && !this._destroyed)
            this._evaluateAndApply(false);
    }

    // Animated glide-back along the 24h curve to real current time
    _startReturnGlide(fromHour) {
        this._stopReturnGlide(false);
        if (this._destroyed)
            return;
        let now = new Date();
        let targetHour = this._currentFractionalHour(now);
        let dist = Math.abs(targetHour - fromHour);
        if (dist < 0.08 || !this.menu || !this.menu.isOpen) {
            this._returnHour = null;
            this._evaluateAndApply(false);
            return;
        }

        this._returnFromHour = fromHour;
        this._returnTargetHour = targetHour;
        this._returnHour = fromHour;
        this._returnStartMs = GLib.get_monotonic_time() / 1000.0;
        this._returnDurationMs = SolarEngine.clamp(dist * 45, 350, 950);

        let cfg = this._buildConfig();
        this._returnAnimId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 33, () => {
            if (this._destroyed) {
                this._returnAnimId = 0;
                this._returnHour = null;
                return GLib.SOURCE_REMOVE;
            }
            let elapsed = (GLib.get_monotonic_time() / 1000.0) - this._returnStartMs;
            let raw = SolarEngine.clamp(elapsed / this._returnDurationMs, 0.0, 1.0);
            let k = SolarEngine.smoothstep(raw);

            this._returnHour = this._returnFromHour + (this._returnTargetHour - this._returnFromHour) * k;
            let curNow = new Date();
            let state = SolarEngine.evaluateCycleAtHour(this._returnHour, cfg, curNow);
            if (this._lastAppliedEnabled && !this._pausedBySystemNightLight &&
                !this._isManuallyPaused() && !this._isFullscreenPaused &&
                !this._excludedAppName && this._specialMode === 'none') {
                this._gamma.applyImmediate(state.temperature, state.brightness, false, 0.0);
            }
            this._refreshUI(state, cfg, curNow);

            if (raw >= 1.0) {
                this._returnAnimId = 0;
                this._returnHour = null;
                this._evaluateAndApply(false);
                return GLib.SOURCE_REMOVE;
            }
            return GLib.SOURCE_CONTINUE;
        });
    }

    _stopReturnGlide(reapply) {
        if (this._returnAnimId !== 0) {
            GLib.source_remove(this._returnAnimId);
            this._returnAnimId = 0;
        }
        if (this._returnHour === null)
            return;
        this._returnHour = null;
        if (reapply && !this._destroyed)
            this._evaluateAndApply(false);
    }

    // Variable-speed 24h cycle preview (0.5x = 12s, 1x = 6s, 2x = 3s)
    _cyclePreviewSpeed() {
        this._previewSpeedIndex = (this._previewSpeedIndex + 1) % PREVIEW_SPEEDS.length;
        this._refreshUI();
    }

    _togglePreview24h() {
        if (this._preview24hId !== 0) {
            let fromHour = this._preview24hHour !== null ? this._preview24hHour : 0.0;
            this._stopPreview24h(false);
            this._startReturnGlide(fromHour);
            return;
        }
        if (!this._lastAppliedEnabled || this._pausedBySystemNightLight)
            return;

        this._stopSliderPreview(false);
        this._stopScrub(false);
        this._stopReturnGlide(false);
        this._preview24hHour = 0.0;
        let cfg = this._buildConfig();
        let now = new Date();

        this._preview24hId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 50, () => {
            if (this._destroyed) {
                this._preview24hId = 0;
                return GLib.SOURCE_REMOVE;
            }
            let state = SolarEngine.evaluateCycleAtHour(this._preview24hHour, cfg, now);
            this._gamma.applyImmediate(state.temperature, state.brightness, false, 0.0);
            this._refreshUI();

            let speed = PREVIEW_SPEEDS[this._previewSpeedIndex] || 1;
            this._preview24hHour += 0.20 * speed;
            if (this._preview24hHour > 24.0) {
                this._preview24hId = 0;
                this._preview24hHour = null;
                this._startReturnGlide(24.0);
                return GLib.SOURCE_REMOVE;
            }
            return GLib.SOURCE_CONTINUE;
        });
        this._refreshUI();
    }

    _stopPreview24h(reapply) {
        if (this._preview24hId !== 0) {
            GLib.source_remove(this._preview24hId);
            this._preview24hId = 0;
        }
        this._preview24hHour = null;
        if (reapply && !this._destroyed)
            this._evaluateAndApply(false);
    }

    // Pause & Specialty Modes
    _pauseForMinutes(mins) {
        this._stopPreview24h(false);
        this._stopScrub(false);
        this._stopReturnGlide(false);
        this._stopSliderPreview(false);
        this._specialMode = 'none';
        this._specialModeUntilMs = 0;
        let ms = Math.max(1, Number(mins) || 30) * 60000;
        this._pauseUntilMs = Date.now() + ms;
        let until = new Date(this._pauseUntilMs);
        this._pauseReason = _('Paused until %s').format(SolarEngine.formatHour(this._currentFractionalHour(until)));
        this._evaluateAndApply(false);
    }

    _pauseUntilNextTransition() {
        if (this._isManuallyPaused()) {
            this._resume();
            return;
        }
        this._stopPreview24h(false);
        this._stopScrub(false);
        this._stopReturnGlide(false);
        this._stopSliderPreview(false);
        this._specialMode = 'none';
        this._specialModeUntilMs = 0;
        let now = new Date();
        let cfg = this._buildConfig();
        let next = SolarEngine.computeNextTransitionDate(now, cfg);
        this._pauseUntilMs = next.getTime();
        this._pauseReason = _('Paused until %s').format(SolarEngine.formatHour(this._currentFractionalHour(next)));
        this._evaluateAndApply(false);
    }

    _toggleSpecialMode(mode) {
        if (!this._lastAppliedEnabled || this._pausedBySystemNightLight)
            return;
        if (this._specialMode === mode) {
            this._resume();
            return;
        }
        this._stopPreview24h(false);
        this._stopScrub(false);
        this._stopReturnGlide(false);
        this._stopSliderPreview(false);
        this._pauseUntilMs = 0;
        this._pauseReason = '';
        this._specialMode = mode;
        if (this.specialModeDuration === 'until-next') {
            let next = SolarEngine.computeNextTransitionDate(new Date(), this._buildConfig());
            this._specialModeUntilMs = next.getTime();
        } else {
            this._specialModeUntilMs = 0;
        }
        this._evaluateAndApply(false);
    }

    _forceNightUntilSunrise() {
        this._stopPreview24h(false);
        this._stopScrub(false);
        this._stopReturnGlide(false);
        this._stopSliderPreview(false);
        this._pauseUntilMs = 0;
        this._pauseReason = '';

        let now = new Date();
        let cfg = this._buildConfig();
        let target = new Date(now.getTime() + 12 * 3600000);
        for (let dayOffset = 0; dayOffset <= 2; dayOffset++) {
            let dayDate = new Date(now.getFullYear(), now.getMonth(), now.getDate() + dayOffset, 0, 0, 0, 0);
            let solar = SolarEngine.resolveScheduleTimes(cfg, dayDate);
            if (solar.polarDay || solar.polarNight)
                continue;
            let w = SolarEngine.computeTransitionWindows(
                solar.sunriseHour,
                solar.sunsetHour,
                cfg.transitionDuration,
                cfg.transitionOffset
            );
            let candidate = SolarEngine.localDateAtHour(now, dayOffset, w.sunriseStart);
            if (candidate.getTime() > now.getTime() + 60000) {
                target = candidate;
                break;
            }
        }
        this._specialMode = 'force-night';
        this._specialModeUntilMs = target.getTime();
        this._evaluateAndApply(false);
    }

    _resume() {
        this._pauseUntilMs = 0;
        this._pauseReason = '';
        this._specialMode = 'none';
        this._specialModeUntilMs = 0;
        this._evaluateAndApply(false);
    }

    // Opt-in panel scroll wheel handler
    _onPanelScroll(event) {
        if (this._destroyed || this.scrollAction === 'none')
            return Clutter.EVENT_PROPAGATE;
        if (!this._lastAppliedEnabled || this._pausedBySystemNightLight)
            return Clutter.EVENT_PROPAGATE;

        let dir = event.get_scroll_direction();
        if (dir === Clutter.ScrollDirection.SMOOTH)
            return Clutter.EVENT_PROPAGATE;

        let delta = 0;
        if (dir === Clutter.ScrollDirection.UP)
            delta = 1;
        else if (dir === Clutter.ScrollDirection.DOWN)
            delta = -1;
        else
            return Clutter.EVENT_PROPAGATE;

        let shift = Boolean(event.get_state() & Clutter.ModifierType.SHIFT_MASK);
        let adjustTemp = (this.scrollAction === 'temp') ? !shift : shift;

        if (adjustTemp)
            this._pendingScrollTemp += delta * 100;
        else
            this._pendingScrollBright += delta * 5;

        if (this._scrollDebounceId !== 0)
            GLib.source_remove(this._scrollDebounceId);
        this._scrollDebounceId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, SCROLL_DEBOUNCE_MS, () => {
            this._scrollDebounceId = 0;
            let dt = this._pendingScrollTemp;
            let db = this._pendingScrollBright;
            this._pendingScrollTemp = 0;
            this._pendingScrollBright = 0;
            if (this._destroyed)
                return GLib.SOURCE_REMOVE;

            let now = new Date();
            let cfg = this._buildConfig();
            if (this._isCustomCurveMode() && this._specialMode === 'none') {
                let list = SolarEngine.cloneKeyframes(this.curveKeyframes);
                for (let i = 0; i < list.length; i++) {
                    list[i].temp = Math.round(SolarEngine.clamp(list[i].temp + dt, SolarEngine.MIN_TEMP, SolarEngine.MAX_TEMP));
                    list[i].bright = Math.round(SolarEngine.clamp(list[i].bright + db, SolarEngine.MIN_BRIGHTNESS, SolarEngine.MAX_BRIGHTNESS));
                }
                this.curveKeyframes = list;
                this._onCurveSettingChanged();
                return GLib.SOURCE_REMOVE;
            }
            let state = SolarEngine.evaluateCycleAtHour(this._currentFractionalHour(now), cfg, now);
            let isDay = (state.phase === 'day' && this._specialMode === 'none');
            if (isDay) {
                this.dayTemperature = SolarEngine.clamp(this.dayTemperature + dt, SolarEngine.MIN_TEMP, SolarEngine.MAX_TEMP);
                this.dayBrightness = SolarEngine.clamp(this.dayBrightness + db, SolarEngine.MIN_BRIGHTNESS, SolarEngine.MAX_BRIGHTNESS);
            } else if (this._specialMode === 'movie') {
                this.movieTemperature = SolarEngine.clamp(this.movieTemperature + dt, SolarEngine.MIN_TEMP, SolarEngine.MAX_TEMP);
                this.movieBrightness = SolarEngine.clamp(this.movieBrightness + db, SolarEngine.MIN_BRIGHTNESS, SolarEngine.MAX_BRIGHTNESS);
            } else if (this._specialMode === 'darkroom') {
                this.darkroomBrightness = SolarEngine.clamp(this.darkroomBrightness + db, SolarEngine.MIN_BRIGHTNESS, SolarEngine.MAX_BRIGHTNESS);
            } else {
                this.nightTemperature = SolarEngine.clamp(this.nightTemperature + dt, SolarEngine.MIN_TEMP, SolarEngine.MAX_TEMP);
                this.nightBrightness = SolarEngine.clamp(this.nightBrightness + db, SolarEngine.MIN_BRIGHTNESS, SolarEngine.MAX_BRIGHTNESS);
            }
            this._onProfileSettingChanged();
            return GLib.SOURCE_REMOVE;
        });

        return Clutter.EVENT_STOP;
    }

    // Settings-schema reset callbacks
    onResetProfiles() {
        this.dayTemperature = SolarEngine.DEFAULTS.dayTemperature;
        this.dayBrightness = SolarEngine.DEFAULTS.dayBrightness;
        this.nightTemperature = SolarEngine.DEFAULTS.nightTemperature;
        this.nightBrightness = SolarEngine.DEFAULTS.nightBrightness;
        this.movieTemperature = SolarEngine.DEFAULTS.movieTemperature;
        this.movieBrightness = SolarEngine.DEFAULTS.movieBrightness;
        this.darkroomBrightness = SolarEngine.DEFAULTS.darkroomBrightness;
        this.specialModeDuration = SolarEngine.DEFAULTS.specialModeDuration;
        this._onProfileSettingChanged();
    }

    onResetSchedule() {
        this.scheduleMode = SolarEngine.DEFAULTS.scheduleMode;
        this.locationMode = SolarEngine.DEFAULTS.locationMode;
        this.latitude = SolarEngine.DEFAULTS.latitude;
        this.longitude = SolarEngine.DEFAULTS.longitude;
        this.manualSunrise = SolarEngine.DEFAULTS.manualSunrise;
        this.manualSunset = SolarEngine.DEFAULTS.manualSunset;
        this.transitionDuration = SolarEngine.DEFAULTS.transitionDuration;
        this.transitionOffset = SolarEngine.DEFAULTS.transitionOffset;
        this._evaluateAndApply(false);
    }

    onResetAutomation() {
        this.pauseOnFullscreen = SolarEngine.DEFAULTS.pauseOnFullscreen;
        this.excludedApps = SolarEngine.DEFAULTS.excludedApps;
        this.smoothTransitionMs = SolarEngine.DEFAULTS.smoothTransitionMs;
        this.disableSystemNightLight = SolarEngine.DEFAULTS.disableSystemNightLight;
        this.batteryDimEnabled = SolarEngine.DEFAULTS.batteryDimEnabled;
        this.batteryBrightOffset = SolarEngine.DEFAULTS.batteryBrightOffset;
        this.idleDimEnabled = SolarEngine.DEFAULTS.idleDimEnabled;
        this.idleDimMinutes = SolarEngine.DEFAULTS.idleDimMinutes;
        this.idleDimAmount = SolarEngine.DEFAULTS.idleDimAmount;
        this.eyeBreakEnabled = SolarEngine.DEFAULTS.eyeBreakEnabled;
        this.eyeBreakIntervalMin = SolarEngine.DEFAULTS.eyeBreakIntervalMin;
        this.eyeBreakDurationSec = SolarEngine.DEFAULTS.eyeBreakDurationSec;
        this.eyeBreakSoftDim = SolarEngine.DEFAULTS.eyeBreakSoftDim;
        this.eyeBreakDimAmount = SolarEngine.DEFAULTS.eyeBreakDimAmount;
        this._onIdleSettingChanged();
        this._onEyeBreakSettingChanged();
        this._onCoexistenceSettingChanged();
        this._scheduleWindowCheck();
    }

    onResetAll() {
        this.onResetProfiles();
        this.onResetSchedule();
        this.onResetCurve();
        this.onResetAutomation();
        this.monitorOverrides = [];
        this.hardwareBacklightSync = SolarEngine.DEFAULTS.hardwareBacklightSync;
        this.subZeroThreshold = SolarEngine.DEFAULTS.subZeroThreshold;
        this.enableDdcutil = SolarEngine.DEFAULTS.enableDdcutil;
        this.showTempLabel = SolarEngine.DEFAULTS.showTempLabel;
        this.scrollAction = SolarEngine.DEFAULTS.scrollAction;
        this.popupWidth = SolarEngine.DEFAULTS.popupWidth;
        this.hookScriptPath = SolarEngine.DEFAULTS.hookScriptPath;
        this.keyOpen = '';
        this.keyToggle = '';
        this.keyPauseUntilNext = '';
        this.keyMovieMode = '';
        this.keyDarkroomMode = '';
        this._onMonitorOverridesChanged();
        this._setKeybindings();
        this._applyPopupWidth();
        this._setEnabledImmediate(true);
    }

    // Window monitoring & one-click app exclusion
    _connectWindowMonitoring() {
        try {
            if (global.display) {
                this._signals.connect(global.display, 'notify::focus-window', () => {
                    this._scheduleWindowCheck();
                });
            }
        } catch (e) {
            global.logError(`[night-light-plus] Window monitor error: ${e.message || e}`);
        }
    }

    _scheduleWindowCheck() {
        if (this._destroyed)
            return;
        if (this._windowDebounceId !== 0)
            GLib.source_remove(this._windowDebounceId);
        this._windowDebounceId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 150, () => {
            this._windowDebounceId = 0;
            if (!this._destroyed) {
                this._checkFocusedWindow();
                this._evaluateAndApply(false);
            }
            return GLib.SOURCE_REMOVE;
        });
    }

    _disconnectFocusedWindow() {
        if (this._focusedWindow && this._focusedWindowSignalId) {
            try { this._focusedWindow.disconnect(this._focusedWindowSignalId); } catch (e) { /* ignore */ }
        }
        this._focusedWindow = null;
        this._focusedWindowSignalId = 0;
    }

    _parseExcludedList() {
        return (this.excludedApps || '').split(',').map(s => s.trim()).filter(Boolean);
    }

    _isAppTokenExcluded(token) {
        if (!token)
            return false;
        let t = token.toLowerCase();
        return this._parseExcludedList().some(p => {
            let lp = p.toLowerCase();
            return t === lp || t.indexOf(lp) !== -1;
        });
    }

    _toggleExcludeLastApp() {
        if (!this._lastTrackableApp || !this._lastTrackableApp.wmClass)
            return;
        let token = this._lastTrackableApp.wmClass.toLowerCase();
        let list = this._parseExcludedList();
        let exists = list.some(p => {
            let lp = p.toLowerCase();
            return token === lp || token.indexOf(lp) !== -1;
        });

        if (exists) {
            list = list.filter(item => {
                let lp = item.toLowerCase();
                return !(token === lp || token.indexOf(lp) !== -1);
            });
        } else {
            list.push(this._lastTrackableApp.wmClass);
        }
        this.excludedApps = list.join(', ');
        this._checkFocusedWindow();
        this._evaluateAndApply(false);
    }

    _checkFocusedWindow() {
        this._isFullscreenPaused = false;
        this._excludedAppName = '';

        let win = null;
        try { win = global.display ? global.display.focus_window : null; } catch (e) { win = null; }

        if (win !== this._focusedWindow) {
            this._disconnectFocusedWindow();
            this._focusedWindow = win;
            if (win) {
                try {
                    this._focusedWindowSignalId = win.connect('notify::fullscreen', () => {
                        this._scheduleWindowCheck();
                    });
                } catch (e) {
                    this._focusedWindowSignalId = 0;
                }
            }
        }

        if (win) {
            try {
                let wtype = (typeof win.get_window_type === 'function') ? win.get_window_type() : Meta.WindowType.NORMAL;
                let rawClass = (win.get_wm_class() || '').trim();
                let lowerClass = rawClass.toLowerCase();
                if (wtype === Meta.WindowType.NORMAL &&
                    rawClass.length > 0 &&
                    lowerClass !== 'cinnamon' &&
                    lowerClass !== 'cinnamon-settings.py' &&
                    lowerClass !== 'xlet-settings.py') {
                    this._lastTrackableApp = { wmClass: rawClass, displayName: rawClass };
                }
            } catch (e) { /* ignore */ }
        }

        if (this.pauseOnFullscreen) {
            let fs = false;
            try {
                if (win && typeof win.is_fullscreen === 'function' && win.is_fullscreen())
                    fs = true;
                else if (Main.layoutManager && Main.layoutManager.monitors)
                    fs = Main.layoutManager.monitors.some(m => m && m.inFullscreen);
            } catch (e) {
                fs = false;
            }
            this._isFullscreenPaused = fs;
        }

        let patterns = this._parseExcludedList().map(s => s.toLowerCase());
        if (patterns.length > 0 && win) {
            let wmClass = '', wmInstance = '', title = '';
            try {
                wmClass = (win.get_wm_class() || '').toLowerCase();
                wmInstance = (win.get_wm_class_instance() || '').toLowerCase();
                title = (win.get_title() || '').toLowerCase();
            } catch (e) { /* ignore */ }
            for (let i = 0; i < patterns.length; i++) {
                let p = patterns[i];
                if ((wmClass && wmClass.indexOf(p) !== -1) ||
                    (wmInstance && wmInstance.indexOf(p) !== -1) ||
                    (title && title.indexOf(p) !== -1)) {
                    this._excludedAppName = win.get_wm_class() || patterns[i];
                    break;
                }
            }
        }
    }

    _resolveEffectiveTarget(state, cfg) {
        let isNeutral = !this._lastAppliedEnabled || this._isManuallyPaused() ||
                        this._isFullscreenPaused || Boolean(this._excludedAppName);

        let temp = state.temperature;
        let bright = state.brightness;
        let darkroomMix = 0.0;
        let phaseKey = state.phase;

        if (!this._lastAppliedEnabled) {
            temp = SolarEngine.NEUTRAL_TEMP;
            bright = SolarEngine.NEUTRAL_BRIGHTNESS;
            phaseKey = 'disabled';
        } else if (this._isManuallyPaused() || this._isFullscreenPaused || this._excludedAppName) {
            temp = SolarEngine.NEUTRAL_TEMP;
            bright = SolarEngine.NEUTRAL_BRIGHTNESS;
            phaseKey = 'paused';
        } else if (this._specialMode === 'darkroom') {
            temp = SolarEngine.MIN_TEMP;
            bright = SolarEngine.clamp(Number(this.darkroomBrightness) || 65, SolarEngine.MIN_BRIGHTNESS, SolarEngine.MAX_BRIGHTNESS);
            darkroomMix = 1.0;
            phaseKey = 'darkroom';
        } else if (this._specialMode === 'movie') {
            temp = SolarEngine.clamp(Number(this.movieTemperature) || 4500, SolarEngine.MIN_TEMP, SolarEngine.MAX_TEMP);
            bright = SolarEngine.clamp(Number(this.movieBrightness) || 95, SolarEngine.MIN_BRIGHTNESS, SolarEngine.MAX_BRIGHTNESS);
            phaseKey = 'movie';
        } else if (this._specialMode === 'force-night') {
            temp = cfg.nightTemperature;
            bright = cfg.nightBrightness;
            phaseKey = 'night';
        }

        // Apply opt-in modifiers when active (not neutral/disabled)
        if (!isNeutral) {
            if (this.batteryDimEnabled && this._sysMonitor && this._sysMonitor.isOnBattery())
                bright += Number(this.batteryBrightOffset) || 0;
            if (this.idleDimEnabled && this._sysMonitor && this._sysMonitor.isIdle())
                bright -= Number(this.idleDimAmount) || 0;
            if (this.eyeBreakSoftDim && this._eyeBreak && this._eyeBreak.getState().inBreak)
                bright -= Number(this.eyeBreakDimAmount) || 0;
            bright = SolarEngine.clamp(bright, 10, SolarEngine.MAX_BRIGHTNESS);
        }

        return { temp, bright, darkroomMix, phaseKey, isNeutral };
    }

    _evaluateAndApply(immediate) {
        if (this._destroyed)
            return;

        if (this._pauseUntilMs > 0 && Date.now() >= this._pauseUntilMs) {
            this._pauseUntilMs = 0;
            this._pauseReason = '';
        }
        if (this._specialModeUntilMs > 0 && Date.now() >= this._specialModeUntilMs) {
            this._specialMode = 'none';
            this._specialModeUntilMs = 0;
        }

        if (this._preview24hId !== 0 || this._scrubHour !== null ||
            this._returnHour !== null || this._sliderPreviewProfile !== null) {
            this._refreshUI();
            return;
        }

        let now = new Date();
        let cfg = this._buildConfig();
        let state = SolarEngine.evaluateCycleAtHour(this._currentFractionalHour(now), cfg, now);
        let target = this._resolveEffectiveTarget(state, cfg);
        let fadeMs = immediate ? 0 : Math.max(0, Number(this.smoothTransitionMs) || 0);

        // Clear Fn-key backlight yield when a real scheduled phase boundary passes
        if (this._lastScheduledPhase !== null && this._lastScheduledPhase !== state.phase) {
            if (this._backlight)
                this._backlight.clearYield();
        }
        this._lastScheduledPhase = state.phase;

        if (!this._pausedBySystemNightLight) {
            let gammaBright = target.bright;
            let hwActive = this.hardwareBacklightSync && this._backlight && !this._backlight.isYielded() && !target.isNeutral;
            if (hwActive) {
                let split = SolarEngine.computeSubZeroSplit(target.bright, this.subZeroThreshold);
                gammaBright = split.gammaPercent;
                let hasExt = this._gamma.getConnectedMonitors().some(m => !m.isInternal);
                this._backlight.setHardwareBrightness(split.hwPercent, hasExt, this.enableDdcutil, this._getOverridesMap());
            } else if (this._backlight && !this._backlight.isYielded()) {
                this._backlight.restoreBaseline(false);
            }
            this._gamma.transitionTo(target.temp, gammaBright, fadeMs, target.darkroomMix);
        } else if (this._backlight && !this._backlight.isYielded()) {
            this._backlight.restoreBaseline(false);
        }

        // Fire async phase-change hook strictly on real effective phase transitions
        if (this._lastRealPhase !== null && this._lastRealPhase !== target.phaseKey) {
            if (this._hooks) {
                this._hooks.notifyPhaseChange(
                    this.hookScriptPath,
                    this._lastRealPhase,
                    target.phaseKey,
                    target.temp,
                    target.bright
                );
            }
        }
        this._lastRealPhase = target.phaseKey;

        this._refreshUI(state, cfg, now, target);
    }

    _formatCountdownSuffix(now, cfg) {
        let cd = SolarEngine.computePhaseCountdown(now, cfg);
        if (!cd || cd.minutesLeft <= 0)
            return '';
        let span = SolarEngine.formatCountdown(cd.minutesLeft);
        if (cd.targetPhase === 'keyframe')
            return _('Next (%s) in %s').format(SolarEngine.formatHour(cd.boundaryHour), span);
        if (cd.targetPhase === 'sunset')
            return _('Sunset in %s').format(span);
        if (cd.targetPhase === 'sunrise')
            return _('Sunrise in %s').format(span);
        return _('%s left').format(span);
    }

    _getStatusInfo(state, now, cfg) {
        if (!this._gamma.isAvailable())
            return { text: _('Display unavailable'), icon: 'xsi-night-light-disabled-symbolic' };
        if (this._preview24hId !== 0)
            return { text: _('Preview %s').format(SolarEngine.formatHour(this._preview24hHour || 0)), icon: 'xsi-night-light-symbolic' };
        if (this._scrubHour !== null)
            return { text: _('Preview %s').format(SolarEngine.formatHour(this._scrubHour)), icon: 'xsi-night-light-symbolic' };
        if (this._returnHour !== null)
            return { text: _('Returning…'), icon: 'xsi-night-light-symbolic' };
        if (this._sliderPreviewProfile !== null) {
            let label = (this._sliderPreviewProfile === 'keyframe')
                ? _('Keyframe')
                : (this._sliderPreviewProfile === 'day' ? _('Day') : _('Night'));
            return { text: _('Preview (%s)').format(label), icon: 'xsi-night-light-symbolic' };
        }
        if (!this._lastAppliedEnabled)
            return { text: _('Disabled'), icon: 'xsi-night-light-disabled-symbolic' };
        if (this._pausedBySystemNightLight)
            return { text: _('System Night Light active'), icon: 'xsi-night-light-disabled-symbolic' };
        if (this._isManuallyPaused())
            return { text: _('Paused'), icon: 'xsi-night-light-disabled-symbolic' };
        if (this._isFullscreenPaused)
            return { text: _('Paused (fullscreen)'), icon: 'xsi-night-light-disabled-symbolic' };
        if (this._excludedAppName)
            return { text: _('Paused (%s)').format(this._excludedAppName), icon: 'xsi-night-light-disabled-symbolic' };
        if (this._specialMode === 'darkroom')
            return { text: _('Darkroom Mode'), icon: 'xsi-eye-symbolic' };
        if (this._specialMode === 'movie')
            return { text: _('Movie Mode'), icon: 'xsi-video-display-symbolic' };
        if (this._specialMode === 'force-night')
            return { text: _('Forced Night'), icon: 'xsi-weather-clear-night-symbolic' };

        let cdText = this._formatCountdownSuffix(now, cfg);
        let baseText = _('Night');
        let icon = 'xsi-weather-clear-night-symbolic';
        if (state.phase === 'transition-sunset') {
            baseText = _('Sunset transition');
            icon = 'xsi-daytime-sunset-symbolic';
        } else if (state.phase === 'transition-sunrise') {
            baseText = _('Sunrise transition');
            icon = 'xsi-daytime-sunrise-symbolic';
        } else if (state.phase === 'day') {
            baseText = _('Day');
            icon = 'xsi-weather-clear-symbolic';
        }
        return { text: cdText ? `${baseText} · ${cdText}` : baseText, icon: icon };
    }

    _refreshUI(existingState, existingCfg, existingNow, existingTarget) {
        if (this._destroyed)
            return;

        let now = existingNow || new Date();
        let cfg = existingCfg || this._buildConfig();
        let displayHour = this._currentFractionalHour(now);
        if (this._scrubHour !== null)
            displayHour = this._scrubHour;
        else if (this._returnHour !== null)
            displayHour = this._returnHour;
        else if (this._preview24hId !== 0 && this._preview24hHour !== null)
            displayHour = this._preview24hHour;

        let state = existingState || SolarEngine.evaluateCycleAtHour(displayHour, cfg, now);
        let target = existingTarget || this._resolveEffectiveTarget(state, cfg);
        let status = this._getStatusInfo(state, now, cfg);

        let shownTemp = Math.round(target.temp);
        let shownBright = Math.round(target.bright);
        if (this._sliderPreviewProfile !== null) {
            shownTemp = Math.round(this._sliderPreviewTemp);
            shownBright = Math.round(this._sliderPreviewBright);
        } else if (this._scrubHour !== null || this._returnHour !== null || this._preview24hId !== 0) {
            shownTemp = state.temperature;
            shownBright = state.brightness;
        } else if (this._pausedBySystemNightLight) {
            shownTemp = SolarEngine.NEUTRAL_TEMP;
            shownBright = SolarEngine.NEUTRAL_BRIGHTNESS;
        }

        let isDarkroomActive = !this._pausedBySystemNightLight &&
            this._preview24hId === 0 &&
            this._scrubHour === null &&
            this._returnHour === null &&
            this._sliderPreviewProfile === null &&
            target.darkroomMix > 0.5 &&
            !target.isNeutral;

        let valueSummary = isDarkroomActive
            ? `${_('Red')} · ${shownBright}%`
            : `${shownTemp}K · ${shownBright}%`;

        this.set_applet_icon_symbolic_name(status.icon);
        this.set_applet_label(this.showTempLabel ? (isDarkroomActive ? _('RED') : `${shownTemp}K`) : '');
        this.set_applet_tooltip(`${_('Night Light Plus')} — ${status.text} (${valueSummary})`);

        if (this._subtitleLabel)
            this._subtitleLabel.set_text(`${status.text}  ·  ${valueSummary}`);
        if (this._enableSwitch)
            this._enableSwitch.setToggleState(this._lastAppliedEnabled);

        if (this.menu && this.menu.isOpen) {
            let isCustom = this._isCustomCurveMode();
            let normKfs = isCustom ? this._ensureValidSelectedKeyframe(now, cfg) : [];
            if (this._monitorBar)
                this._monitorBar.update(this._gamma.getConnectedMonitors(), this._getOverridesMap());
            if (this._chart) {
                this._chart.setSelectedKeyframe(isCustom ? this._selectedKeyframeIdx : -1);
                this._chart.update(
                    cfg,
                    displayHour,
                    state.sunriseHour,
                    state.sunsetHour,
                    this._preview24hId !== 0 || this._scrubHour !== null || this._returnHour !== null
                );
                this._chart.setPreviewState({
                    isPreviewing: this._preview24hId !== 0,
                    speed: PREVIEW_SPEEDS[this._previewSpeedIndex] || 1,
                    enabled: this._lastAppliedEnabled && !this._pausedBySystemNightLight
                });
            }
            if (this._profileControls && this._sliderPreviewProfile !== 'keyframe') {
                this._profileControls.setCurveMode(
                    cfg.curveMode || 'trapezoid',
                    normKfs,
                    isCustom ? this._selectedKeyframeIdx : -1
                );
            }
            if (this._eyeBreakBar && this._eyeBreak)
                this._eyeBreakBar.update(this._eyeBreak.getState());
            if (this._actionBar) {
                let cdNext = SolarEngine.computePhaseCountdown(now, cfg);
                let nextLabel = (cdNext && cdNext.targetPhase === 'keyframe')
                    ? _('Until %s').format(SolarEngine.formatHour(cdNext.boundaryHour))
                    : ((state.phase === 'night' || state.phase === 'transition-sunset')
                        ? _('Until sunrise')
                        : _('Until sunset'));
                let banner = this._pauseReason || _('Paused');
                if (this._specialMode === 'force-night') {
                    let until = new Date(this._specialModeUntilMs);
                    banner = _('Forced Night until %s').format(SolarEngine.formatHour(this._currentFractionalHour(until)));
                } else if (this._specialMode === 'movie') {
                    banner = this._specialModeUntilMs > 0
                        ? _('Movie Mode until %s').format(SolarEngine.formatHour(this._currentFractionalHour(new Date(this._specialModeUntilMs))))
                        : _('Movie Mode active');
                } else if (this._specialMode === 'darkroom') {
                    banner = this._specialModeUntilMs > 0
                        ? _('Darkroom Mode until %s').format(SolarEngine.formatHour(this._currentFractionalHour(new Date(this._specialModeUntilMs))))
                        : _('Darkroom Mode active');
                }
                let excludeApp = null;
                if (this._lastTrackableApp && this._lastTrackableApp.wmClass) {
                    excludeApp = {
                        wmClass: this._lastTrackableApp.wmClass,
                        displayName: this._lastTrackableApp.displayName,
                        excluded: this._isAppTokenExcluded(this._lastTrackableApp.wmClass)
                    };
                }
                let showForceNight = (state.phase === 'day' || state.phase === 'transition-sunrise');
                let backlightYielded = Boolean(
                    this.hardwareBacklightSync && this._backlight && this._backlight.isYielded()
                );
                this._actionBar.update({
                    isPaused: isPaused,
                    specialMode: this._specialMode,
                    bannerLabel: banner,
                    nextBoundaryLabel: nextLabel,
                    showForceNight: showForceNight,
                    enabled: this._lastAppliedEnabled && !this._pausedBySystemNightLight,
                    excludeApp: excludeApp,
                    backlightYielded: backlightYielded
                });
            }
        }
    }

    on_applet_clicked(event) {
        if (this.menu)
            this.menu.toggle();
    }

    _removeKeybindings() {
        if (!Main.keybindingManager || typeof Main.keybindingManager.removeXletHotKey !== 'function')
            return;
        for (let i = 0; i < HOTKEY_IDS.length; i++) {
            try { Main.keybindingManager.removeXletHotKey(this, HOTKEY_IDS[i]); } catch (e) { /* ignore */ }
        }
    }

    _setKeybindings() {
        if (this._destroyed || !Main.keybindingManager || typeof Main.keybindingManager.addXletHotKey !== 'function')
            return;

        this._removeKeybindings();

        const register = (name, binding, cb) => {
            if (!binding || typeof binding !== 'string')
                return;
            let parts = binding.split('::').map(p => p.trim()).filter(Boolean);
            if (parts.length === 0)
                return;
            Main.keybindingManager.addXletHotKey(this, name, parts.join('::'), cb);
        };

        register('open-popup', this.keyOpen, () => { if (this.menu) this.menu.toggle(); });
        register('toggle-enabled', this.keyToggle, () => this._setEnabledImmediate(!this._lastAppliedEnabled));
        register('pause-until-next', this.keyPauseUntilNext, () => {
            if (this._lastAppliedEnabled && !this._pausedBySystemNightLight)
                this._pauseUntilNextTransition();
        });
        register('movie-mode', this.keyMovieMode, () => this._toggleSpecialMode('movie'));
        register('darkroom-mode', this.keyDarkroomMode, () => this._toggleSpecialMode('darkroom'));
    }

    on_applet_removed_from_panel() {
        if (this._destroyed)
            return;
        this._destroyed = true;

        this._clearReapplyTimers();
        this._removeKeybindings();
        this._stopPreview24h(false);
        this._stopScrub(false);
        this._stopReturnGlide(false);
        this._stopSliderPreview(false);
        this._disconnectFocusedWindow();

        if (this._scrollDebounceId !== 0) {
            GLib.source_remove(this._scrollDebounceId);
            this._scrollDebounceId = 0;
        }
        if (this._tickId !== 0) {
            GLib.source_remove(this._tickId);
            this._tickId = 0;
        }
        if (this._windowDebounceId !== 0) {
            GLib.source_remove(this._windowDebounceId);
            this._windowDebounceId = 0;
        }

        if (this._signals) {
            this._signals.disconnectAllSignals();
            this._signals = null;
        }

        if (this._settingsTooltip && typeof this._settingsTooltip.destroy === 'function') {
            try { this._settingsTooltip.destroy(); } catch (e) { /* ignore */ }
            this._settingsTooltip = null;
        }

        if (this._eyeBreak) { this._eyeBreak.destroy(); this._eyeBreak = null; }
        if (this._sysMonitor) { this._sysMonitor.destroy(); this._sysMonitor = null; }
        if (this._backlight) { this._backlight.destroy(); this._backlight = null; }
        if (this._hooks) { this._hooks.destroy(); this._hooks = null; }
        if (this._location) { this._location.destroy(); this._location = null; }

        if (this._monitorBar) { this._monitorBar.destroy(); this._monitorBar = null; }
        if (this._eyeBreakBar) { this._eyeBreakBar.destroy(); this._eyeBreakBar = null; }
        if (this._chart) { this._chart.destroy(); this._chart = null; }
        if (this._profileControls) { this._profileControls.destroy(); this._profileControls = null; }
        if (this._actionBar) { this._actionBar.destroy(); this._actionBar = null; }

        if (this._gamma) { this._gamma.destroy(); this._gamma = null; }

        if (this.menu) {
            if (this.menuManager && typeof this.menuManager.removeMenu === 'function')
                this.menuManager.removeMenu(this.menu);
            this.menu.destroy();
            this.menu = null;
        }
        this.menuManager = null;

        if (this.settings) {
            if (typeof this.settings.finalize === 'function')
                this.settings.finalize();
            this.settings = null;
        }
    }
}

function main(metadata, orientation, panel_height, instanceId) {
    return new NightLightPlusApplet(metadata, orientation, panel_height, instanceId);
}
