// Headless unit test suite for Night Light Plus (cjs / gjs compatible).
// Run with: TZ=Europe/Rome cjs tests/run_tests.js

const Gio = imports.gi.Gio;
const ByteArray = imports.byteArray;

const APP_DIR = 'files/night-light-plus@atomicdonuts';

let passed = 0;
let failed = 0;

function assert(cond, msg) {
    if (!cond)
        throw new Error(msg || 'Assertion failed');
}

function assertEq(actual, expected, msg) {
    if (actual !== expected)
        throw new Error(`${msg || 'Mismatch'}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

function test(name, fn) {
    try {
        fn();
        passed += 1;
        print(`PASS: ${name}`);
    } catch (e) {
        failed += 1;
        printerr(`FAIL: ${name} -> ${e && e.message ? e.message : e}`);
    }
}

function readSource(fileName) {
    const f = Gio.File.new_for_path(`${APP_DIR}/${fileName}`);
    const [, bytes] = f.load_contents(null);
    return ByteArray.toString(bytes);
}

function loadModule(fileName, mockImports, mockGlobal, exportsList) {
    const src = readSource(fileName);
    const exportCode = exportsList.map(k => `${k}: typeof ${k} !== 'undefined' ? ${k} : undefined`).join(', ');
    const fn = new Function('imports', 'global', `${src}\nreturn { ${exportCode} };`);
    return fn(mockImports, mockGlobal);
}

const SolarEngine = loadModule(
    'solarEngine.js',
    { gi: { GLib: { TimeZone: { new_local: () => ({ get_identifier: () => 'Europe/Rome' }) } } } },
    {},
    [
        'DEFAULTS',
        'evaluateCycleAtHour',
        'normalizeKeyframes',
        'cloneKeyframes',
        'localDateAtHour',
        'computeNextTransitionDate',
        'normalizeConnectorName'
    ]
);

// --- Tests ---

test('NLP BUG-04: brightness-only custom curve drives nightFactor and phase', () => {
    const cfg = {
        curveMode: 'custom-polygon',
        curveKeyframes: [
            { time: '12:00', temp: 6500, bright: 100 },
            { time: '00:00', temp: 6500, bright: 20 }
        ]
    };
    const now = new Date(2026, 5, 15, 12, 0, 0);
    const midnight = SolarEngine.evaluateCycleAtHour(0.0, cfg, now);
    const noon = SolarEngine.evaluateCycleAtHour(12.0, cfg, now);
    const evening = SolarEngine.evaluateCycleAtHour(18.0, cfg, now);
    const morning = SolarEngine.evaluateCycleAtHour(6.0, cfg, now);

    assert(midnight.nightFactor > 0.99, `expected nightFactor ~1 at 00:00, got ${midnight.nightFactor}`);
    assertEq(midnight.phase, 'night', 'expected night phase at 00:00');
    assert(noon.nightFactor < 0.01, `expected nightFactor ~0 at 12:00, got ${noon.nightFactor}`);
    assertEq(noon.phase, 'day', 'expected day phase at 12:00');
    assertEq(evening.phase, 'transition-sunset', 'expected sunset transition at 18:00');
    assertEq(morning.phase, 'transition-sunrise', 'expected sunrise transition at 06:00');
});

test('NLP BUG-05: normalizeKeyframes and cloneKeyframes handle null entries cleanly', () => {
    const raw = [
        { time: '06:00', temp: 4000, bright: 80 },
        null,
        { time: '20:00', temp: 3000, bright: 70 }
    ];
    const norm = SolarEngine.normalizeKeyframes(raw);
    const cloned = SolarEngine.cloneKeyframes(raw);
    assertEq(norm.length, 2, 'normalized should have 2 valid points');
    assertEq(cloned.length, 2, 'cloned should have 2 valid points');
    assertEq(norm[1].rawIndex, 2, 'rawIndex preserves original slot before mapping');

    // Mirror applet._cloneKeyframesWithIndexMap logic
    let mappedIndex = -1;
    const mappedList = [];
    for (let i = 0; i < raw.length; i++) {
        const item = raw[i];
        if (!item || typeof item !== 'object') continue;
        if (i === norm[1].rawIndex) mappedIndex = mappedList.length;
        mappedList.push(item);
    }
    assertEq(mappedIndex, 1, 'rawIndex 2 maps to compacted index 1');
    assertEq(mappedList[mappedIndex].time, '20:00', 'mapped entry matches expected keyframe');
});

test('NLP BUG-10: localDateAtHour and computeNextTransitionDate stay DST-safe', () => {
    // 2026-03-29 is Europe/Rome spring-forward (02:00 -> 03:00 CEST)
    const beforeDst = new Date(2026, 2, 28, 22, 0, 0);
    const cand = SolarEngine.localDateAtHour(beforeDst, 1, 7.5);
    assertEq(cand.getFullYear(), 2026, 'year');
    assertEq(cand.getMonth(), 2, 'month');
    assertEq(cand.getDate(), 29, 'date');
    assertEq(cand.getHours(), 7, 'local hour must remain 7 across DST jump');
    assertEq(cand.getMinutes(), 30, 'local minute must remain 30');

    const cfg = {
        curveMode: 'custom-polygon',
        curveKeyframes: [
            { time: '07:00', temp: 6500, bright: 100 },
            { time: '21:00', temp: 3000, bright: 80 }
        ]
    };
    const next = SolarEngine.computeNextTransitionDate(beforeDst, cfg);
    assertEq(next.getDate(), 29, 'next transition date');
    assertEq(next.getHours(), 7, 'next transition hour stays 07:00 across DST');
    assertEq(next.getMinutes(), 0, 'next transition minute stays 00');
});

test('NLP BUG-11: normalizeConnectorName unifies DRM and DisplayConfig names', () => {
    assertEq(SolarEngine.normalizeConnectorName('card0-HDMI-A-1'), 'hdmi-1', 'card0-HDMI-A-1');
    assertEq(SolarEngine.normalizeConnectorName('HDMI-A-1'), 'hdmi-1', 'HDMI-A-1');
    assertEq(SolarEngine.normalizeConnectorName('  eDP-1 '), 'edp-1', 'eDP-1');
    assertEq(SolarEngine.normalizeConnectorName('card1-DP-2'), 'dp-2', 'card1-DP-2');
});

test('NLP BUG-12: LocationService recovers when send_and_read_async throws synchronously', () => {
    let calls = 0;
    const mockImports = {
        gi: {
            Gio: {
                Cancellable: class { cancel() {} },
                IOErrorEnum: { CANCELLED: 19 }
            },
            GLib: { PRIORITY_DEFAULT: 0 },
            Soup: {
                Session: class {
                    set_user_agent() {}
                    abort() {}
                    send_and_read_async() {
                        calls += 1;
                        throw new Error('sync boom');
                    }
                },
                Message: { new: () => ({ get_status: () => 200 }) }
            },
            versions: {}
        }
    };
    const mod = loadModule('locationService.js', mockImports, {}, ['LocationService', 'ENDPOINTS']);
    const svc = new mod.LocationService();
    let gotErr = null;
    svc.detect((err) => { gotErr = err; });
    assertEq(calls, mod.ENDPOINTS.length, 'should try every endpoint even on sync throw');
    assert(gotErr !== null, 'should invoke error callback');
    assertEq(svc._inFlight, false, '_inFlight must be reset to false');
});

test('NLP BUG-13: HookRunner._spawn includes -- before script path for /bin/sh', () => {
    let spawnedArgv = null;
    const mockImports = {
        gi: {
            Gio: {
                Cancellable: class { cancel() {} },
                IOErrorEnum: { CANCELLED: 19 },
                SubprocessFlags: { STDERR_SILENCE: 1, STDOUT_SILENCE: 2 },
                SubprocessLauncher: class {
                    setenv() {}
                    spawnv(argv) {
                        spawnedArgv = argv;
                        return { wait_check_async() {} };
                    }
                }
            },
            GLib: {
                PRIORITY_DEFAULT: 0,
                get_home_dir: () => '/tmp'
            }
        }
    };
    const mod = loadModule('hookRunner.js', mockImports, {}, ['HookRunner']);
    const hr = new mod.HookRunner();
    hr._spawn({ path: '-c', oldPhase: 'day', newPhase: 'night', tempK: 3400, brightPct: 85 }, false);
    assert(Array.isArray(spawnedArgv), 'spawnv should be called');
    assertEq(spawnedArgv[0], '/bin/sh', 'shell binary');
    assertEq(spawnedArgv[1], '--', 'must pass -- before script path');
    assertEq(spawnedArgv[2], '-c', 'script path follows --');
});

print(`\nSummary: ${passed} passed, ${failed} failed`);
if (failed > 0)
    throw new Error(`${failed} test(s) failed`);
