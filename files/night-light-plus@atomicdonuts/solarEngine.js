// -*- mode: js; js-indent-level: 4; indent-tabs-mode: nil -*-
// Pure mathematical solar, transition, blackbody, and gamma LUT engine.
// No imports.ui.* dependencies so it can be unit-tested directly with cjs.

var MIN_TEMP = 1500;
var MAX_TEMP = 6600;
var MIN_BRIGHTNESS = 20;
var MAX_BRIGHTNESS = 100;
var NEUTRAL_TEMP = 6500;
var NEUTRAL_BRIGHTNESS = 100;

var clamp = function(value, min, max) {
    if (typeof value !== 'number' || isNaN(value))
        return min;
    if (value < min)
        return min;
    if (value > max)
        return max;
    return value;
};

var CURVE_PRESETS = {
    circadian: [
        { time: '06:30', temp: 4200, bright: 90 },
        { time: '09:30', temp: 6200, bright: 100 },
        { time: '13:00', temp: 6500, bright: 100 },
        { time: '17:00', temp: 5200, bright: 95 },
        { time: '20:30', temp: 3400, bright: 85 },
        { time: '23:00', temp: 2400, bright: 75 }
    ],
    workday: [
        { time: '07:30', temp: 5500, bright: 95 },
        { time: '09:00', temp: 6500, bright: 100 },
        { time: '17:30', temp: 6200, bright: 100 },
        { time: '19:30', temp: 4200, bright: 90 },
        { time: '22:00', temp: 3000, bright: 80 }
    ],
    winddown: [
        { time: '08:00', temp: 6500, bright: 100 },
        { time: '15:00', temp: 6000, bright: 98 },
        { time: '18:30', temp: 4600, bright: 92 },
        { time: '21:00', temp: 3200, bright: 85 },
        { time: '23:30', temp: 2200, bright: 72 }
    ],
    earlybird: [
        { time: '05:30', temp: 4800, bright: 92 },
        { time: '08:00', temp: 6500, bright: 100 },
        { time: '14:00', temp: 6200, bright: 98 },
        { time: '18:00', temp: 3800, bright: 88 },
        { time: '21:00', temp: 2500, bright: 76 }
    ]
};

var normalizeConnectorName = function(raw) {
    if (typeof raw !== 'string')
        return '';
    let c = raw.trim().toLowerCase();
    c = c.replace(/^card\d+-/, '');
    c = c.replace(/^hdmi-a-/, 'hdmi-');
    return c;
};

var localDateAtHour = function(baseDate, dayOffset, fractionalHour) {
    let d = baseDate instanceof Date ? baseDate : new Date();
    let h = Math.floor(fractionalHour);
    let remMin = (fractionalHour - h) * 60.0;
    let m = Math.floor(remMin);
    let s = Math.round((remMin - m) * 60.0);
    return new Date(d.getFullYear(), d.getMonth(), d.getDate() + (dayOffset || 0), h, m, s, 0);
};

var cloneKeyframes = function(list) {
    if (!Array.isArray(list))
        return [];
    let out = [];
    for (let i = 0; i < list.length; i++) {
        let item = list[i];
        if (!item)
            continue;
        out.push({
            time: typeof item.time === 'string' ? item.time : '12:00',
            temp: Math.round(clamp(Number(item.temp), MIN_TEMP, MAX_TEMP)),
            bright: Math.round(clamp(Number(item.bright), MIN_BRIGHTNESS, MAX_BRIGHTNESS))
        });
    }
    return out;
};

var DEFAULTS = {
    dayTemperature: 6500,
    dayBrightness: 100,
    nightTemperature: 3400,
    nightBrightness: 85,
    movieTemperature: 4500,
    movieBrightness: 95,
    darkroomBrightness: 65,
    specialModeDuration: 'manual',
    scheduleMode: 'solar',
    locationMode: 'timezone',
    latitude: 41.90,
    longitude: 12.48,
    manualSunrise: '07:00',
    manualSunset: '20:00',
    transitionDuration: 40,
    transitionOffset: 0,
    curveMode: 'trapezoid',
    solarCurveSpread: 60,
    solarSeasonalAdapt: false,
    curvePreset: 'circadian',
    curveKeyframes: cloneKeyframes(CURVE_PRESETS.circadian),
    hardwareBacklightSync: false,
    subZeroThreshold: 20,
    enableDdcutil: false,
    pauseOnFullscreen: true,
    excludedApps: '',
    smoothTransitionMs: 900,
    disableSystemNightLight: true,
    batteryDimEnabled: false,
    batteryBrightOffset: -10,
    idleDimEnabled: false,
    idleDimMinutes: 5,
    idleDimAmount: 25,
    eyeBreakEnabled: false,
    eyeBreakIntervalMin: 20,
    eyeBreakDurationSec: 20,
    eyeBreakSoftDim: true,
    eyeBreakDimAmount: 15,
    showTempLabel: false,
    scrollAction: 'none',
    popupWidth: 340,
    hookScriptPath: ''
};

var PRESETS = [
    { id: 'mild', name: 'Mild', temp: 4500, bright: 95 },
    { id: 'balanced', name: 'Balanced', temp: 3400, bright: 85 },
    { id: 'warm', name: 'Warm', temp: 2700, bright: 80 },
    { id: 'candle', name: 'Candle', temp: 2000, bright: 70 }
];

