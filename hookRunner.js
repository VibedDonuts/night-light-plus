// -*- mode: js; js-indent-level: 4; indent-tabs-mode: nil -*-
// Asynchronous phase-change hook runner compatible with Redshift/Gammastep hooks.
// Arguments: period-changed <oldPhase> <newPhase>
// Env vars:  NLP_OLD_PHASE, NLP_NEW_PHASE, NLP_TEMPERATURE, NLP_BRIGHTNESS

const Gio = imports.gi.Gio;
const GLib = imports.gi.GLib;

const DEBOUNCE_MS = 500;

function _expandPath(raw) {
    if (typeof raw !== 'string')
        return '';
    let p = raw.trim();
    if (p.startsWith('~/'))
        return GLib.get_home_dir() + p.slice(1);
    return p;
}

var HookRunner = class HookRunner {
    constructor() {
        this._debounceId = 0;
        this._pending = null;
        this._destroyed = false;
    }

    notifyPhaseChange(scriptPath, oldPhase, newPhase, tempK, brightPct) {
        if (this._destroyed)
            return;
        let path = _expandPath(scriptPath);
        if (!path || oldPhase === newPhase)
            return;

        this._pending = {
            path: path,
            oldPhase: String(oldPhase || 'none'),
            newPhase: String(newPhase || 'none'),
            tempK: Math.round(Number(tempK) || 6500),
            brightPct: Math.round(Number(brightPct) || 100)
        };

        if (this._debounceId !== 0)
            GLib.source_remove(this._debounceId);

        this._debounceId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, DEBOUNCE_MS, () => {
            this._debounceId = 0;
            let job = this._pending;
            this._pending = null;
            if (job && !this._destroyed)
                this._run(job);
            return GLib.SOURCE_REMOVE;
        });
    }

    _run(job) {
        if (!GLib.file_test(job.path, GLib.FileTest.IS_REGULAR)) {
            if (typeof global !== 'undefined' && global.logWarning)
                global.logWarning(`[night-light-plus] Hook script not found: ${job.path}`);
            return;
        }

        try {
            let launcher = new Gio.SubprocessLauncher({
                flags: Gio.SubprocessFlags.STDERR_SILENCE | Gio.SubprocessFlags.STDOUT_SILENCE
            });
            launcher.setenv('NLP_OLD_PHASE', job.oldPhase, true);
            launcher.setenv('NLP_NEW_PHASE', job.newPhase, true);
            launcher.setenv('NLP_TEMPERATURE', String(job.tempK), true);
            launcher.setenv('NLP_BRIGHTNESS', String(job.brightPct), true);

            let argv = GLib.file_test(job.path, GLib.FileTest.IS_EXECUTABLE)
                ? [job.path, 'period-changed', job.oldPhase, job.newPhase]
                : ['/bin/sh', job.path, 'period-changed', job.oldPhase, job.newPhase];

            let proc = launcher.spawnv(argv);
            proc.wait_check_async(null, (p, res) => {
                try {
                    p.wait_check_finish(res);
                } catch (e) {
                    if (typeof global !== 'undefined' && global.logWarning)
                        global.logWarning(`[night-light-plus] Hook script exited with error: ${e.message || e}`);
                }
            });
        } catch (e) {
            if (typeof global !== 'undefined' && global.logWarning)
                global.logWarning(`[night-light-plus] Failed to launch hook script: ${e.message || e}`);
        }
    }

    destroy() {
        if (this._destroyed)
            return;
        this._destroyed = true;
        if (this._debounceId !== 0) {
            GLib.source_remove(this._debounceId);
            this._debounceId = 0;
        }
        this._pending = null;
    }
};
