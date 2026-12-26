// -*- mode: js; js-indent-level: 4; indent-tabs-mode: nil -*-
// Opt-in 20-20-20 eye-break timer with automatic idle reset and soft dim pulse.

const GLib = imports.gi.GLib;

var EyeBreakController = class EyeBreakController {
    constructor(options) {
        this._opts = options || {};
        this._destroyed = false;

        this._enabled = false;
        this._intervalMin = 20;
        this._durationSec = 20;

        this._elapsedSec = 0;
        this._inBreak = false;
        this._breakRemainingSec = 0;
        this._snoozeUntilMs = 0;

        this._tickTimerId = 0;
        this._breakTimerId = 0;
    }

    configure({ enabled, intervalMin, durationSec }) {
        let nextEnabled = Boolean(enabled);
        let nextInterval = Math.max(5, Math.min(60, Number(intervalMin) || 20));
        let nextDuration = Math.max(10, Math.min(60, Number(durationSec) || 20));

        let changed = (this._enabled !== nextEnabled) ||
                      (this._intervalMin !== nextInterval) ||
                      (this._durationSec !== nextDuration);

        this._enabled = nextEnabled;
        this._intervalMin = nextInterval;
        this._durationSec = nextDuration;

        if (!this._enabled) {
            this._stopTimers();
            if (this._inBreak) {
                this._inBreak = false;
                this._breakRemainingSec = 0;
                if (typeof this._opts.onBreakEnd === 'function')
                    this._opts.onBreakEnd();
            }
            this._elapsedSec = 0;
            this._snoozeUntilMs = 0;
        } else if (this._tickTimerId === 0) {
            this._startMainTick();
        }

        if (changed && typeof this._opts.onTick === 'function')
            this._opts.onTick(this.getState());
    }

    _startMainTick() {
        if (this._tickTimerId !== 0 || this._destroyed)
            return;
        this._tickTimerId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 5, () => {
            if (this._destroyed || !this._enabled) {
                this._tickTimerId = 0;
                return GLib.SOURCE_REMOVE;
            }
            this._onMainTick();
            return GLib.SOURCE_CONTINUE;
        });
    }

    _onMainTick() {
        let idleMs = 0;
        if (typeof this._opts.getIdleTimeMs === 'function')
            idleMs = this._opts.getIdleTimeMs();

        // Auto-reset if the user naturally stepped away for >= break duration
        if (idleMs >= this._durationSec * 1000) {
            if (this._inBreak)
                this.skipBreak();
            else
                this._elapsedSec = 0;
            if (typeof this._opts.onTick === 'function')
                this._opts.onTick(this.getState());
            return;
        }

        if (this._inBreak)
            return;

        if (typeof this._opts.isContextPaused === 'function' && this._opts.isContextPaused())
            return;

        if (this._snoozeUntilMs > 0) {
            if (Date.now() < this._snoozeUntilMs) {
                if (typeof this._opts.onTick === 'function')
                    this._opts.onTick(this.getState());
                return;
            }
            this._snoozeUntilMs = 0;
        }

        this._elapsedSec += 5;
        let targetSec = this._intervalMin * 60;
        if (this._elapsedSec >= targetSec) {
            this._startBreak();
        } else if (typeof this._opts.onTick === 'function') {
            this._opts.onTick(this.getState());
        }
    }

    _startBreak() {
        if (this._inBreak || this._destroyed)
            return;
        this._inBreak = true;
        this._breakRemainingSec = this._durationSec;
        if (typeof this._opts.onBreakStart === 'function')
            this._opts.onBreakStart(this._durationSec);
        if (typeof this._opts.onTick === 'function')
            this._opts.onTick(this.getState());

        this._stopBreakTimer();
        this._breakTimerId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 1, () => {
            if (this._destroyed || !this._inBreak) {
                this._breakTimerId = 0;
                return GLib.SOURCE_REMOVE;
            }
            this._breakRemainingSec -= 1;
            if (this._breakRemainingSec <= 0) {
                this._breakTimerId = 0;
                this._inBreak = false;
                this._breakRemainingSec = 0;
                this._elapsedSec = 0;
                if (typeof this._opts.onBreakEnd === 'function')
                    this._opts.onBreakEnd();
                if (typeof this._opts.onTick === 'function')
                    this._opts.onTick(this.getState());
                return GLib.SOURCE_REMOVE;
            }
            if (typeof this._opts.onTick === 'function')
                this._opts.onTick(this.getState());
            return GLib.SOURCE_CONTINUE;
        });
    }

    snooze(minutes) {
        if (!this._enabled)
            return;
        let ms = Math.max(1, Number(minutes) || 5) * 60000;
        this._snoozeUntilMs = Date.now() + ms;
        if (this._inBreak) {
            this._stopBreakTimer();
            this._inBreak = false;
            this._breakRemainingSec = 0;
            this._elapsedSec = Math.max(0, (this._intervalMin * 60) - 60);
            if (typeof this._opts.onBreakEnd === 'function')
                this._opts.onBreakEnd();
        }
        if (typeof this._opts.onTick === 'function')
            this._opts.onTick(this.getState());
    }

    skipBreak() {
        if (!this._inBreak)
            return;
        this._stopBreakTimer();
        this._inBreak = false;
        this._breakRemainingSec = 0;
        this._elapsedSec = 0;
        if (typeof this._opts.onBreakEnd === 'function')
            this._opts.onBreakEnd();
        if (typeof this._opts.onTick === 'function')
            this._opts.onTick(this.getState());
    }

    reset() {
        this._snoozeUntilMs = 0;
        this._elapsedSec = 0;
        if (this._inBreak) {
            this.skipBreak();
        } else if (typeof this._opts.onTick === 'function') {
            this._opts.onTick(this.getState());
        }
    }

    getState() {
        let snoozeLeft = this._snoozeUntilMs > Date.now()
            ? Math.ceil((this._snoozeUntilMs - Date.now()) / 1000)
            : 0;
        let remaining = snoozeLeft > 0
            ? snoozeLeft
            : Math.max(0, (this._intervalMin * 60) - this._elapsedSec);
        return {
            enabled: this._enabled,
            inBreak: this._inBreak,
            snoozed: snoozeLeft > 0,
            secondsRemaining: remaining,
            breakSecondsLeft: this._breakRemainingSec
        };
    }

    _stopBreakTimer() {
        if (this._breakTimerId !== 0) {
            GLib.source_remove(this._breakTimerId);
            this._breakTimerId = 0;
        }
    }

    _stopTimers() {
        this._stopBreakTimer();
        if (this._tickTimerId !== 0) {
            GLib.source_remove(this._tickTimerId);
            this._tickTimerId = 0;
        }
    }

    destroy() {
        if (this._destroyed)
            return;
        this._destroyed = true;
        this._stopTimers();
        this._inBreak = false;
    }
};