var TIMEZONE_COORDS = {
    'Europe/Rome': [41.9028, 12.4964],
    'Europe/Vatican': [41.9029, 12.4534],
    'Europe/San_Marino': [43.9424, 12.4578],
    'Europe/London': [51.5074, -0.1278],
    'Europe/Dublin': [53.3498, -6.2603],
    'Europe/Lisbon': [38.7223, -9.1393],
    'Europe/Madrid': [40.4168, -3.7038],
    'Europe/Paris': [48.8566, 2.3522],
    'Europe/Brussels': [50.8503, 4.3517],
    'Europe/Amsterdam': [52.3676, 4.9041],
    'Europe/Luxembourg': [49.6116, 6.1319],
    'Europe/Zurich': [47.3769, 8.5417],
    'Europe/Berlin': [52.5200, 13.4050],
    'Europe/Vienna': [48.2082, 16.3738],
    'Europe/Prague': [50.0755, 14.4378],
    'Europe/Warsaw': [52.2297, 21.0122],
    'Europe/Budapest': [47.4979, 19.0402],
    'Europe/Bratislava': [48.1486, 17.1077],
    'Europe/Ljubljana': [46.0569, 14.5058],
    'Europe/Zagreb': [45.8150, 15.9819],
    'Europe/Belgrade': [44.7866, 20.4489],
    'Europe/Bucharest': [44.4268, 26.1025],
    'Europe/Sofia': [42.6977, 23.3219],
    'Europe/Athens': [37.9838, 23.7275],
    'Europe/Istanbul': [41.0082, 28.9784],
    'Europe/Copenhagen': [55.6761, 12.5683],
    'Europe/Oslo': [59.9139, 10.7522],
    'Europe/Stockholm': [59.3293, 18.0686],
    'Europe/Helsinki': [60.1699, 24.9384],
    'Europe/Tallinn': [59.4370, 24.7536],
    'Europe/Riga': [56.9496, 24.1052],
    'Europe/Vilnius': [54.6872, 25.2797],
    'Europe/Kyiv': [50.4501, 30.5234],
    'Europe/Kiev': [50.4501, 30.5234],
    'Europe/Moscow': [55.7558, 37.6173],
    'Atlantic/Reykjavik': [64.1466, -21.9426],
    'Atlantic/Canary': [28.1235, -15.4363],
    'America/New_York': [40.7128, -74.0060],
    'America/Toronto': [43.6532, -79.3832],
    'America/Montreal': [45.5017, -73.5673],
    'America/Chicago': [41.8781, -87.6298],
    'America/Denver': [39.7392, -104.9903],
    'America/Phoenix': [33.4484, -112.0740],
    'America/Los_Angeles': [34.0522, -118.2437],
    'America/Vancouver': [49.2827, -123.1207],
    'America/Anchorage': [61.2181, -149.9003],
    'Pacific/Honolulu': [21.3069, -157.8583],
    'America/Mexico_City': [19.4326, -99.1332],
    'America/Bogota': [4.7110, -74.0721],
    'America/Lima': [-12.0464, -77.0428],
    'America/Santiago': [-33.4489, -70.6693],
    'America/Sao_Paulo': [-23.5505, -46.6333],
    'America/Argentina/Buenos_Aires': [-34.6037, -58.3816],
    'Africa/Cairo': [30.0444, 31.2357],
    'Africa/Casablanca': [33.5731, -7.5898],
    'Africa/Tunis': [36.8065, 10.1815],
    'Africa/Algiers': [36.7538, 3.0588],
    'Africa/Lagos': [6.5244, 3.3792],
    'Africa/Nairobi': [-1.2921, 36.8219],
    'Africa/Johannesburg': [-26.2041, 28.0473],
    'Asia/Jerusalem': [31.7683, 35.2137],
    'Asia/Dubai': [25.2048, 55.2708],
    'Asia/Riyadh': [24.7136, 46.6753],
    'Asia/Tehran': [35.6892, 51.3890],
    'Asia/Karachi': [24.8607, 67.0011],
    'Asia/Kolkata': [28.6139, 77.2090],
    'Asia/Calcutta': [28.6139, 77.2090],
    'Asia/Bangkok': [13.7563, 100.5018],
    'Asia/Jakarta': [-6.2088, 106.8456],
    'Asia/Singapore': [1.3521, 103.8198],
    'Asia/Hong_Kong': [22.3193, 114.1694],
    'Asia/Shanghai': [31.2304, 121.4737],
    'Asia/Taipei': [25.0330, 121.5654],
    'Asia/Seoul': [37.5665, 126.9780],
    'Asia/Tokyo': [35.6762, 139.6503],
    'Australia/Perth': [-31.9505, 115.8605],
    'Australia/Adelaide': [-34.9285, 138.6007],
    'Australia/Brisbane': [-27.4698, 153.0251],
    'Australia/Sydney': [-33.8688, 151.2093],
    'Australia/Melbourne': [-37.8136, 144.9631],
    'Pacific/Auckland': [-36.8485, 174.7633],
    'UTC': [51.4769, 0.0],
    'Etc/UTC': [51.4769, 0.0]
};

var DEG_TO_RAD = Math.PI / 180.0;
var RAD_TO_DEG = 180.0 / Math.PI;

var wrap24 = function(hour) {
    let h = hour % 24;
    return h < 0 ? h + 24 : h;
};

var smoothstep = function(t) {
    let x = clamp(t, 0, 1);
    return 0.5 - 0.5 * Math.cos(Math.PI * x);
};

var parseTimeString = function(str, fallbackHour) {
    if (typeof str !== 'string')
        return fallbackHour;
    let m = str.trim().match(/^(\d{1,2}):(\d{2})$/);
    if (!m)
        return fallbackHour;
    let h = parseInt(m[1], 10);
    let min = parseInt(m[2], 10);
    if (isNaN(h) || isNaN(min) || h < 0 || h > 23 || min < 0 || min > 59)
        return fallbackHour;
    return h + min / 60.0;
};

var formatHour = function(hour) {
    let wrapped = wrap24(hour);
    let totalMinutes = Math.round(wrapped * 60) % (24 * 60);
    let h = Math.floor(totalMinutes / 60);
    let m = totalMinutes % 60;
    let hh = h < 10 ? '0' + h : '' + h;
    let mm = m < 10 ? '0' + m : '' + m;
    return hh + ':' + mm;
};

