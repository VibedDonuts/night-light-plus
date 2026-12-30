# Night Light Plus (`night-light-plus@atomicdonuts`)

A native Cinnamon applet providing smooth solar color temperature, software gamma brightness, multi-monitor overrides, and circadian comfort tools on **both Wayland and X11** via Muffin's `org.cinnamon.Muffin.DisplayConfig` D-Bus interface (`SetCrtcGamma`).

Inspired by [Tyrrrz/LightBulb](https://github.com/Tyrrrz/LightBulb) — written from scratch in CJS for Cinnamon.

> [!WARNING]
> **Vibecoded project:** This applet was written entirely with AI. Please read [About & AI Transparency](#about--ai-transparency) below for details on testing, maintenance, and contributions.

## Features (v2.1)

- **100% async native Wayland & X11 gamma engine**: adjusts all active monitors directly through `org.cinnamon.Muffin.DisplayConfig` (`SetCrtcGamma`), with automatic recovery after monitor hotplug, suspend/resume (`logind`), and screen unlock (`ScreenSaver`).
- **Multi-monitor overrides**: exclude specific displays or set independent `±K` / `±%` offsets per connector (`eDP-1`, `HDMI-1`, …), plus adaptive toggle chips in the popup when 2+ monitors are connected.
- **Day & Night profiles + Viewing Modes**: independent temperature (`1500K–6600K`) and brightness (`20%–100%`), Night presets (*Mild*, *Balanced*, *Warm*, *Candle*), **Movie Mode**, **Darkroom (red-only)** LUT mode, and **Force Night until sunrise**.
- **Smooth solar transitions & 4 curve modes (dedicated *Curve* tab)**:
  - *Classic trapezoid*: offline NOAA sunrise/sunset calculation (timezone, opt-in HTTPS IP geolocation via `Soup 3.0`, or manual lat/lon) plus manual `HH:MM` mode, configurable duration (`5–180 min`), and offset (`0%–100%`).
  - *Continuous solar (NOAA)*: all-day smooth curve driven by real solar elevation angle, with gradualness slider and optional seasonal peak adaptation.
  - *Custom polygon (linear)* & *Custom smooth spline*: multi-phase keyframes wrapping seamlessly across midnight (periodic Fritsch–Carlson monotone cubic Hermite spline with zero overshoot), built-in presets (*Circadian*, *Workday*, *Gentle wind-down*, *Early bird*), and clickable nodes directly in the popup chart to tweak any point with the sliders.
- **Interactive 24h solar curve**: click or drag directly along the curve to preview any hour live on screen (with an animated glide-back along the curve), plus a variable-speed **Preview 24h** button (`0.5x`, `1x` = 6s, `2x`).
- **Opt-in Hardware Backlight Sync & Sub-Zero dimming**: lowers real laptop backlight (`Power.Screen`) first down to the threshold and continues with software gamma below it, yielding cleanly if you press laptop Fn keys. Optional async debounced `ddcutil` support for external monitors.
- **Opt-in Power, Idle & 20-20-20 Eye Breaks**: battery brightness offset (`UPower`), gentle idle dimming (`Meta.IdleMonitor`), and 20-20-20 eye-break reminders with auto-reset on inactivity, soft dim pulse, and Snooze/Skip controls.
- **Automation & Extras**: fullscreen auto-pause, one-click active app exclusion, countdown to next transition, opt-in panel scroll wheel, Redshift/Gammastep-compatible phase hook scripts, configurable hotkeys, uniform `xsi-*` icons, and English/Italian (`po/it.po`) translations.

## Phase Hook Script

Configure an optional script under **Configure → Extras & Shortcuts → Phase-Change Hook Script**. It is executed asynchronously on real phase changes (never during preview/scrub):

- Arguments: `period-changed <oldPhase> <newPhase>`
- Environment variables: `NLP_OLD_PHASE`, `NLP_NEW_PHASE`, `NLP_TEMPERATURE`, `NLP_BRIGHTNESS`

```bash
#!/usr/bin/env bash
if [[ "$1" == "period-changed" ]]; then
    logger -t night-light-plus "$2 -> $3 (${NLP_TEMPERATURE}K, ${NLP_BRIGHTNESS}%)"
fi
```

## Requirements

- Linux Mint / Cinnamon 6.0–6.8 (verified on Linux Mint 27 / Cinnamon 6.8.7 / `cjs 140.3`)
- `gdbus` (only needed for `--reload` in `install.sh`)
- `msgfmt` from `gettext` (optional, compiles `po/*.po` translations)
- `ddcutil` (optional, only if you enable external monitor hardware backlight sync)

## Repository Structure

This repository follows the standard Cinnamon Spices layout:

```text
night-light-plus/
├── files/night-light-plus@atomicdonuts/   # Runtime applet files
├── po/                                    # Translations (gettext .pot / .po)
├── tests/                                 # Headless unit tests (cjs/gjs)
├── .github/                               # Issue/PR templates & CI workflow
└── install.sh                             # Safe installer, reloader & uninstaller
```

## Installation & Removal

`install.sh` installs from `files/night-light-plus@atomicdonuts/` and only manages `${XDG_DATA_HOME:-~/.local/share}/cinnamon/applets/night-light-plus@atomicdonuts` and its compiled translations in `${XDG_DATA_HOME:-~/.local/share}/locale/*/LC_MESSAGES/night-light-plus@atomicdonuts.mo`. It never modifies `org.cinnamon enabled-applets` or any other applet.

```bash
git clone https://github.com/VibedDonuts/night-light-plus.git
cd night-light-plus

# Recommended: install via symbolic link and compile translations
./install.sh

# Install by copying files instead of symlinking
./install.sh --copy

# Replace an existing non-symlink directory
./install.sh --copy --force

# Compile translations and hot-reload the applet in a running Cinnamon session
./install.sh --reload

# Uninstall
./install.sh --uninstall
```

## Safe Coexistence with Built-in Night Light

When **Disable Cinnamon built-in Night Light while active** is enabled (default), the applet turns off `org.cinnamon.settings-daemon.plugins.color night-light-enabled` to prevent conflicts with `csd-color` and restores the previous state when removed.

## Troubleshooting

- **Looking Glass**: press `Alt+F2`, type `lg`, and inspect the **Logs** tab for messages mentioning `night-light-plus`.
- **Session logs**:
  ```bash
  grep -i "night-light-plus" ~/.xsession-errors || echo "No entries found"
  ```

## About & AI Transparency

This applet was developed entirely with AI ("vibecoded") and is maintained under [`VibedDonuts`](https://github.com/VibedDonuts). It started because I couldn't find similar applets that worked properly on Linux Mint 27. After tailoring it to my own needs, since I had the chance, I also added several other features that the community had been requesting in similar projects.

I have personally tested the features I use day to day, though some of the extra options may not have been tested 100%. If you run into any bugs or want to fork the project to improve or rewrite things properly, you are more than welcome, and feel free to open an issue to let me know. I likely won't keep this repository actively updated on a regular basis, unless I decide to add something else I want for myself or come across a bug that needs fixing.
