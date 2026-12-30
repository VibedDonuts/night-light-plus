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
        this._cancellable = new Gio.Cancellable();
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
        if (this._destroyed)
            return;
        try {
            let file = Gio.File.new_for_path(job.path);
            file.query_info_async(
                'standard::type,access::can-execute',
                Gio.FileQueryInfoFlags.NONE,
                GLib.PRIORITY_DEFAULT,
                this._cancellable,
                (f, res) => {
                    if (this._destroyed)
                        return;
                    let info = null;
                    try {
                        info = f.query_info_finish(res);
                    } catch (e) {
                        if (e && e.matches && e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                            return;
                        if (typeof global !== 'undefined' && global.logWarning)
                            global.logWarning(`[night-light-plus] Hook script not found: ${job.path}`);
                        return;
                    }
                    if (!info || info.get_file_type() !== Gio.FileType.REGULAR) {
                        if (typeof global !== 'undefined' && global.logWarning)
                            global.logWarning(`[night-light-plus] Hook script not found: ${job.path}`);
                        return;
                    }
                    let isExec = info.get_attribute_boolean('access::can-execute');
                    this._spawn(job, isExec);
                }
            );
        } catch (e) {
            if (typeof global !== 'undefined' && global.logWarning)
                global.logWarning(`[night-light-plus] Failed to inspect hook script: ${e.message || e}`);
        }
    }

    _spawn(job, isExec) {
        if (this._destroyed)
            return;
        try {
            let launcher = new Gio.SubprocessLauncher({
                flags: Gio.SubprocessFlags.STDERR_SILENCE | Gio.SubprocessFlags.STDOUT_SILENCE
            });
            launcher.setenv('NLP_OLD_PHASE', job.oldPhase, true);
            launcher.setenv('NLP_NEW_PHASE', job.newPhase, true);
            launcher.setenv('NLP_TEMPERATURE', String(job.tempK), true);
            launcher.setenv('NLP_BRIGHTNESS', String(job.brightPct), true);

            let argv = isExec
                ? [job.path, 'period-changed', job.oldPhase, job.newPhase]
                : ['/bin/sh', '--', job.path, 'period-changed', job.oldPhase, job.newPhase];

            let proc = launcher.spawnv(argv);
            proc.wait_check_async(this._cancellable, (p, res) => {
                if (this._destroyed)
                    return;
                try {
                    p.wait_check_finish(res);
                } catch (e) {
                    if (e && e.matches && e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                        return;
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
        if (this._cancellable) {
            try {
                this._cancellable.cancel();
            } catch (e) {
                // ignore
            }
            this._cancellable = null;
        }
    }
};