var getTimezoneCoords = function(tzName, fallbackCoords) {
    if (tzName && Object.prototype.hasOwnProperty.call(TIMEZONE_COORDS, tzName)) {
        let entry = TIMEZONE_COORDS[tzName];
        return { lat: entry[0], lon: entry[1], source: 'timezone' };
    }
    if (fallbackCoords &&
        typeof fallbackCoords.lat === 'number' &&
        typeof fallbackCoords.lon === 'number' &&
        !isNaN(fallbackCoords.lat) &&
        !isNaN(fallbackCoords.lon) &&
        Math.abs(fallbackCoords.lat) <= 90 &&
        Math.abs(fallbackCoords.lon) <= 180) {
        return { lat: fallbackCoords.lat, lon: fallbackCoords.lon, source: 'system' };
    }
    let offsetHours = -(new Date().getTimezoneOffset() / 60.0);
    return {
        lat: 45.0,
        lon: clamp(offsetHours * 15.0, -180.0, 180.0),
        source: 'estimate'
    };
};

var _dayOfYear = function(date) {
    let start = new Date(date.getFullYear(), 0, 0);
    let diff = (date - start) + ((start.getTimezoneOffset() - date.getTimezoneOffset()) * 60 * 1000);
    return Math.floor(diff / (1000 * 60 * 60 * 24));
};

var _solarGeometry = function(date) {
    let d = date instanceof Date ? date : new Date();
    let tzOffsetHours = -d.getTimezoneOffset() / 60.0;
    let n = _dayOfYear(d);

    // Fractional year (radians) evaluated at local solar noon
    let gamma = (2.0 * Math.PI / 365.0) * (n - 1);

    // Equation of time (minutes)
    let eqTime = 229.18 * (
        0.000075 +
        0.001868 * Math.cos(gamma) -
        0.032077 * Math.sin(gamma) -
        0.014615 * Math.cos(2.0 * gamma) -
        0.040849 * Math.sin(2.0 * gamma)
    );

    // Solar declination (radians)
    let decl = (
        0.006918 -
        0.399912 * Math.cos(gamma) +
        0.070257 * Math.sin(gamma) -
        0.006758 * Math.cos(2.0 * gamma) +
        0.000907 * Math.sin(2.0 * gamma) -
        0.002697 * Math.cos(3.0 * gamma) +
        0.00148 * Math.sin(3.0 * gamma)
    );

    return { gamma: gamma, eqTime: eqTime, decl: decl, tzOffsetHours: tzOffsetHours };
};

// Standard NOAA solar position approximation.
// Returns local fractional hours in [0, 24).
var calculateSolarTimes = function(date, lat, lon) {
    let clampedLat = clamp(lat, -89.0, 89.0);
    let clampedLon = clamp(lon, -180.0, 180.0);
    let g = _solarGeometry(date);

    let latRad = clampedLat * DEG_TO_RAD;
    // Standard sunrise/sunset zenith angle including atmospheric refraction (90.833°)
    let zenithRad = 90.833 * DEG_TO_RAD;
    let cosHa = (Math.cos(zenithRad) / (Math.cos(latRad) * Math.cos(g.decl))) -
        (Math.tan(latRad) * Math.tan(g.decl));

    if (cosHa < -1.0) {
        return {
            sunriseHour: 0.0,
            sunsetHour: 24.0,
            polarDay: true,
            polarNight: false
        };
    }
    if (cosHa > 1.0) {
        return {
            sunriseHour: 12.0,
            sunsetHour: 12.0,
            polarDay: false,
            polarNight: true
        };
    }

    let haDeg = Math.acos(cosHa) * RAD_TO_DEG;
    let sunriseMinutes = 720.0 - 4.0 * (clampedLon + haDeg) - g.eqTime + g.tzOffsetHours * 60.0;
    let sunsetMinutes = 720.0 - 4.0 * (clampedLon - haDeg) - g.eqTime + g.tzOffsetHours * 60.0;

    return {
        sunriseHour: wrap24(sunriseMinutes / 60.0),
        sunsetHour: wrap24(sunsetMinutes / 60.0),
        polarDay: false,
        polarNight: false
    };
};

// NOAA solar altitude angle in degrees at a given local fractional hour.
var calculateSolarElevation = function(hour, date, lat, lon) {
    let clampedLat = clamp(lat, -89.0, 89.0);
    let clampedLon = clamp(lon, -180.0, 180.0);
    let g = _solarGeometry(date);
    let latRad = clampedLat * DEG_TO_RAD;

    let trueSolarMinutes = wrap24(hour) * 60.0 + g.eqTime + 4.0 * clampedLon - 60.0 * g.tzOffsetHours;
    let haRad = ((trueSolarMinutes / 4.0) - 180.0) * DEG_TO_RAD;
    let sinElev = clamp(
        Math.sin(latRad) * Math.sin(g.decl) + Math.cos(latRad) * Math.cos(g.decl) * Math.cos(haRad),
        -1.0,
        1.0
    );
    let sinMax = clamp(
        Math.sin(latRad) * Math.sin(g.decl) + Math.cos(latRad) * Math.cos(g.decl),
        -1.0,
        1.0
    );

    return {
        elevDeg: Math.asin(sinElev) * RAD_TO_DEG,
        maxElevDeg: Math.asin(sinMax) * RAD_TO_DEG
    };
};

