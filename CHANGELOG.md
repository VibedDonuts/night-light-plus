# Changelog

All notable changes to **Night Light Plus** (`night-light-plus@atomicdonuts`) will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [2.1.1] - 2026-12-30

### Changed
- Reorganized repository into standard Cinnamon Spices layout (`files/night-light-plus@atomicdonuts/` for runtime applet files).
- Added `LICENSE`, `CONTRIBUTING.md`, `CHANGELOG.md`, GitHub templates, CI workflow, and headless unit test suite (`tests/run_tests.js`).
- Hardened `install.sh` to honor `XDG_DATA_HOME` for both applet files and translations, stage `--copy` installs safely, and prevent self-deletion when run from inside the target directory.
- Cached sampled 24h curve points in `SolarCurveChart` so preview/scrub repaints do not recompute all 145 evaluations per frame.

### Fixed
- Add exponential retry backoff for automatic IP geolocation failures instead of retrying every 10 seconds.
- Derive Darkroom panel/summary display state from the effective target so `RED` / `Red` is not shown while neutral, fullscreen-paused, excluded, or paused by Cinnamon built-in Night Light.
- Include brightness variation when computing `nightFactor` and transition `phase` for custom curves.
- Map keyframe `rawIndex` safely when editing or committing `curveKeyframes` containing invalid entries.
- Cancel `SolarCurveChart`'s global stage capture whenever `_stopScrub()` runs (including popup close mid-scrub).
- Use DST-safe local calendar arithmetic (`SolarEngine.localDateAtHour`) in `computeNextTransitionDate()` and `_forceNightUntilSunrise()`.
- Share `SolarEngine.normalizeConnectorName()` across `GammaController`, `BacklightController`, `MonitorChipsBar`, and `applet.js`.
- Guard `LocationService._tryEndpoint()` against synchronous exceptions thrown by `send_and_read_async()`.
- Pass `--` before the script path when invoking `/bin/sh` in `HookRunner._spawn()`.

## [2.1.0] - 2026-12-23

### Added
- Initial public release of Night Light Plus v2.1.0 with async Wayland/X11 Muffin gamma control, multi-monitor overrides, 4 curve modes, interactive 24h chart, hardware backlight sync (`Power.Screen` + optional `ddcutil`), battery/idle dimming, 20-20-20 eye breaks, phase hooks, and Italian translation.
