// -*- mode: js; js-indent-level: 4; indent-tabs-mode: nil -*-
// Compact popup widgets for Night Light Plus.

const Cairo = imports.cairo;
const Clutter = imports.gi.Clutter;
const Gettext = imports.gettext;
const Pango = imports.gi.Pango;
const St = imports.gi.St;
const Extension = imports.ui.extension;
const Slider = imports.ui.slider;
const Tooltips = imports.ui.tooltips;
const SignalManager = imports.misc.signalManager;

const Me = Extension.getCurrentExtension();
const SolarEngine = Me.imports.solarEngine;

const UUID = 'night-light-plus@atomicdonuts';

function _(str) {
    return Gettext.dgettext(UUID, str);
}

function _destroyTooltip(tooltip) {
    if (!tooltip)
        return;
    try {
        if (typeof tooltip.destroy === 'function')
            tooltip.destroy();
    } catch (e) {
        // ignore tooltip destroy errors
    }
}

function _updateTooltip(tooltip, text) {
    if (!tooltip)
        return;
    try {
        if (typeof tooltip.set_text === 'function')
            tooltip.set_text(text);
    } catch (e) {
        // ignore
    }
}

var SolarCurveChart = class SolarCurveChart {
    constructor(callbacks) {
        this._callbacks = callbacks || {};
        this._signals = new SignalManager.SignalManager();
        this._config = null;
        this._currentHour = 12.0;
        this._sunriseHour = 7.0;
        this._sunsetHour = 19.0;
        this._isPreview = false;
        this._isScrubbing = false;
        this._selectedKeyframeIdx = -1;
        this._plottedKeyframes = [];
        this._plotPadL = 8;
        this._plotW = 280;
        this._stageCaptureId = 0;
        this._curveCacheKey = null;
        this._curveCache = null;
        this._destroyed = false;

        this.actor = new St.BoxLayout({
            vertical: true,
            x_expand: true,
            style_class: 'nlp-chart-container'
        });

        this._area = new St.DrawingArea({
            style_class: 'nlp-chart-area',
            x_expand: true,
            reactive: true,
            track_hover: true
        });
        this._areaTooltip = new Tooltips.Tooltip(
            this._area,
            _('Click or drag along the curve to preview any time of day')
        );
        this.actor.add_child(this._area);

        this._signals.connect(this._area, 'repaint', (area) => this._onRepaint(area));
        this._signals.connect(this._area, 'button-press-event', (actor, event) => this._onButtonPress(event));

        // Preview controls row directly below the chart
        this._previewRow = new St.BoxLayout({
            vertical: false,
            x_expand: true,
            style_class: 'nlp-chart-controls'
        });

        this._previewIcon = new St.Icon({
            icon_name: 'xsi-media-playback-start-symbolic',
            icon_type: St.IconType.SYMBOLIC,
            icon_size: 13
        });
        this._previewLabel = new St.Label({
            text: _('Preview 24h'),
            y_align: Clutter.ActorAlign.CENTER
        });
        let previewBox = new St.BoxLayout({
            vertical: false,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
            style: 'spacing: 6px;'
        });
        previewBox.add_child(this._previewIcon);
        previewBox.add_child(this._previewLabel);
        this._previewBtn = new St.Button({
            style_class: 'nlp-action-button nlp-compact-button',
            reactive: true,
            can_focus: true,
            track_hover: true,
            x_expand: true,
            child: previewBox
        });
        this._previewTooltip = new Tooltips.Tooltip(
            this._previewBtn,
            _('Simulate a full 24-hour cycle on screen')
        );
        this._signals.connect(this._previewBtn, 'clicked', () => {
            if (typeof this._callbacks.onTogglePreview === 'function')
                this._callbacks.onTogglePreview();
        });

        this._speedLabel = new St.Label({
            text: '1x',
            y_align: Clutter.ActorAlign.CENTER,
            style_class: 'nlp-speed-label'
        });
        this._speedBtn = new St.Button({
            style_class: 'nlp-action-button nlp-compact-button nlp-speed-button',
            reactive: true,
            can_focus: true,
            track_hover: true,
            child: this._speedLabel
        });
        this._speedTooltip = new Tooltips.Tooltip(
            this._speedBtn,
            _('Preview speed (click to cycle: 0.5x, 1x, 2x)')
        );
        this._signals.connect(this._speedBtn, 'clicked', () => {
            if (typeof this._callbacks.onCycleSpeed === 'function')
                this._callbacks.onCycleSpeed();
        });

        this._previewRow.add_child(this._previewBtn);
        this._previewRow.add_child(this._speedBtn);
        this.actor.add_child(this._previewRow);
    }

    _localCoordsFromStage(stageX, stageY) {
        if (!this._area || this._plotW <= 1)
            return null;
        try {
            let [ok, lx, ly] = this._area.transform_stage_point(stageX, stageY);
            if (!ok) {
                let [ax, ay] = this._area.get_transformed_position();
                lx = stageX - ax;
                ly = stageY - ay;
            }
            return { lx: lx, ly: ly };
        } catch (e) {
            return null;
        }
    }

    _hourFromStageCoords(stageX, stageY) {
        let local = this._localCoordsFromStage(stageX, stageY);
        if (!local)
            return null;
        let frac = SolarEngine.clamp((local.lx - this._plotPadL) / this._plotW, 0.0, 1.0);
        return frac * 24.0;
    }

    _findKeyframeHit(lx, ly) {
        if (!this._plottedKeyframes || this._plottedKeyframes.length === 0)
            return null;
        let best = null;
        let bestDistSq = 11.0 * 11.0;
        for (let i = 0; i < this._plottedKeyframes.length; i++) {
            let kp = this._plottedKeyframes[i];
            if (kp.rawIndex < 0)
                continue;
            let dx = lx - kp.x;
            let dy = ly - kp.y;
            let dSq = dx * dx + dy * dy;
            if (dSq <= bestDistSq) {
                bestDistSq = dSq;
                best = kp;
            }
        }
        return best;
    }

    _onButtonPress(event) {
        if (this._destroyed || !this._config)
            return Clutter.EVENT_PROPAGATE;
        if (event.get_button() !== 1)
            return Clutter.EVENT_PROPAGATE;

        let [sx, sy] = event.get_coords();
        let local = this._localCoordsFromStage(sx, sy);
        if (!local)
            return Clutter.EVENT_PROPAGATE;

        if (this._areaTooltip && typeof this._areaTooltip.hide === 'function') {
            try {
                this._areaTooltip.hide();
            } catch (e) {
                // ignore
            }
        }

        // In custom curve modes, clicking directly on a keyframe node selects it
        let hit = this._findKeyframeHit(local.lx, local.ly);
        if (hit && typeof this._callbacks.onSelectKeyframe === 'function') {
            this._callbacks.onSelectKeyframe(hit.rawIndex);
            return Clutter.EVENT_STOP;
        }

        let frac = SolarEngine.clamp((local.lx - this._plotPadL) / this._plotW, 0.0, 1.0);
        let hour = frac * 24.0;

        this._isScrubbing = true;
        this._connectStageCapture();
        if (typeof this._callbacks.onScrubStart === 'function')
            this._callbacks.onScrubStart(hour);
        return Clutter.EVENT_STOP;
    }

    _connectStageCapture() {
        this._disconnectStageCapture();
        let stage = global.stage;
        if (!stage)
            return;
        this._stageCaptureId = stage.connect('captured-event', (actor, event) => {
            if (!this._isScrubbing || this._destroyed) {
                this._disconnectStageCapture();
                return Clutter.EVENT_PROPAGATE;
            }
            let type = event.type();
            if (type === Clutter.EventType.MOTION) {
                let [sx, sy] = event.get_coords();
                let hour = this._hourFromStageCoords(sx, sy);
                if (hour !== null && typeof this._callbacks.onScrubMove === 'function')
                    this._callbacks.onScrubMove(hour);
                return Clutter.EVENT_STOP;
            }
            if (type === Clutter.EventType.BUTTON_RELEASE) {
                this._endScrub();
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });
    }

    _disconnectStageCapture() {
        if (this._stageCaptureId !== 0) {
            try {
                if (global.stage)
                    global.stage.disconnect(this._stageCaptureId);
            } catch (e) {
                // ignore
            }
            this._stageCaptureId = 0;
        }
    }

    cancelScrub() {
        this._isScrubbing = false;
        this._disconnectStageCapture();
    }

    _endScrub() {
        if (!this._isScrubbing)
            return;
        this._isScrubbing = false;
        this._disconnectStageCapture();
        if (typeof this._callbacks.onScrubEnd === 'function')
            this._callbacks.onScrubEnd();
    }

    setSelectedKeyframe(rawIndex) {
        if (this._destroyed)
            return;
        this._selectedKeyframeIdx = (typeof rawIndex === 'number') ? rawIndex : -1;
        if (this._area)
            this._area.queue_repaint();
    }

    update(config, currentHour, sunriseHour, sunsetHour, isPreview) {
        if (this._destroyed)
            return;
        this._config = config;
        this._currentHour = SolarEngine.wrap24(currentHour);
        this._sunriseHour = sunriseHour;
        this._sunsetHour = sunsetHour;
        this._isPreview = Boolean(isPreview);
        let cm = config && config.curveMode ? config.curveMode : 'trapezoid';
        let isCustom = (cm === 'custom-polygon' || cm === 'custom-spline');
        _updateTooltip(
            this._areaTooltip,
            isCustom
                ? _('Click a node to edit it, or drag elsewhere to preview any time of day')
                : _('Click or drag along the curve to preview any time of day')
        );
        this._area.queue_repaint();
    }

    setPreviewState({ isPreviewing, speed, enabled }) {
        if (this._destroyed)
            return;
        this._previewBtn.set_reactive(Boolean(enabled));
        this._speedBtn.set_reactive(Boolean(enabled));
        if (isPreviewing) {
            this._previewBtn.add_style_class_name('nlp-action-button-active');
            this._previewIcon.set_icon_name('xsi-media-playback-stop-symbolic');
            this._previewLabel.set_text(_('Stop preview'));
        } else {
            this._previewBtn.remove_style_class_name('nlp-action-button-active');
            this._previewIcon.set_icon_name('xsi-media-playback-start-symbolic');
            this._previewLabel.set_text(_('Preview 24h'));
        }
        let s = (typeof speed === 'number') ? speed : 1;
        this._speedLabel.set_text(`${s}x`);
    }

    _buildCurveCacheKey(cfg, nowDate) {
        let dayKey = `${nowDate.getFullYear()}-${nowDate.getMonth()}-${nowDate.getDate()}`;
        let kfs = Array.isArray(cfg.curveKeyframes)
            ? cfg.curveKeyframes.map(k => (k ? `${k.time}:${k.temp}:${k.bright}` : 'null')).join(',')
            : '';
        return [
            dayKey,
            cfg.curveMode || 'trapezoid',
            cfg.scheduleMode || 'solar',
            cfg.locationMode || 'timezone',
            cfg.latitude,
            cfg.longitude,
            cfg.manualSunrise,
            cfg.manualSunset,
            cfg.transitionDuration,
            cfg.transitionOffset,
            cfg.solarCurveSpread,
            cfg.solarSeasonalAdapt ? 1 : 0,
            cfg.dayTemperature,
            cfg.dayBrightness,
            cfg.nightTemperature,
            cfg.nightBrightness,
            kfs
        ].join('|');
    }

    _getCurveCache(nowDate) {
        let key = this._buildCurveCacheKey(this._config, nowDate);
        if (this._curveCache && this._curveCacheKey === key)
            return this._curveCache;

        let samples = 144;
        let nightFactors = new Array(samples + 1);
        let sampleState = null;
        for (let i = 0; i <= samples; i++) {
            let h = (i / samples) * 24.0;
            let state = SolarEngine.evaluateCycleAtHour(h, this._config, nowDate);
            nightFactors[i] = state.nightFactor;
            if (i === 0)
                sampleState = state;
        }

        let curveMode = this._config.curveMode || 'trapezoid';
        let isCustom = (curveMode === 'custom-polygon' || curveMode === 'custom-spline');
        let kfNodes = [];
        if (isCustom && sampleState && Array.isArray(sampleState.keyframes)) {
            let kfs = sampleState.keyframes;
            for (let i = 0; i < kfs.length; i++) {
                let kf = kfs[i];
                let kfState = SolarEngine.evaluateCycleAtHour(kf.hour, this._config, nowDate);
                kfNodes.push({
                    rawIndex: kf.rawIndex,
                    hour: kf.hour,
                    nightFactor: kfState.nightFactor
                });
            }
        }

        this._curveCacheKey = key;
        this._curveCache = { samples, nightFactors, kfNodes, isCustom };
        return this._curveCache;
    }

    _onRepaint(area) {
        if (this._destroyed || !this._config)
            return;

        let cr = null;
        try {
            let [width, height] = area.get_surface_size();
            if (width < 40 || height < 30)
                return;

            cr = area.get_context();
            let fg = area.get_theme_node().get_foreground_color();
            let fr = fg.red / 255.0;
            let fgC = fg.green / 255.0;
            let fb = fg.blue / 255.0;

            let padL = 8;
            let padR = 8;
            let padT = 14;
            let padB = 18;
            let plotW = width - padL - padR;
            let plotH = height - padT - padB;
            let baseY = padT + plotH;

            this._plotPadL = padL;
            this._plotW = plotW;

            let xForHour = (h) => padL + (SolarEngine.wrap24(h) / 24.0) * plotW;
            let yForNightFactor = (nf) => padT + nf * plotH * 0.84 + plotH * 0.08;

            // Subtle horizontal grid lines
            cr.setLineWidth(1.0);
            cr.setSourceRGBA(fr, fgC, fb, 0.10);
            cr.moveTo(padL, padT + plotH * 0.08);
            cr.lineTo(padL + plotW, padT + plotH * 0.08);
            cr.moveTo(padL, padT + plotH * 0.92);
            cr.lineTo(padL + plotW, padT + plotH * 0.92);
            cr.stroke();

            // Vertical ticks every 6 hours (00, 06, 12, 18)
            cr.selectFontFace('sans-serif', Cairo.FontSlant.NORMAL, Cairo.FontWeight.NORMAL);
            cr.setFontSize(9.5);
            let ticks = [0, 6, 12, 18];
            for (let i = 0; i < ticks.length; i++) {
                let h = ticks[i];
                let x = padL + (h / 24.0) * plotW;
                cr.setSourceRGBA(fr, fgC, fb, 0.12);
                cr.moveTo(x, padT);
                cr.lineTo(x, baseY);
                cr.stroke();

                let label = h < 10 ? '0' + h : '' + h;
                cr.setSourceRGBA(fr, fgC, fb, 0.55);
                let ext = cr.textExtents(label);
                let lx = (i === 0) ? x : x - ext.width / 2.0;
                cr.moveTo(lx, height - 4);
                cr.showText(label);
            }

            // Sample 24h cycle curve (cached per config & calendar day)
            let nowDate = new Date();
            let cache = this._getCurveCache(nowDate);
            let samples = cache.samples;
            let points = new Array(samples + 1);
            for (let i = 0; i <= samples; i++) {
                let px = padL + (i / samples) * plotW;
                let nf = cache.nightFactors[i];
                let py = yForNightFactor(nf);
                points[i] = [px, py, nf];
            }

            // Filled area under curve
            cr.newPath();
            cr.moveTo(points[0][0], baseY);
            for (let i = 0; i < points.length; i++)
                cr.lineTo(points[i][0], points[i][1]);
            cr.lineTo(points[points.length - 1][0], baseY);
            cr.closePath();
            let grad = new Cairo.LinearGradient(0, padT, 0, baseY);
            grad.addColorStopRGBA(0.0, 0.45, 0.72, 1.0, 0.22);
            grad.addColorStopRGBA(0.6, 0.95, 0.62, 0.25, 0.14);
            grad.addColorStopRGBA(1.0, 0.95, 0.55, 0.18, 0.06);
            cr.setSource(grad);
            cr.fill();

            // Stroke curve line
            cr.newPath();
            cr.setLineWidth(2.0);
            cr.moveTo(points[0][0], points[0][1]);
            for (let i = 1; i < points.length; i++)
                cr.lineTo(points[i][0], points[i][1]);
            let lineGrad = new Cairo.LinearGradient(0, padT, 0, baseY);
            lineGrad.addColorStopRGBA(0.0, 0.45, 0.74, 1.0, 0.92);
            lineGrad.addColorStopRGBA(1.0, 0.95, 0.57, 0.22, 0.92);
            cr.setSource(lineGrad);
            cr.stroke();

            // Sunrise & sunset labels positioned unobtrusively on right end
            let sunInfo = `\u2191 ${SolarEngine.formatHour(this._sunriseHour)}   \u2193 ${SolarEngine.formatHour(this._sunsetHour)}`;
            cr.setSourceRGBA(fr, fgC, fb, 0.65);
            let sExt = cr.textExtents(sunInfo);
            cr.moveTo(width - padR - sExt.width, height - 4);
            cr.showText(sunInfo);

            // Keyframe nodes for custom polygon / spline modes
            let curState = SolarEngine.evaluateCycleAtHour(this._currentHour, this._config, nowDate);
            this._plottedKeyframes = [];
            if (cache.isCustom && cache.kfNodes.length > 0) {
                let kfs = cache.kfNodes;
                for (let i = 0; i < kfs.length; i++) {
                    let kf = kfs[i];
                    let kx = xForHour(kf.hour);
                    let ky = yForNightFactor(kf.nightFactor);
                    let isSel = (kf.rawIndex >= 0 && kf.rawIndex === this._selectedKeyframeIdx);
                    this._plottedKeyframes.push({ x: kx, y: ky, rawIndex: kf.rawIndex, hour: kf.hour });

                    let kr = 0.45 + 0.50 * kf.nightFactor;
                    let kg = 0.74 - 0.17 * kf.nightFactor;
                    let kb = 1.0 - 0.78 * kf.nightFactor;

                    if (isSel) {
                        cr.setSourceRGBA(kr, kg, kb, 0.34);
                        cr.arc(kx, ky, 8.0, 0, 2 * Math.PI);
                        cr.fill();
                        cr.setSourceRGBA(kr, kg, kb, 1.0);
                        cr.arc(kx, ky, 4.8, 0, 2 * Math.PI);
                        cr.fill();
                        cr.setSourceRGBA(1.0, 1.0, 1.0, 0.96);
                        cr.setLineWidth(1.8);
                        cr.arc(kx, ky, 4.8, 0, 2 * Math.PI);
                        cr.stroke();

                        if (!this._isPreview && !this._isScrubbing) {
                            let kfBadge = SolarEngine.formatHour(kf.hour);
                            cr.setFontSize(9.0);
                            let kExt = cr.textExtents(kfBadge);
                            let kbx = SolarEngine.clamp(kx - kExt.width / 2.0, padL, width - padR - kExt.width);
                            cr.setSourceRGBA(fr, fgC, fb, 0.85);
                            cr.moveTo(kbx, 10);
                            cr.showText(kfBadge);
                        }
                    } else {
                        cr.setSourceRGBA(kr, kg, kb, 0.92);
                        cr.arc(kx, ky, 3.5, 0, 2 * Math.PI);
                        cr.fill();
                        cr.setSourceRGBA(1.0, 1.0, 1.0, 0.85);
                        cr.setLineWidth(1.1);
                        cr.arc(kx, ky, 3.5, 0, 2 * Math.PI);
                        cr.stroke();
                    }
                }
            }

            // Current position vertical line + glowing marker
            let cx = xForHour(this._currentHour);
            let cy = yForNightFactor(curState.nightFactor);

            cr.setSourceRGBA(fr, fgC, fb, (this._isPreview || this._isScrubbing) ? 0.55 : 0.30);
            cr.setLineWidth(1.0);
            cr.moveTo(cx, padT);
            cr.lineTo(cx, baseY);
            cr.stroke();

            // Floating time label when scrubbing or previewing 24h
            if (this._isPreview || this._isScrubbing) {
                let badge = SolarEngine.formatHour(this._currentHour);
                cr.setFontSize(9.5);
                let bExt = cr.textExtents(badge);
                let bx = SolarEngine.clamp(cx - bExt.width / 2.0, padL, width - padR - bExt.width);
                cr.setSourceRGBA(fr, fgC, fb, 0.9);
                cr.moveTo(bx, 10);
                cr.showText(badge);
            }

            // Outer glow
            let dotR = 0.45 + 0.50 * curState.nightFactor;
            let dotG = 0.74 - 0.17 * curState.nightFactor;
            let dotB = 1.0 - 0.78 * curState.nightFactor;
            let radius = this._isScrubbing ? 5.0 : 4.0;
            cr.setSourceRGBA(dotR, dotG, dotB, 0.32);
            cr.arc(cx, cy, radius + 4.0, 0, 2 * Math.PI);
            cr.fill();

            // Solid marker
            cr.setSourceRGBA(dotR, dotG, dotB, 1.0);
            cr.arc(cx, cy, radius, 0, 2 * Math.PI);
            cr.fill();
            cr.setSourceRGBA(1.0, 1.0, 1.0, 0.88);
            cr.setLineWidth(1.0);
            cr.arc(cx, cy, radius, 0, 2 * Math.PI);
            cr.stroke();
        } catch (e) {
            if (typeof global !== 'undefined' && global.logError)
                global.logError(`[night-light-plus] Chart paint error: ${e.message || e}`);
        } finally {
            if (cr && typeof cr.$dispose === 'function')
                cr.$dispose();
        }
    }

    destroy() {
        if (this._destroyed)
            return;
        this._destroyed = true;
        this._isScrubbing = false;
        this._disconnectStageCapture();
        _destroyTooltip(this._areaTooltip);
        _destroyTooltip(this._previewTooltip);
        _destroyTooltip(this._speedTooltip);
        this._areaTooltip = null;
        this._previewTooltip = null;
        this._speedTooltip = null;
        if (this._signals) {
            this._signals.disconnectAllSignals();
            this._signals = null;
        }
        this._area = null;
        this._curveCacheKey = null;
        this._curveCache = null;
        this.actor = null;
    }
};

var ProfileControls = class ProfileControls {
    constructor(callbacks) {
        this._callbacks = callbacks || {};
        this._signals = new SignalManager.SignalManager();
        this._selectedProfile = 'night';
        this._curveMode = 'trapezoid';
        this._keyframes = [];
        this._selectedKeyframeIdx = -1;
        this._updating = false;
        this._curveCacheKey = null;
        this._curveCache = null;
        this._destroyed = false;
        this._presetButtons = [];

        this._profiles = {
            day: {
                temp: SolarEngine.DEFAULTS.dayTemperature,
                bright: SolarEngine.DEFAULTS.dayBrightness
            },
            night: {
                temp: SolarEngine.DEFAULTS.nightTemperature,
                bright: SolarEngine.DEFAULTS.nightBrightness
            }
        };

        this.actor = new St.BoxLayout({
            vertical: true,
            x_expand: true,
            style_class: 'nlp-profile-section'
        });

        // Segmented Day / Night tab bar
        this._tabsBox = new St.BoxLayout({
            vertical: false,
            x_expand: true,
            style_class: 'nlp-tabs'
        });

        this._dayTab = this._createTab('day', 'xsi-weather-clear-symbolic', _('Day'));
        this._nightTab = this._createTab('night', 'xsi-weather-clear-night-symbolic', _('Night'));
        this._tabsBox.add_child(this._dayTab);
        this._tabsBox.add_child(this._nightTab);
        this.actor.add_child(this._tabsBox);

        // Compact Keyframe navigator bar (shown in custom-polygon / custom-spline modes)
        this._keyframeBar = new St.BoxLayout({
            vertical: false,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
            style_class: 'nlp-tabs nlp-keyframe-bar'
        });
        this._kfPrevBtn = new St.Button({
            style_class: 'nlp-kf-nav-btn',
            reactive: true,
            can_focus: true,
            track_hover: true,
            child: new St.Icon({
                icon_name: 'xsi-go-previous-symbolic',
                icon_type: St.IconType.SYMBOLIC,
                icon_size: 14
            })
        });
        this._kfPrevTooltip = new Tooltips.Tooltip(this._kfPrevBtn, _('Previous keyframe'));
        this._signals.connect(this._kfPrevBtn, 'clicked', () => this._stepKeyframe(-1));

        this._kfLabel = new St.Label({
            text: '',
            x_expand: true,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
            style_class: 'nlp-kf-label'
        });

        this._kfNextBtn = new St.Button({
            style_class: 'nlp-kf-nav-btn',
            reactive: true,
            can_focus: true,
            track_hover: true,
            child: new St.Icon({
                icon_name: 'xsi-go-next-symbolic',
                icon_type: St.IconType.SYMBOLIC,
                icon_size: 14
            })
        });
        this._kfNextTooltip = new Tooltips.Tooltip(this._kfNextBtn, _('Next keyframe'));
        this._signals.connect(this._kfNextBtn, 'clicked', () => this._stepKeyframe(1));

        this._kfEditBtn = new St.Button({
            style_class: 'nlp-kf-nav-btn',
            reactive: true,
            can_focus: true,
            track_hover: true,
            child: new St.Icon({
                icon_name: 'xsi-document-edit-symbolic',
                icon_type: St.IconType.SYMBOLIC,
                icon_size: 13
            })
        });
        this._kfEditTooltip = new Tooltips.Tooltip(this._kfEditBtn, _('Edit keyframes & curve settings'));
        this._signals.connect(this._kfEditBtn, 'clicked', () => {
            if (typeof this._callbacks.onOpenSettings === 'function')
                this._callbacks.onOpenSettings();
        });

        this._keyframeBar.add_child(this._kfPrevBtn);
        this._keyframeBar.add_child(this._kfLabel);
        this._keyframeBar.add_child(this._kfNextBtn);
        this._keyframeBar.add_child(this._kfEditBtn);
        this._keyframeBar.hide();
        this.actor.add_child(this._keyframeBar);

        // Temperature slider group
        this._tempGroup = new St.BoxLayout({
            vertical: true,
            x_expand: true,
            style_class: 'nlp-slider-group nlp-temp-slider'
        });
        let tempMeta = new St.BoxLayout({
            vertical: false,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
            style_class: 'nlp-slider-meta'
        });
        tempMeta.add_child(new St.Label({
            text: _('Color temperature'),
            style_class: 'nlp-slider-title',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER
        }));
        this._tempValue = new St.Label({
            text: '3400K',
            style_class: 'nlp-slider-value',
            y_align: Clutter.ActorAlign.CENTER
        });
        this._tempResetBtn = this._createMiniReset(() => this._resetTemp());
        this._tempResetTooltip = new Tooltips.Tooltip(this._tempResetBtn, _('Reset temperature to default'));
        tempMeta.add_child(this._tempValue);
        tempMeta.add_child(this._tempResetBtn);
        this._tempSlider = new Slider.Slider(0.5, false);
        this._tempSlider.actor.set_x_expand(true);
        this._tempGroup.add_child(tempMeta);
        this._tempGroup.add_child(this._tempSlider.actor);
        this.actor.add_child(this._tempGroup);

        // Brightness slider group
        this._brightGroup = new St.BoxLayout({
            vertical: true,
            x_expand: true,
            style_class: 'nlp-slider-group nlp-bright-slider'
        });
        let brightMeta = new St.BoxLayout({
            vertical: false,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
            style_class: 'nlp-slider-meta'
        });
        brightMeta.add_child(new St.Label({
            text: _('Brightness (gamma)'),
            style_class: 'nlp-slider-title',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER
        }));
        this._brightValue = new St.Label({
            text: '85%',
            style_class: 'nlp-slider-value',
            y_align: Clutter.ActorAlign.CENTER
        });
        this._brightResetBtn = this._createMiniReset(() => this._resetBright());
        this._brightResetTooltip = new Tooltips.Tooltip(this._brightResetBtn, _('Reset brightness to default'));
        brightMeta.add_child(this._brightValue);
        brightMeta.add_child(this._brightResetBtn);
        this._brightSlider = new Slider.Slider(0.8, false);
        this._brightSlider.actor.set_x_expand(true);
        this._brightGroup.add_child(brightMeta);
        this._brightGroup.add_child(this._brightSlider.actor);
        this.actor.add_child(this._brightGroup);

        // Quick night presets row
        this._presetsRow = new St.BoxLayout({
            vertical: false,
            x_expand: true,
            style_class: 'nlp-presets-row'
        });
        this._presetTooltips = [];
        for (let i = 0; i < SolarEngine.PRESETS.length; i++) {
            let preset = SolarEngine.PRESETS[i];
            let btn = new St.Button({
                style_class: 'nlp-preset-button',
                reactive: true,
                can_focus: true,
                track_hover: true,
                x_expand: true,
                child: new St.Label({
                    text: _(preset.name),
                    y_align: Clutter.ActorAlign.CENTER
                })
            });
            let tt = new Tooltips.Tooltip(btn, `${preset.temp}K · ${preset.bright}%`);
            this._presetTooltips.push(tt);
            this._signals.connect(btn, 'clicked', () => {
                if (typeof this._callbacks.onApplyPreset === 'function')
                    this._callbacks.onApplyPreset(preset);
            });
            this._presetsRow.add_child(btn);
            this._presetButtons.push({ preset: preset, btn: btn });
        }
        this.actor.add_child(this._presetsRow);

        this._connectSliders();
        this._refreshTabStyles();
        this._syncSlidersToProfile();
    }

    _createTab(profile, iconName, text) {
        let box = new St.BoxLayout({
            vertical: false,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
            style: 'spacing: 6px;'
        });
        box.add_child(new St.Icon({
            icon_name: iconName,
            icon_type: St.IconType.SYMBOLIC,
            icon_size: 15
        }));
        box.add_child(new St.Label({
            text: text,
            style_class: 'nlp-tab-label',
            y_align: Clutter.ActorAlign.CENTER
        }));
        let btn = new St.Button({
            style_class: 'nlp-tab',
            reactive: true,
            can_focus: true,
            track_hover: true,
            x_expand: true,
            child: box
        });
        this._signals.connect(btn, 'clicked', () => {
            this.selectProfile(profile);
        });
        return btn;
    }

    _createMiniReset(onClick) {
        let btn = new St.Button({
            style_class: 'nlp-mini-reset',
            reactive: true,
            can_focus: true,
            track_hover: true,
            y_align: Clutter.ActorAlign.CENTER,
            child: new St.Icon({
                icon_name: 'xsi-edit-undo-symbolic',
                icon_type: St.IconType.SYMBOLIC,
                icon_size: 12
            })
        });
        this._signals.connect(btn, 'clicked', onClick);
        return btn;
    }

    _defaultFor(profile) {
        if (profile === 'day') {
            return {
                temp: SolarEngine.DEFAULTS.dayTemperature,
                bright: SolarEngine.DEFAULTS.dayBrightness
            };
        }
        return {
            temp: SolarEngine.DEFAULTS.nightTemperature,
            bright: SolarEngine.DEFAULTS.nightBrightness
        };
    }

    _resetTemp() {
        let def = this._defaultFor(this._selectedProfile);
        let p = this._profiles[this._selectedProfile];
        if (p.temp === def.temp)
            return;
        p.temp = def.temp;
        this._syncSlidersToProfile();
        if (typeof this._callbacks.onProfileChanged === 'function')
            this._callbacks.onProfileChanged(this._selectedProfile, p.temp, p.bright);
        if (typeof this._callbacks.onProfileCommit === 'function')
            this._callbacks.onProfileCommit(this._selectedProfile, p.temp, p.bright);
        if (typeof this._callbacks.onPreviewEnd === 'function')
            this._callbacks.onPreviewEnd();
    }

    _resetBright() {
        let def = this._defaultFor(this._selectedProfile);
        let p = this._profiles[this._selectedProfile];
        if (p.bright === def.bright)
            return;
        p.bright = def.bright;
        this._syncSlidersToProfile();
        if (typeof this._callbacks.onProfileChanged === 'function')
            this._callbacks.onProfileChanged(this._selectedProfile, p.temp, p.bright);
        if (typeof this._callbacks.onProfileCommit === 'function')
            this._callbacks.onProfileCommit(this._selectedProfile, p.temp, p.bright);
        if (typeof this._callbacks.onPreviewEnd === 'function')
            this._callbacks.onPreviewEnd();
    }

    _isCustomCurve() {
        return this._curveMode === 'custom-polygon' || this._curveMode === 'custom-spline';
    }

    _getSelectedKeyframePos() {
        if (!Array.isArray(this._keyframes) || this._keyframes.length === 0)
            return -1;
        for (let i = 0; i < this._keyframes.length; i++) {
            if (this._keyframes[i].rawIndex === this._selectedKeyframeIdx && this._selectedKeyframeIdx >= 0)
                return i;
        }
        return 0;
    }

    _stepKeyframe(delta) {
        if (!this._isCustomCurve() || !Array.isArray(this._keyframes) || this._keyframes.length < 2)
            return;
        let pos = this._getSelectedKeyframePos();
        if (pos < 0)
            return;
        let n = this._keyframes.length;
        let nextPos = (pos + delta + n) % n;
        let nextKf = this._keyframes[nextPos];
        if (nextKf && nextKf.rawIndex >= 0 && typeof this._callbacks.onSelectKeyframe === 'function')
            this._callbacks.onSelectKeyframe(nextKf.rawIndex);
    }

    setCurveMode(mode, normalizedKeyframes, selectedRawIndex) {
        if (this._destroyed)
            return;
        this._curveMode = mode || 'trapezoid';
        this._keyframes = Array.isArray(normalizedKeyframes) ? normalizedKeyframes : [];
        this._selectedKeyframeIdx = (typeof selectedRawIndex === 'number') ? selectedRawIndex : -1;

        if (this._isCustomCurve()) {
            this._tabsBox.hide();
            this._presetsRow.hide();
            this._tempResetBtn.hide();
            this._brightResetBtn.hide();
            this._keyframeBar.show();
            this._syncKeyframeUI();
        } else {
            this._keyframeBar.hide();
            this._tabsBox.show();
            this._tempResetBtn.show();
            this._brightResetBtn.show();
            this._refreshTabStyles();
            this._syncSlidersToProfile();
        }
    }

    _syncKeyframeUI() {
        let pos = this._getSelectedKeyframePos();
        let n = this._keyframes.length;
        if (pos < 0 || n === 0) {
            this._kfLabel.set_text('');
            this._kfPrevBtn.set_reactive(false);
            this._kfNextBtn.set_reactive(false);
            return;
        }
        let kf = this._keyframes[pos];
        let editable = kf.rawIndex >= 0;
        let canNav = n > 1 && this._keyframes.some(p => p.rawIndex >= 0);
        this._kfPrevBtn.set_reactive(canNav);
        this._kfNextBtn.set_reactive(canNav);
        this._kfPrevBtn.opacity = canNav ? 255 : 90;
        this._kfNextBtn.opacity = canNav ? 255 : 90;
        this._kfLabel.set_text(`${SolarEngine.formatHour(kf.hour)}  \u00B7  ${pos + 1}/${n}`);

        this._updating = true;
        try {
            let tFrac = (kf.temp - SolarEngine.MIN_TEMP) / (SolarEngine.MAX_TEMP - SolarEngine.MIN_TEMP);
            let bFrac = (kf.bright - SolarEngine.MIN_BRIGHTNESS) / (SolarEngine.MAX_BRIGHTNESS - SolarEngine.MIN_BRIGHTNESS);
            this._tempSlider.setValue(SolarEngine.clamp(tFrac, 0, 1));
            this._brightSlider.setValue(SolarEngine.clamp(bFrac, 0, 1));
            this._tempValue.set_text(`${Math.round(kf.temp)}K`);
            this._brightValue.set_text(`${Math.round(kf.bright)}%`);
            this._tempSlider.actor.set_reactive(editable);
            this._brightSlider.actor.set_reactive(editable);
        } finally {
            this._updating = false;
        }
    }

    _connectSliders() {
        const bindSlider = (slider, onVal) => {
            this._signals.connect(slider, 'value-changed', (s, val) => {
                if (this._updating || this._destroyed)
                    return;
                onVal(val);
            });
            this._signals.connect(slider, 'drag-end', () => {
                if (this._destroyed)
                    return;
                if (this._isCustomCurve()) {
                    let pos = this._getSelectedKeyframePos();
                    if (pos >= 0 && this._keyframes[pos] && this._keyframes[pos].rawIndex >= 0) {
                        let kf = this._keyframes[pos];
                        if (typeof this._callbacks.onKeyframeCommit === 'function')
                            this._callbacks.onKeyframeCommit(kf.rawIndex, kf.temp, kf.bright);
                    }
                    if (typeof this._callbacks.onPreviewEnd === 'function')
                        this._callbacks.onPreviewEnd();
                    return;
                }
                let p = this._profiles[this._selectedProfile];
                if (typeof this._callbacks.onProfileCommit === 'function')
                    this._callbacks.onProfileCommit(this._selectedProfile, p.temp, p.bright);
                if (typeof this._callbacks.onPreviewEnd === 'function')
                    this._callbacks.onPreviewEnd();
            });
        };

        bindSlider(this._tempSlider, (val) => {
            let raw = SolarEngine.MIN_TEMP + val * (SolarEngine.MAX_TEMP - SolarEngine.MIN_TEMP);
            let quantized = Math.round(raw / 50) * 50;
            quantized = SolarEngine.clamp(quantized, SolarEngine.MIN_TEMP, SolarEngine.MAX_TEMP);
            this._tempValue.set_text(`${quantized}K`);
            if (this._isCustomCurve()) {
                let pos = this._getSelectedKeyframePos();
                if (pos >= 0 && this._keyframes[pos] && this._keyframes[pos].rawIndex >= 0) {
                    let kf = this._keyframes[pos];
                    kf.temp = quantized;
                    if (typeof this._callbacks.onKeyframeChanged === 'function')
                        this._callbacks.onKeyframeChanged(kf.rawIndex, kf.temp, kf.bright);
                }
                return;
            }
            let p = this._profiles[this._selectedProfile];
            p.temp = quantized;
            this._refreshResetStates();
            this._refreshPresetHighlights();
            if (typeof this._callbacks.onProfileChanged === 'function')
                this._callbacks.onProfileChanged(this._selectedProfile, p.temp, p.bright);
        });

        bindSlider(this._brightSlider, (val) => {
            let raw = SolarEngine.MIN_BRIGHTNESS + val * (SolarEngine.MAX_BRIGHTNESS - SolarEngine.MIN_BRIGHTNESS);
            let quantized = SolarEngine.clamp(Math.round(raw), SolarEngine.MIN_BRIGHTNESS, SolarEngine.MAX_BRIGHTNESS);
            this._brightValue.set_text(`${quantized}%`);
            if (this._isCustomCurve()) {
                let pos = this._getSelectedKeyframePos();
                if (pos >= 0 && this._keyframes[pos] && this._keyframes[pos].rawIndex >= 0) {
                    let kf = this._keyframes[pos];
                    kf.bright = quantized;
                    if (typeof this._callbacks.onKeyframeChanged === 'function')
                        this._callbacks.onKeyframeChanged(kf.rawIndex, kf.temp, kf.bright);
                }
                return;
            }
            let p = this._profiles[this._selectedProfile];
            p.bright = quantized;
            this._refreshResetStates();
            this._refreshPresetHighlights();
            if (typeof this._callbacks.onProfileChanged === 'function')
                this._callbacks.onProfileChanged(this._selectedProfile, p.temp, p.bright);
        });
    }

    selectProfile(profile) {
        let next = (profile === 'day') ? 'day' : 'night';
        if (this._selectedProfile === next)
            return;
        this._selectedProfile = next;
        this._refreshTabStyles();
        this._syncSlidersToProfile();
    }

    setProfiles(dayTemp, dayBright, nightTemp, nightBright) {
        if (this._destroyed)
            return;
        this._profiles.day.temp = SolarEngine.clamp(dayTemp, SolarEngine.MIN_TEMP, SolarEngine.MAX_TEMP);
        this._profiles.day.bright = SolarEngine.clamp(dayBright, SolarEngine.MIN_BRIGHTNESS, SolarEngine.MAX_BRIGHTNESS);
        this._profiles.night.temp = SolarEngine.clamp(nightTemp, SolarEngine.MIN_TEMP, SolarEngine.MAX_TEMP);
        this._profiles.night.bright = SolarEngine.clamp(nightBright, SolarEngine.MIN_BRIGHTNESS, SolarEngine.MAX_BRIGHTNESS);
        this._syncSlidersToProfile();
    }

    _refreshTabStyles() {
        if (this._isCustomCurve())
            return;
        if (this._selectedProfile === 'day') {
            this._dayTab.add_style_class_name('nlp-tab-selected');
            this._nightTab.remove_style_class_name('nlp-tab-selected');
            this._presetsRow.hide();
        } else {
            this._nightTab.add_style_class_name('nlp-tab-selected');
            this._dayTab.remove_style_class_name('nlp-tab-selected');
            this._presetsRow.show();
        }
    }

    _refreshResetStates() {
        let def = this._defaultFor(this._selectedProfile);
        let p = this._profiles[this._selectedProfile];
        let tempIsDef = Math.round(p.temp) === def.temp;
        let brightIsDef = Math.round(p.bright) === def.bright;

        this._tempResetBtn.set_reactive(!tempIsDef);
        this._tempResetBtn.opacity = tempIsDef ? 70 : 255;
        _updateTooltip(this._tempResetTooltip, _('Reset to default (%dK)').format(def.temp));

        this._brightResetBtn.set_reactive(!brightIsDef);
        this._brightResetBtn.opacity = brightIsDef ? 70 : 255;
        _updateTooltip(this._brightResetTooltip, _('Reset to default (%d%%)').format(def.bright));
    }

    _refreshPresetHighlights() {
        let night = this._profiles.night;
        for (let i = 0; i < this._presetButtons.length; i++) {
            let { preset, btn } = this._presetButtons[i];
            let match = (Math.round(night.temp) === preset.temp && Math.round(night.bright) === preset.bright);
            if (match)
                btn.add_style_class_name('nlp-preset-active');
            else
                btn.remove_style_class_name('nlp-preset-active');
        }
    }

    _syncSlidersToProfile() {
        if (this._isCustomCurve()) {
            this._syncKeyframeUI();
            return;
        }
        let p = this._profiles[this._selectedProfile];
        this._updating = true;
        try {
            let tFrac = (p.temp - SolarEngine.MIN_TEMP) / (SolarEngine.MAX_TEMP - SolarEngine.MIN_TEMP);
            let bFrac = (p.bright - SolarEngine.MIN_BRIGHTNESS) / (SolarEngine.MAX_BRIGHTNESS - SolarEngine.MIN_BRIGHTNESS);
            this._tempSlider.setValue(SolarEngine.clamp(tFrac, 0, 1));
            this._brightSlider.setValue(SolarEngine.clamp(bFrac, 0, 1));
            this._tempValue.set_text(`${Math.round(p.temp)}K`);
            this._brightValue.set_text(`${Math.round(p.bright)}%`);
            this._tempSlider.actor.set_reactive(true);
            this._brightSlider.actor.set_reactive(true);
            this._refreshResetStates();
            this._refreshPresetHighlights();
        } finally {
            this._updating = false;
        }
    }

    destroy() {
        if (this._destroyed)
            return;
        this._destroyed = true;
        _destroyTooltip(this._tempResetTooltip);
        _destroyTooltip(this._brightResetTooltip);
        _destroyTooltip(this._kfPrevTooltip);
        _destroyTooltip(this._kfNextTooltip);
        _destroyTooltip(this._kfEditTooltip);
        this._tempResetTooltip = null;
        this._brightResetTooltip = null;
        this._kfPrevTooltip = null;
        this._kfNextTooltip = null;
        this._kfEditTooltip = null;
        if (this._presetTooltips) {
            for (let i = 0; i < this._presetTooltips.length; i++)
                _destroyTooltip(this._presetTooltips[i]);
            this._presetTooltips = null;
        }
        if (this._signals) {
            this._signals.disconnectAllSignals();
            this._signals = null;
        }
        this._presetButtons = [];
        this.actor = null;
    }
};

var QuickActionBar = class QuickActionBar {
    constructor(callbacks) {
        this._callbacks = callbacks || {};
        this._signals = new SignalManager.SignalManager();
        this._curveCacheKey = null;
        this._curveCache = null;
        this._destroyed = false;

        this.actor = new St.BoxLayout({
            vertical: true,
            x_expand: true,
            style_class: 'nlp-actions'
        });

        // "Pause for" header + buttons (shown when not paused and not forced night)
        this._pauseSection = new St.BoxLayout({
            vertical: true,
            x_expand: true,
            style: 'spacing: 4px;'
        });
        let pauseHeader = new St.BoxLayout({
            vertical: false,
            y_align: Clutter.ActorAlign.CENTER,
            style: 'spacing: 5px; padding-left: 2px;'
        });
        pauseHeader.add_child(new St.Icon({
            icon_name: 'xsi-media-playback-pause-symbolic',
            icon_type: St.IconType.SYMBOLIC,
            icon_size: 12
        }));
        pauseHeader.add_child(new St.Label({
            text: _('Pause for'),
            style_class: 'nlp-section-label',
            y_align: Clutter.ActorAlign.CENTER
        }));
        this._pauseSection.add_child(pauseHeader);

        this._pauseRow = new St.BoxLayout({
            vertical: false,
            x_expand: true,
            style_class: 'nlp-action-row'
        });
        this._pause30Btn = this._createButton(_('30 min'), () => {
            if (typeof this._callbacks.onPauseMinutes === 'function')
                this._callbacks.onPauseMinutes(30);
        });
        this._tt30 = new Tooltips.Tooltip(this._pause30Btn, _('Pause Night Light Plus for 30 minutes'));
        this._pause60Btn = this._createButton(_('1 hour'), () => {
            if (typeof this._callbacks.onPauseMinutes === 'function')
                this._callbacks.onPauseMinutes(60);
        });
        this._tt60 = new Tooltips.Tooltip(this._pause60Btn, _('Pause Night Light Plus for 1 hour'));
        this._pauseNextLabel = new St.Label({
            text: _('Until sunrise'),
            y_align: Clutter.ActorAlign.CENTER
        });
        this._pauseNextLabel.clutter_text.set_ellipsize(Pango.EllipsizeMode.END);
        this._pauseNextBtn = new St.Button({
            style_class: 'nlp-action-button',
            reactive: true,
            can_focus: true,
            track_hover: true,
            x_expand: true,
            child: this._pauseNextLabel
        });
        this._ttNext = new Tooltips.Tooltip(this._pauseNextBtn, _('Pause until the next solar transition'));
        this._signals.connect(this._pauseNextBtn, 'clicked', () => {
            if (typeof this._callbacks.onPauseUntilNext === 'function')
                this._callbacks.onPauseUntilNext();
        });
        this._pauseRow.add_child(this._pause30Btn);
        this._pauseRow.add_child(this._pause60Btn);
        this._pauseRow.add_child(this._pauseNextBtn);
        this._pauseSection.add_child(this._pauseRow);

        // Viewing modes row: Movie, Darkroom, Force Night
        this._modesRow = new St.BoxLayout({
            vertical: false,
            x_expand: true,
            style_class: 'nlp-action-row nlp-modes-row'
        });
        this._movieBtn = this._createIconButton('xsi-video-display-symbolic', _('Movie'), () => {
            if (typeof this._callbacks.onToggleMovie === 'function')
                this._callbacks.onToggleMovie();
        });
        this._ttMovie = new Tooltips.Tooltip(this._movieBtn, _('Toggle Movie Mode (balanced warmth for video)'));
        this._darkroomBtn = this._createIconButton('xsi-eye-symbolic', _('Darkroom'), () => {
            if (typeof this._callbacks.onToggleDarkroom === 'function')
                this._callbacks.onToggleDarkroom();
        });
        this._ttDarkroom = new Tooltips.Tooltip(this._darkroomBtn, _('Toggle Darkroom Mode (red-only light for dark rooms)'));
        this._forceNightBtn = this._createIconButton('xsi-weather-clear-night-symbolic', _('Force Night'), () => {
            if (typeof this._callbacks.onForceNight === 'function')
                this._callbacks.onForceNight();
        });
        this._ttForce = new Tooltips.Tooltip(this._forceNightBtn, _('Immediately apply Night profile until the next sunrise'));
        this._modesRow.add_child(this._movieBtn);
        this._modesRow.add_child(this._darkroomBtn);
        this._modesRow.add_child(this._forceNightBtn);
        this._pauseSection.add_child(this._modesRow);
        this.actor.add_child(this._pauseSection);

        // Resume row (shown when manually paused or forced night)
        this._resumeBox = new St.BoxLayout({
            vertical: true,
            x_expand: true,
            style: 'spacing: 4px;'
        });
        this._pauseBanner = new St.Label({
            text: '',
            style_class: 'nlp-pause-banner'
        });
        this._resumeBtn = this._createButton(_('Resume schedule'), () => {
            if (typeof this._callbacks.onResume === 'function')
                this._callbacks.onResume();
        });
        this._resumeBtn.add_style_class_name('nlp-action-button-active');
        this._resumeBox.add_child(this._pauseBanner);
        this._resumeBox.add_child(this._resumeBtn);
        this.actor.add_child(this._resumeBox);
        this._resumeBox.hide();

        // One-click exclude active app button
        this._excludeIcon = new St.Icon({
            icon_name: 'xsi-eye-symbolic',
            icon_type: St.IconType.SYMBOLIC,
            icon_size: 13
        });
        this._excludeLabel = new St.Label({
            text: '',
            y_align: Clutter.ActorAlign.CENTER
        });
        this._excludeLabel.clutter_text.set_ellipsize(Pango.EllipsizeMode.END);
        let excludeBox = new St.BoxLayout({
            vertical: false,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
            style: 'spacing: 6px;'
        });
        excludeBox.add_child(this._excludeIcon);
        excludeBox.add_child(this._excludeLabel);
        this._excludeBtn = new St.Button({
            style_class: 'nlp-action-button nlp-subtle-button',
            reactive: true,
            can_focus: true,
            track_hover: true,
            x_expand: true,
            child: excludeBox
        });
        this._ttExclude = new Tooltips.Tooltip(this._excludeBtn, '');
        this._signals.connect(this._excludeBtn, 'clicked', () => {
            if (typeof this._callbacks.onToggleExcludeApp === 'function')
                this._callbacks.onToggleExcludeApp();
        });
        this.actor.add_child(this._excludeBtn);
        this._excludeBtn.hide();

        // Subtle Re-sync backlight button (shown only when yielded to Fn keys)
        let resyncBox = new St.BoxLayout({
            vertical: false,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
            style: 'spacing: 5px;'
        });
        resyncBox.add_child(new St.Icon({
            icon_name: 'xsi-view-refresh-symbolic',
            icon_type: St.IconType.SYMBOLIC,
            icon_size: 12
        }));
        resyncBox.add_child(new St.Label({
            text: _('Re-sync hardware backlight'),
            y_align: Clutter.ActorAlign.CENTER
        }));
        this._resyncBtn = new St.Button({
            style_class: 'nlp-action-button nlp-subtle-button',
            reactive: true,
            can_focus: true,
            track_hover: true,
            x_expand: true,
            child: resyncBox
        });
        this._ttResync = new Tooltips.Tooltip(
            this._resyncBtn,
            _('Hardware backlight sync paused after manual brightness change. Click to resume.')
        );
        this._signals.connect(this._resyncBtn, 'clicked', () => {
            if (typeof this._callbacks.onResyncBacklight === 'function')
                this._callbacks.onResyncBacklight();
        });
        this.actor.add_child(this._resyncBtn);
        this._resyncBtn.hide();
    }

    _createIconButton(iconName, text, onClick) {
        let box = new St.BoxLayout({
            vertical: false,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
            style: 'spacing: 5px;'
        });
        box.add_child(new St.Icon({
            icon_name: iconName,
            icon_type: St.IconType.SYMBOLIC,
            icon_size: 12
        }));
        box.add_child(new St.Label({
            text: text,
            y_align: Clutter.ActorAlign.CENTER
        }));
        let btn = new St.Button({
            style_class: 'nlp-action-button nlp-compact-button',
            reactive: true,
            can_focus: true,
            track_hover: true,
            x_expand: true,
            child: box
        });
        this._signals.connect(btn, 'clicked', onClick);
        return btn;
    }

    _createButton(text, onClick) {
        let label = new St.Label({
            text: text,
            y_align: Clutter.ActorAlign.CENTER
        });
        let btn = new St.Button({
            style_class: 'nlp-action-button',
            reactive: true,
            can_focus: true,
            track_hover: true,
            x_expand: true,
            child: label
        });
        this._signals.connect(btn, 'clicked', onClick);
        return btn;
    }

    update({
        isPaused,
        specialMode,
        bannerLabel,
        nextBoundaryLabel,
        showForceNight,
        enabled,
        excludeApp,
        backlightYielded
    }) {
        if (this._destroyed)
            return;

        let hasOverride = Boolean(isPaused) || (specialMode && specialMode !== 'none');
        this._pauseNextLabel.set_text(nextBoundaryLabel || _('Until next'));
        _updateTooltip(this._ttNext, _('Pause: %s').format(nextBoundaryLabel || _('Until next')));

        if (hasOverride) {
            this._pauseSection.hide();
            this._resumeBox.show();
            this._pauseBanner.set_text(bannerLabel || _('Paused'));
        } else {
            this._resumeBox.hide();
            this._pauseSection.show();
            let active = Boolean(enabled);
            this._pause30Btn.set_reactive(active);
            this._pause60Btn.set_reactive(active);
            this._pauseNextBtn.set_reactive(active);
            this._movieBtn.set_reactive(active);
            this._darkroomBtn.set_reactive(active);
            this._forceNightBtn.set_reactive(active);
            if (showForceNight && active)
                this._forceNightBtn.show();
            else
                this._forceNightBtn.hide();
        }

        if (excludeApp && excludeApp.displayName) {
            this._excludeBtn.show();
            if (excludeApp.excluded) {
                this._excludeIcon.set_icon_name('xsi-eye-symbolic');
                this._excludeLabel.set_text(_('Re-enable for %s').format(excludeApp.displayName));
                _updateTooltip(this._ttExclude, _('Remove "%s" from excluded apps').format(excludeApp.wmClass));
            } else {
                this._excludeIcon.set_icon_name('xsi-process-stop-symbolic');
                this._excludeLabel.set_text(_('Disable for %s').format(excludeApp.displayName));
                _updateTooltip(this._ttExclude, _('Add "%s" to excluded apps').format(excludeApp.wmClass));
            }
        } else {
            this._excludeBtn.hide();
        }

        if (backlightYielded)
            this._resyncBtn.show();
        else
            this._resyncBtn.hide();
    }

    destroy() {
        if (this._destroyed)
            return;
        this._destroyed = true;
        _destroyTooltip(this._tt30);
        _destroyTooltip(this._tt60);
        _destroyTooltip(this._ttNext);
        _destroyTooltip(this._ttMovie);
        _destroyTooltip(this._ttDarkroom);
        _destroyTooltip(this._ttForce);
        _destroyTooltip(this._ttExclude);
        _destroyTooltip(this._ttResync);
        this._tt30 = null;
        this._tt60 = null;
        this._ttNext = null;
        this._ttMovie = null;
        this._ttDarkroom = null;
        this._ttForce = null;
        this._ttExclude = null;
        this._ttResync = null;
        if (this._signals) {
            this._signals.disconnectAllSignals();
            this._signals = null;
        }
        this.actor = null;
    }
};

// Adaptive multi-monitor toggle chips (hidden when <= 1 monitor connected)
var MonitorChipsBar = class MonitorChipsBar {
    constructor(callbacks) {
        this._callbacks = callbacks || {};
        this._curveCacheKey = null;
        this._curveCache = null;
        this._destroyed = false;
        this._chipButtons = [];
        this._tooltips = [];

        this.actor = new St.BoxLayout({
            vertical: false,
            x_expand: true,
            style_class: 'nlp-monitors-row'
        });
        this.actor.hide();
    }

    _clearChips() {
        for (let i = 0; i < this._tooltips.length; i++)
            _destroyTooltip(this._tooltips[i]);
        this._tooltips = [];
        for (let i = 0; i < this._chipButtons.length; i++) {
            try {
                this._chipButtons[i].btn.disconnect(this._chipButtons[i].sigId);
            } catch (e) {
                // ignore
            }
        }
        this._chipButtons = [];
        if (this.actor)
            this.actor.destroy_all_children();
    }

    update(monitors, overridesMap) {
        if (this._destroyed)
            return;
        if (!Array.isArray(monitors) || monitors.length <= 1) {
            this._clearChips();
            this.actor.hide();
            return;
        }

        this._clearChips();
        this.actor.show();

        for (let i = 0; i < monitors.length; i++) {
            let m = monitors[i];
            let ov = overridesMap ? overridesMap[SolarEngine.normalizeConnectorName(m.connector)] : null;
            let enabled = !ov || ov.enabled !== false;

            let box = new St.BoxLayout({
                vertical: false,
                x_align: Clutter.ActorAlign.CENTER,
                y_align: Clutter.ActorAlign.CENTER,
                style: 'spacing: 4px;'
            });
            box.add_child(new St.Icon({
                icon_name: 'xsi-video-display-symbolic',
                icon_type: St.IconType.SYMBOLIC,
                icon_size: 11
            }));
            box.add_child(new St.Label({
                text: m.connector,
                y_align: Clutter.ActorAlign.CENTER
            }));

            let btn = new St.Button({
                style_class: enabled ? 'nlp-monitor-chip' : 'nlp-monitor-chip nlp-monitor-chip-off',
                reactive: true,
                can_focus: true,
                track_hover: true,
                x_expand: true,
                child: box
            });
            let tt = new Tooltips.Tooltip(
                btn,
                enabled
                    ? _('Disable Night Light Plus on %s').format(m.connector)
                    : _('Enable Night Light Plus on %s').format(m.connector)
            );
            let conn = m.connector;
            let sigId = btn.connect('clicked', () => {
                if (typeof this._callbacks.onToggleMonitor === 'function')
                    this._callbacks.onToggleMonitor(conn);
            });
            this._tooltips.push(tt);
            this._chipButtons.push({ btn: btn, sigId: sigId });
            this.actor.add_child(btn);
        }
    }

    destroy() {
        if (this._destroyed)
            return;
        this._destroyed = true;
        this._clearChips();
        this.actor = null;
    }
};

// Adaptive slim 20-20-20 eye-break bar (hidden when timer is disabled)
var EyeBreakBar = class EyeBreakBar {
    constructor(callbacks) {
        this._callbacks = callbacks || {};
        this._signals = new SignalManager.SignalManager();
        this._curveCacheKey = null;
        this._curveCache = null;
        this._destroyed = false;

        this.actor = new St.BoxLayout({
            vertical: false,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
            style_class: 'nlp-eyebreak-bar'
        });

        this._icon = new St.Icon({
            icon_name: 'xsi-eye-symbolic',
            icon_type: St.IconType.SYMBOLIC,
            icon_size: 12
        });
        this._label = new St.Label({
            text: '',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
            style_class: 'nlp-eyebreak-label'
        });

        this._snoozeBtn = new St.Button({
            style_class: 'nlp-eyebreak-btn',
            reactive: true,
            can_focus: true,
            track_hover: true,
            child: new St.Label({ text: _('Snooze 5m') })
        });
        this._signals.connect(this._snoozeBtn, 'clicked', () => {
            if (typeof this._callbacks.onSnooze === 'function')
                this._callbacks.onSnooze(5);
        });

        this._skipBtn = new St.Button({
            style_class: 'nlp-eyebreak-btn',
            reactive: true,
            can_focus: true,
            track_hover: true,
            child: new St.Label({ text: _('Skip') })
        });
        this._signals.connect(this._skipBtn, 'clicked', () => {
            if (typeof this._callbacks.onSkip === 'function')
                this._callbacks.onSkip();
        });

        this._resetBtn = new St.Button({
            style_class: 'nlp-mini-reset',
            reactive: true,
            can_focus: true,
            track_hover: true,
            child: new St.Icon({
                icon_name: 'xsi-edit-undo-symbolic',
                icon_type: St.IconType.SYMBOLIC,
                icon_size: 11
            })
        });
        this._resetTooltip = new Tooltips.Tooltip(this._resetBtn, _('Reset eye-break timer'));
        this._signals.connect(this._resetBtn, 'clicked', () => {
            if (typeof this._callbacks.onReset === 'function')
                this._callbacks.onReset();
        });

        this.actor.add_child(this._icon);
        this.actor.add_child(this._label);
        this.actor.add_child(this._snoozeBtn);
        this.actor.add_child(this._skipBtn);
        this.actor.add_child(this._resetBtn);
        this.actor.hide();
    }

    update(state) {
        if (this._destroyed)
            return;
        if (!state || !state.enabled) {
            this.actor.hide();
            return;
        }
        this.actor.show();
        if (state.inBreak) {
            this.actor.add_style_class_name('nlp-eyebreak-active');
            this._label.set_text(_('Eye break: %ds left').format(state.breakSecondsLeft));
            this._skipBtn.show();
            this._snoozeBtn.hide();
        } else {
            this.actor.remove_style_class_name('nlp-eyebreak-active');
            let mins = Math.ceil(state.secondsRemaining / 60);
            let txt = state.snoozed
                ? _('Break snoozed: %dm').format(mins)
                : _('Eye break in %dm').format(mins);
            this._label.set_text(txt);
            this._skipBtn.hide();
            this._snoozeBtn.show();
        }
    }

    destroy() {
        if (this._destroyed)
            return;
        this._destroyed = true;
        _destroyTooltip(this._resetTooltip);
        this._resetTooltip = null;
        if (this._signals) {
            this._signals.disconnectAllSignals();
            this._signals = null;
        }
        this.actor = null;
    }
};