var computeTransitionWindows = function(sunriseHour, sunsetHour, durationMin, offsetPct) {
    let sr = wrap24(sunriseHour);
    let ss = wrap24(sunsetHour);
    let dur = clamp(durationMin, 5, 180) / 60.0;
    let off = clamp(offsetPct, 0, 100) / 100.0;

    // Normalize sunset relative to sunrise so daytime gap is positive in (0, 24)
    let daySpan = wrap24(ss - sr);
    let nightSpan = 24.0 - daySpan;

    // Ensure sunrise and sunset transitions never overlap each other
    let maxDurForDay = daySpan > 0.01 ? daySpan : 0.01;
    let maxDurForNight = nightSpan > 0.01 ? nightSpan : 0.01;
    let effectiveDur = Math.min(dur, maxDurForDay, maxDurForNight);

    // If offset moves transitions into the same gap, shrink safely so windows stay ordered
    let dayOverlapNeed = effectiveDur * (1.0 - off) + effectiveDur * (1.0 - off);
    if (dayOverlapNeed > daySpan && daySpan > 0)
        effectiveDur = Math.min(effectiveDur, daySpan / (2.0 * (1.0 - off) || 1.0));
    let nightOverlapNeed = effectiveDur * off + effectiveDur * off;
    if (nightOverlapNeed > nightSpan && nightSpan > 0)
        effectiveDur = Math.min(effectiveDur, nightSpan / (2.0 * off || 1.0));

    let sunriseStart = sr - effectiveDur * off;
    let sunriseEnd = sr + effectiveDur * (1.0 - off);
    let sunsetStart = ss - effectiveDur * (1.0 - off);
    let sunsetEnd = ss + effectiveDur * off;

    return {
        sunriseHour: sr,
        sunsetHour: ss,
        durationHours: effectiveDur,
        offset: off,
        sunriseStart: sunriseStart,
        sunriseEnd: sunriseEnd,
        sunsetStart: sunsetStart,
        sunsetEnd: sunsetEnd
    };
};

var _intervalProgress = function(hour, start, end) {
    let span = end - start;
    if (span <= 1e-6)
        return null;
    for (let shift = -24; shift <= 24; shift += 24) {
        let h = hour + shift;
        if (h >= start && h <= end)
            return clamp((h - start) / span, 0, 1);
    }
    return null;
};

var _isInInterval = function(hour, start, end) {
    if (end <= start)
        return false;
    for (let shift = -24; shift <= 24; shift += 24) {
        let h = hour + shift;
        if (h >= start && h < end)
            return true;
    }
    return false;
};

var resolveScheduleTimes = function(config, date) {
    let cfg = config || {};
    if (cfg.scheduleMode === 'manual') {
        return {
            sunriseHour: parseTimeString(cfg.manualSunrise, 7.0),
            sunsetHour: parseTimeString(cfg.manualSunset, 20.0),
            polarDay: false,
            polarNight: false
        };
    }
    let lat = typeof cfg.latitude === 'number' ? cfg.latitude : 41.90;
    let lon = typeof cfg.longitude === 'number' ? cfg.longitude : 12.48;
    return calculateSolarTimes(date || new Date(), lat, lon);
};

var _syntheticElevation = function(hour, solar) {
    let sr = wrap24(solar.sunriseHour);
    let ss = wrap24(solar.sunsetHour);
    let daySpan = wrap24(ss - sr);
    if (daySpan <= 0.01)
        return { elevDeg: -25.0, maxElevDeg: 45.0 };
    if (daySpan >= 23.99)
        return { elevDeg: 45.0, maxElevDeg: 45.0 };
    let sinceSr = wrap24(hour - sr);
    if (sinceSr <= daySpan) {
        let frac = sinceSr / daySpan;
        return { elevDeg: 45.0 * Math.sin(Math.PI * frac), maxElevDeg: 45.0 };
    }
    let nightSpan = 24.0 - daySpan;
    let sinceSs = wrap24(hour - ss);
    let frac = sinceSs / nightSpan;
    return { elevDeg: -25.0 * Math.sin(Math.PI * frac), maxElevDeg: 45.0 };
};

var _evaluateContinuousSolar = function(h, cfg, date, solar, dayTemp, dayBright, nightTemp, nightBright) {
    let lat = typeof cfg.latitude === 'number' ? cfg.latitude : 41.90;
    let lon = typeof cfg.longitude === 'number' ? cfg.longitude : 12.48;
    let isManual = cfg.scheduleMode === 'manual';

    let elevAt = (hh) => isManual
        ? _syntheticElevation(hh, solar)
        : calculateSolarElevation(hh, date, lat, lon);

    let cur = elevAt(h);
    let prev = elevAt(h - 0.05);
    let next = elevAt(h + 0.05);

    let spread = clamp(cfg.solarCurveSpread !== undefined ? Number(cfg.solarCurveSpread) : 60, 0, 100) / 100.0;
    let seasonal = Boolean(cfg.solarSeasonalAdapt);

    let lowElev = -6.0 - 6.0 * spread;
    let refPeak = seasonal ? 60.0 : Math.max(12.0, cur.maxElevDeg);
    let highElev = 4.0 + (Math.max(12.0, refPeak) - 4.0) * spread;
    let span = Math.max(1.0, highElev - lowElev);

    let raw = clamp((cur.elevDeg - lowElev) / span, 0.0, 1.0);
    let nightFactor = 1.0 - smoothstep(raw);

    let phase = 'day';
    if (cur.elevDeg >= 6.0 || nightFactor <= 0.12)
        phase = 'day';
    else if (cur.elevDeg <= lowElev || nightFactor >= 0.95)
        phase = 'night';
    else if (next.elevDeg >= prev.elevDeg)
        phase = 'transition-sunrise';
    else
        phase = 'transition-sunset';

    let temperature = dayTemp + (nightTemp - dayTemp) * nightFactor;
    let brightness = dayBright + (nightBright - dayBright) * nightFactor;

    return {
        nightFactor: nightFactor,
        phase: phase,
        temperature: Math.round(clamp(temperature, MIN_TEMP, MAX_TEMP)),
        brightness: Math.round(clamp(brightness, MIN_BRIGHTNESS, MAX_BRIGHTNESS)),
        sunriseHour: solar.sunriseHour,
        sunsetHour: solar.sunsetHour,
        windows: null,
        solarElevationDeg: cur.elevDeg
    };
};

var normalizeKeyframes = function(rawList, fallbackDayTemp, fallbackDayBright, fallbackNightTemp, fallbackNightBright) {
    let dayT = clamp(fallbackDayTemp !== undefined ? Number(fallbackDayTemp) : NEUTRAL_TEMP, MIN_TEMP, MAX_TEMP);
    let dayB = clamp(fallbackDayBright !== undefined ? Number(fallbackDayBright) : NEUTRAL_BRIGHTNESS, MIN_BRIGHTNESS, MAX_BRIGHTNESS);
    let nightT = clamp(fallbackNightTemp !== undefined ? Number(fallbackNightTemp) : 3400, MIN_TEMP, MAX_TEMP);
    let nightB = clamp(fallbackNightBright !== undefined ? Number(fallbackNightBright) : 85, MIN_BRIGHTNESS, MAX_BRIGHTNESS);

    let parsed = [];
    if (Array.isArray(rawList)) {
        for (let i = 0; i < rawList.length; i++) {
            let item = rawList[i];
            if (!item || typeof item !== 'object')
                continue;
            let hour = parseTimeString(item.time, null);
            if (hour === null || typeof hour !== 'number' || isNaN(hour))
                continue;
            let temp = Number(item.temp);
            let bright = Number(item.bright);
            parsed.push({
                rawIndex: i,
                hour: wrap24(hour),
                time: formatHour(hour),
                temp: Math.round(clamp(isNaN(temp) ? NEUTRAL_TEMP : temp, MIN_TEMP, MAX_TEMP)),
                bright: Math.round(clamp(isNaN(bright) ? NEUTRAL_BRIGHTNESS : bright, MIN_BRIGHTNESS, MAX_BRIGHTNESS))
            });
        }
    }

    parsed.sort((a, b) => a.hour - b.hour || a.rawIndex - b.rawIndex);

    // Deduplicate points closer than 1 minute, keeping the later entry
    let deduped = [];
    for (let i = 0; i < parsed.length; i++) {
        let pt = parsed[i];
        if (deduped.length > 0 && Math.abs(pt.hour - deduped[deduped.length - 1].hour) < (1.0 / 60.0)) {
            deduped[deduped.length - 1] = pt;
        } else {
            deduped.push(pt);
        }
    }
    // Check wrap-around duplicate between last and first point
    if (deduped.length >= 2) {
        let wrapGap = (deduped[0].hour + 24.0) - deduped[deduped.length - 1].hour;
        if (wrapGap < (1.0 / 60.0))
            deduped.shift();
    }

    if (deduped.length < 2) {
        return [
            { rawIndex: -1, hour: 7.0, time: '07:00', temp: Math.round(dayT), bright: Math.round(dayB) },
            { rawIndex: -1, hour: 20.0, time: '20:00', temp: Math.round(nightT), bright: Math.round(nightB) }
        ];
    }

    return deduped;
};

var _findPeriodicInterval = function(pts, hour) {
    let n = pts.length;
    let h = wrap24(hour);
    if (h < pts[0].hour)
        h += 24.0;
    for (let k = 0; k < n; k++) {
        let x0 = pts[k].hour;
        let x1 = (k < n - 1) ? pts[k + 1].hour : (pts[0].hour + 24.0);
        if (h >= x0 && h <= x1) {
            return { k: k, x0: x0, x1: x1, span: Math.max(1e-6, x1 - x0), evalH: h };
        }
    }
    let last = n - 1;
    let x0 = pts[last].hour;
    let x1 = pts[0].hour + 24.0;
    return { k: last, x0: x0, x1: x1, span: Math.max(1e-6, x1 - x0), evalH: h };
};

var _evalPeriodicPolygon = function(pts, prop, hour) {
    let n = pts.length;
    let iv = _findPeriodicInterval(pts, hour);
    let y0 = pts[iv.k][prop];
    let y1 = pts[(iv.k + 1) % n][prop];
    let t = clamp((iv.evalH - iv.x0) / iv.span, 0.0, 1.0);
    return y0 + (y1 - y0) * t;
};

var _evalPeriodicMonotoneSpline = function(pts, prop, hour) {
    let n = pts.length;
    let spans = new Array(n);
    let slopes = new Array(n);
    let minY = pts[0][prop];
    let maxY = pts[0][prop];

    for (let k = 0; k < n; k++) {
        let yk = pts[k][prop];
        let yNext = pts[(k + 1) % n][prop];
        if (yk < minY) minY = yk;
        if (yk > maxY) maxY = yk;
        let hk = (k < n - 1) ? (pts[k + 1].hour - pts[k].hour) : (pts[0].hour + 24.0 - pts[n - 1].hour);
        spans[k] = Math.max(1e-6, hk);
        slopes[k] = (yNext - yk) / spans[k];
    }

    // Periodic Fritsch–Butland weighted harmonic tangents (zero at extrema / flat segments)
    let tangents = new Array(n);
    for (let i = 0; i < n; i++) {
        let prev = (i - 1 + n) % n;
        let d0 = slopes[prev];
        let d1 = slopes[i];
        if (d0 * d1 <= 0.0 || Math.abs(d0) < 1e-12 || Math.abs(d1) < 1e-12) {
            tangents[i] = 0.0;
        } else {
            let w1 = 2.0 * spans[i] + spans[prev];
            let w2 = spans[i] + 2.0 * spans[prev];
            tangents[i] = (w1 + w2) / (w1 / d0 + w2 / d1);
        }
    }

    // Fritsch–Carlson monotonicity clamp: alpha^2 + beta^2 <= 9
    for (let k = 0; k < n; k++) {
        let dk = slopes[k];
        let nextIdx = (k + 1) % n;
        if (Math.abs(dk) < 1e-9) {
            tangents[k] = 0.0;
            tangents[nextIdx] = 0.0;
        } else {
            let alpha = tangents[k] / dk;
            let beta = tangents[nextIdx] / dk;
            let sq = alpha * alpha + beta * beta;
            if (sq > 9.0) {
                let tau = 3.0 / Math.sqrt(sq);
                tangents[k] = tau * alpha * dk;
                tangents[nextIdx] = tau * beta * dk;
            }
        }
    }

    let iv = _findPeriodicInterval(pts, hour);
    let nextIdx = (iv.k + 1) % n;
    let t = clamp((iv.evalH - iv.x0) / iv.span, 0.0, 1.0);
    let t2 = t * t;
    let t3 = t2 * t;
    let h00 = 2.0 * t3 - 3.0 * t2 + 1.0;
    let h10 = t3 - 2.0 * t2 + t;
    let h01 = -2.0 * t3 + 3.0 * t2;
    let h11 = t3 - t2;

    let val = h00 * pts[iv.k][prop] +
        h10 * iv.span * tangents[iv.k] +
        h01 * pts[nextIdx][prop] +
        h11 * iv.span * tangents[nextIdx];
    return clamp(val, minY, maxY);
};

var _evaluateCustomCurve = function(h, cfg, solar, isSpline, dayTemp, dayBright, nightTemp, nightBright) {
    let pts = normalizeKeyframes(cfg.curveKeyframes, dayTemp, dayBright, nightTemp, nightBright);
    let evalFn = isSpline ? _evalPeriodicMonotoneSpline : _evalPeriodicPolygon;

    let temperature = evalFn(pts, 'temp', h);
    let brightness = evalFn(pts, 'bright', h);

    let minT = pts[0].temp;
    let maxT = pts[0].temp;
    let minB = pts[0].bright;
    let maxB = pts[0].bright;
    for (let i = 1; i < pts.length; i++) {
        if (pts[i].temp < minT) minT = pts[i].temp;
        if (pts[i].temp > maxT) maxT = pts[i].temp;
        if (pts[i].bright < minB) minB = pts[i].bright;
        if (pts[i].bright > maxB) maxB = pts[i].bright;
    }

    let hasTempRange = (maxT - minT) >= 200;
    let hasBrightRange = (maxB - minB) >= 5;
    let computeNF = (tVal, bVal) => {
        let tempNF = hasTempRange
            ? clamp((maxT - tVal) / (maxT - minT), 0.0, 1.0)
            : clamp((NEUTRAL_TEMP - tVal) / (NEUTRAL_TEMP - MIN_TEMP), 0.0, 1.0);
        let brightNF = hasBrightRange
            ? clamp((maxB - bVal) / (maxB - minB), 0.0, 1.0)
            : clamp((NEUTRAL_BRIGHTNESS - bVal) / (NEUTRAL_BRIGHTNESS - MIN_BRIGHTNESS), 0.0, 1.0);
        if (hasTempRange && hasBrightRange)
            return Math.max(tempNF, brightNF);
        if (hasTempRange)
            return tempNF;
        if (hasBrightRange)
            return brightNF;
        return Math.max(tempNF, brightNF);
    };

    let nightFactor = computeNF(temperature, brightness);

    let phase = 'day';
    if (nightFactor <= 0.25) {
        phase = 'day';
    } else if (nightFactor >= 0.75) {
        phase = 'night';
    } else {
        let prevNF = computeNF(evalFn(pts, 'temp', h - 0.05), evalFn(pts, 'bright', h - 0.05));
        let nextNF = computeNF(evalFn(pts, 'temp', h + 0.05), evalFn(pts, 'bright', h + 0.05));
        phase = (nextNF >= prevNF) ? 'transition-sunset' : 'transition-sunrise';
    }

    return {
        nightFactor: nightFactor,
        phase: phase,
        temperature: Math.round(clamp(temperature, MIN_TEMP, MAX_TEMP)),
        brightness: Math.round(clamp(brightness, MIN_BRIGHTNESS, MAX_BRIGHTNESS)),
        sunriseHour: solar.sunriseHour,
        sunsetHour: solar.sunsetHour,
        windows: null,
        keyframes: pts
    };
};

var evaluateCycleAtHour = function(hour, config, date) {
    let cfg = config || {};
    let dayTemp = clamp(cfg.dayTemperature !== undefined ? cfg.dayTemperature : NEUTRAL_TEMP, MIN_TEMP, MAX_TEMP);
    let dayBright = clamp(cfg.dayBrightness !== undefined ? cfg.dayBrightness : NEUTRAL_BRIGHTNESS, MIN_BRIGHTNESS, MAX_BRIGHTNESS);
    let nightTemp = clamp(cfg.nightTemperature !== undefined ? cfg.nightTemperature : 3400, MIN_TEMP, MAX_TEMP);
    let nightBright = clamp(cfg.nightBrightness !== undefined ? cfg.nightBrightness : 85, MIN_BRIGHTNESS, MAX_BRIGHTNESS);

    let evalDate = date || new Date();
    let solar = resolveScheduleTimes(cfg, evalDate);
    let h = wrap24(hour);
    let curveMode = cfg.curveMode || 'trapezoid';

    if (curveMode === 'custom-polygon')
        return _evaluateCustomCurve(h, cfg, solar, false, dayTemp, dayBright, nightTemp, nightBright);
    if (curveMode === 'custom-spline')
        return _evaluateCustomCurve(h, cfg, solar, true, dayTemp, dayBright, nightTemp, nightBright);

    if (solar.polarDay) {
        return {
            nightFactor: 0.0,
            phase: 'day',
            temperature: Math.round(dayTemp),
            brightness: Math.round(dayBright),
            sunriseHour: solar.sunriseHour,
            sunsetHour: solar.sunsetHour,
            windows: null
        };
    }
    if (solar.polarNight) {
        return {
            nightFactor: 1.0,
            phase: 'night',
            temperature: Math.round(nightTemp),
            brightness: Math.round(nightBright),
            sunriseHour: solar.sunriseHour,
            sunsetHour: solar.sunsetHour,
            windows: null
        };
    }

    if (curveMode === 'solar-continuous')
        return _evaluateContinuousSolar(h, cfg, evalDate, solar, dayTemp, dayBright, nightTemp, nightBright);

    let durationMin = cfg.transitionDuration !== undefined ? cfg.transitionDuration : 40;
    let offsetPct = cfg.transitionOffset !== undefined ? cfg.transitionOffset : 0;
    let windows = computeTransitionWindows(solar.sunriseHour, solar.sunsetHour, durationMin, offsetPct);

    let nightFactor = 0.0;
    let phase = 'day';

    let srProgress = _intervalProgress(h, windows.sunriseStart, windows.sunriseEnd);
    let ssProgress = _intervalProgress(h, windows.sunsetStart, windows.sunsetEnd);

    if (ssProgress !== null) {
        nightFactor = smoothstep(ssProgress);
        phase = 'transition-sunset';
    } else if (srProgress !== null) {
        nightFactor = 1.0 - smoothstep(srProgress);
        phase = 'transition-sunrise';
    } else {
        // Compute day gap between sunriseEnd and sunsetStart (normalized forward)
        let dayStart = windows.sunriseEnd;
        let dayEnd = windows.sunsetStart;
        if (dayEnd <= dayStart)
            dayEnd += 24.0;
        if (_isInInterval(h, dayStart, dayEnd)) {
            nightFactor = 0.0;
            phase = 'day';
        } else {
            nightFactor = 1.0;
            phase = 'night';
        }
    }

    let temperature = dayTemp + (nightTemp - dayTemp) * nightFactor;
    let brightness = dayBright + (nightBright - dayBright) * nightFactor;

    return {
        nightFactor: nightFactor,
        phase: phase,
        temperature: Math.round(clamp(temperature, MIN_TEMP, MAX_TEMP)),
        brightness: Math.round(clamp(brightness, MIN_BRIGHTNESS, MAX_BRIGHTNESS)),
        sunriseHour: solar.sunriseHour,
        sunsetHour: solar.sunsetHour,
        windows: windows
    };
};

var formatCountdown = function(minutes) {
    let total = Math.max(0, Math.round(minutes));
    if (total < 1)
        return '< 1m';
    let h = Math.floor(total / 60);
    let m = total % 60;
    if (h === 0)
        return `${m}m`;
    if (m === 0)
        return `${h}h`;
    return `${h}h ${m}m`;
};

var _findNextKeyframe = function(pts, nowHour) {
    let eps = 1.0 / 3600.0;
    for (let i = 0; i < pts.length; i++) {
        if (pts[i].hour > nowHour + eps)
            return { pt: pts[i], dayOffset: 0 };
    }
    return { pt: pts[0], dayOffset: 1 };
};

var computePhaseCountdown = function(nowDate, config) {
    let now = nowDate instanceof Date ? nowDate : new Date();
    let nowHour = now.getHours() + now.getMinutes() / 60.0 + now.getSeconds() / 3600.0;
    let cfg = config || {};
    let curveMode = cfg.curveMode || 'trapezoid';
    let state = evaluateCycleAtHour(nowHour, cfg, now);

    if (curveMode === 'custom-polygon' || curveMode === 'custom-spline') {
        let pts = state.keyframes || normalizeKeyframes(cfg.curveKeyframes, cfg.dayTemperature, cfg.dayBrightness, cfg.nightTemperature, cfg.nightBrightness);
        let next = _findNextKeyframe(pts, nowHour);
        let deltaHours = wrap24(next.pt.hour - nowHour);
        if (deltaHours > 23.98)
            deltaHours = 0;
        return {
            targetPhase: 'keyframe',
            minutesLeft: deltaHours * 60.0,
            boundaryHour: wrap24(next.pt.hour),
            nextTemp: next.pt.temp
        };
    }

    if (curveMode === 'solar-continuous') {
        let solar = resolveScheduleTimes(cfg, now);
        if (solar.polarDay || solar.polarNight) {
            return {
                targetPhase: state.phase === 'day' ? 'day' : 'night',
                minutesLeft: 0,
                boundaryHour: nowHour
            };
        }
        let dSr = wrap24(solar.sunriseHour - nowHour);
        let dSs = wrap24(solar.sunsetHour - nowHour);
        let targetPhase = (dSr <= dSs) ? 'sunrise' : 'sunset';
        let targetHour = (dSr <= dSs) ? solar.sunriseHour : solar.sunsetHour;
        let deltaHours = Math.min(dSr, dSs);
        if (deltaHours > 23.98)
            deltaHours = 0;
        return {
            targetPhase: targetPhase,
            minutesLeft: deltaHours * 60.0,
            boundaryHour: wrap24(targetHour)
        };
    }

    if (!state.windows) {
        return {
            targetPhase: state.phase === 'day' ? 'day' : 'night',
            minutesLeft: 0,
            boundaryHour: nowHour
        };
    }

    let w = state.windows;
    let targetPhase = 'sunset';
    let targetHour = w.sunsetStart;

    if (state.phase === 'day') {
        targetPhase = 'sunset';
        targetHour = w.sunsetStart;
    } else if (state.phase === 'transition-sunset') {
        targetPhase = 'night';
        targetHour = w.sunsetEnd;
    } else if (state.phase === 'night') {
        targetPhase = 'sunrise';
        targetHour = w.sunriseStart;
    } else {
        targetPhase = 'day';
        targetHour = w.sunriseEnd;
    }

    let deltaHours = wrap24(targetHour - nowHour);
    // Avoid showing 24h00m right on the boundary due to rounding
    if (deltaHours > 23.98)
        deltaHours = 0;

    return {
        targetPhase: targetPhase,
        minutesLeft: deltaHours * 60.0,
        boundaryHour: wrap24(targetHour)
    };
};

var computeNextTransitionDate = function(nowDate, config) {
    let now = nowDate instanceof Date ? nowDate : new Date();
    let nowHour = now.getHours() + now.getMinutes() / 60.0 + now.getSeconds() / 3600.0;
    let cfg = config || {};
    let curveMode = cfg.curveMode || 'trapezoid';
    let state = evaluateCycleAtHour(nowHour, cfg, now);

    if (curveMode === 'custom-polygon' || curveMode === 'custom-spline') {
        let pts = state.keyframes || normalizeKeyframes(cfg.curveKeyframes, cfg.dayTemperature, cfg.dayBrightness, cfg.nightTemperature, cfg.nightBrightness);
        for (let dayOffset = 0; dayOffset <= 1; dayOffset++) {
            for (let i = 0; i < pts.length; i++) {
                let candidate = localDateAtHour(now, dayOffset, pts[i].hour);
                if (candidate.getTime() > now.getTime() + 60000)
                    return candidate;
            }
        }
        return new Date(now.getTime() + 12 * 3600000);
    }

    // If we are in night or evening transition, target the next sunrise transition start.
    // Otherwise target the next sunset transition start.
    let targetIsSunrise = (state.phase === 'night' || state.phase === 'transition-sunset');

    for (let dayOffset = 0; dayOffset <= 2; dayOffset++) {
        let dayDate = new Date(now.getFullYear(), now.getMonth(), now.getDate() + dayOffset, 0, 0, 0, 0);
        let solar = resolveScheduleTimes(cfg, dayDate);
        if (solar.polarDay || solar.polarNight)
            continue;
        let boundaryHour = targetIsSunrise ? solar.sunriseHour : solar.sunsetHour;
        if (curveMode !== 'solar-continuous') {
            let durMin = cfg.transitionDuration !== undefined ? cfg.transitionDuration : 40;
            let offPct = cfg.transitionOffset !== undefined ? cfg.transitionOffset : 0;
            let w = computeTransitionWindows(solar.sunriseHour, solar.sunsetHour, durMin, offPct);
            boundaryHour = targetIsSunrise ? w.sunriseStart : w.sunsetStart;
        }
        let candidate = localDateAtHour(now, dayOffset, boundaryHour);
        if (candidate.getTime() > now.getTime() + 60000) {
            return candidate;
        }
    }
    // Fallback (e.g. polar regions): 12 hours from now
    return new Date(now.getTime() + 12 * 3600000);
};

// Raw Tanner Helland blackbody RGB in [0, 255].
var _rawKelvinRgb = function(kelvin) {
    let temp = clamp(kelvin, 1000, 40000) / 100.0;
    let r, g, b;

    if (temp <= 66.0) {
        r = 255.0;
        g = 99.4708025861 * Math.log(temp) - 161.1195681661;
        if (temp <= 19.0) {
            b = 0.0;
        } else {
            b = 138.5177312231 * Math.log(temp - 10.0) - 305.0447927307;
        }
    } else {
        r = 329.698727446 * Math.pow(temp - 60.0, -0.1332047592);
        g = 288.1221695283 * Math.pow(temp - 60.0, -0.0755148492);
        b = 255.0;
    }

    return [
        clamp(r, 0.0, 255.0),
        clamp(g, 0.0, 255.0),
        clamp(b, 0.0, 255.0)
    ];
};

var _REF_6500 = _rawKelvinRgb(6500);

// Returns normalized [r, g, b] multipliers in [0, 1] with exact [1, 1, 1] at 6500K.
var kelvinToRgbMultipliers = function(kelvin) {
    let k = clamp(kelvin, MIN_TEMP, MAX_TEMP);
    let raw = _rawKelvinRgb(k);
    return [
        clamp(raw[0] / _REF_6500[0], 0.0, 1.0),
        clamp(raw[1] / _REF_6500[1], 0.0, 1.0),
        clamp(raw[2] / _REF_6500[2], 0.0, 1.0)
    ];
};

var computeSubZeroSplit = function(targetBrightPct, hwFloorPct) {
    let floor = clamp(Number(hwFloorPct) || 20, 10, 50);
    let target = clamp(Number(targetBrightPct) || 100, 10, 100);
    if (target >= floor) {
        return {
            hwPercent: Math.round(target),
            gammaPercent: 100
        };
    }
    return {
        hwPercent: Math.round(floor),
        gammaPercent: Math.round(clamp((target / floor) * 100.0, 20, 100))
    };
};

var buildGammaLut = function(size, temperatureK, brightnessPercent, modeOrDarkroomMix) {
    let n = Math.max(2, size || 256);
    let rgb = kelvinToRgbMultipliers(temperatureK);
    let bright = clamp(brightnessPercent, 10, MAX_BRIGHTNESS) / 100.0;
    let dm = 0.0;
    if (modeOrDarkroomMix === 'darkroom')
        dm = 1.0;
    else if (typeof modeOrDarkroomMix === 'number')
        dm = clamp(modeOrDarkroomMix, 0.0, 1.0);

    let rm = (rgb[0] * (1.0 - dm) + 1.0 * dm) * bright;
    let gm = rgb[1] * (1.0 - dm) * bright;
    let bm = rgb[2] * (1.0 - dm) * bright;

    let red = new Array(n);
    let green = new Array(n);
    let blue = new Array(n);
    let denom = n - 1;

    for (let i = 0; i < n; i++) {
        let base = (i / denom) * 65535.0;
        red[i] = Math.round(clamp(base * rm, 0, 65535));
        green[i] = Math.round(clamp(base * gm, 0, 65535));
        blue[i] = Math.round(clamp(base * bm, 0, 65535));
    }

    return { red: red, green: green, blue: blue };
};
