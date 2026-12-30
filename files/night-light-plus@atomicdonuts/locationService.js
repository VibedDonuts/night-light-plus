// -*- mode: js; js-indent-level: 4; indent-tabs-mode: nil -*-
// Asynchronous HTTPS IP geolocation service using Soup 3.0.
// Never uses synchronous calls so Cinnamon's mainloop stays responsive.

const Gio = imports.gi.Gio;
const GLib = imports.gi.GLib;
try { imports.gi.versions.Soup = '3.0'; } catch (e) { /* already loaded */ }
const Soup = imports.gi.Soup;

var ENDPOINTS = [
    {
        url: 'https://ipwho.is/',
        parse: (data) => {
            if (!data || data.success === false)
                return null;
            let lat = Number(data.latitude);
            let lon = Number(data.longitude);
            if (!isFinite(lat) || !isFinite(lon))
                return null;
            return {
                lat: lat,
                lon: lon,
                city: typeof data.city === 'string' ? data.city.trim() : '',
                country: typeof data.country === 'string' ? data.country.trim() : ''
            };
        }
    },
    {
        url: 'https://get.geojs.io/v1/ip/geo.json',
        parse: (data) => {
            if (!data)
                return null;
            let lat = parseFloat(data.latitude);
            let lon = parseFloat(data.longitude);
            if (!isFinite(lat) || !isFinite(lon))
                return null;
            return {
                lat: lat,
                lon: lon,
                city: typeof data.city === 'string' ? data.city.trim() : '',
                country: typeof data.country === 'string' ? data.country.trim() : ''
            };
        }
    }
];

function _round2(n) {
    return Math.round(n * 100) / 100;
}

function _clamp(n, min, max) {
    if (n < min)
        return min;
    if (n > max)
        return max;
    return n;
}

var LocationService = class LocationService {
    constructor() {
        this._session = null;
        this._cancellable = null;
        this._inFlight = false;
        this._destroyed = false;
    }

    _ensureSession() {
        if (!this._session) {
            this._session = new Soup.Session({ timeout: 8 });
            this._session.set_user_agent('NightLightPlus-CinnamonApplet/1.0');
        }
        return this._session;
    }

    detect(callback) {
        if (this._destroyed)
            return;
        if (this._inFlight) {
            if (typeof callback === 'function')
                callback(new Error('Location lookup already in progress'), null);
            return;
        }

        this._inFlight = true;
        this._cancellable = new Gio.Cancellable();
        this._tryEndpoint(0, callback);
    }

    _tryEndpoint(index, callback) {
        if (this._destroyed) {
            this._inFlight = false;
            return;
        }
        if (index >= ENDPOINTS.length) {
            this._inFlight = false;
            this._cancellable = null;
            if (typeof callback === 'function')
                callback(new Error('All geolocation endpoints failed'), null);
            return;
        }

        let endpoint = ENDPOINTS[index];
        let msg = null;
        let session = null;
        try {
            session = this._ensureSession();
            msg = Soup.Message.new('GET', endpoint.url);
            if (!msg)
                throw new Error('Could not build request message');
        } catch (e) {
            this._tryEndpoint(index + 1, callback);
            return;
        }

        if (typeof session.send_and_read_async !== 'function') {
            this._inFlight = false;
            this._cancellable = null;
            if (typeof callback === 'function')
                callback(new Error('libsoup 3 required'), null);
            return;
        }

        let cancellable = this._cancellable;
        try {
            session.send_and_read_async(
                msg,
                GLib.PRIORITY_DEFAULT,
                cancellable,
                (sess, res) => {
                    if (this._destroyed) {
                        this._inFlight = false;
                        return;
                    }
                    let bytes = null;
                    try {
                        bytes = sess.send_and_read_finish(res);
                    } catch (e) {
                        if (e && e.matches && e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED)) {
                            this._inFlight = false;
                            return;
                        }
                        this._tryEndpoint(index + 1, callback);
                        return;
                    }

                    let status = msg.get_status();
                    if (status < 200 || status >= 300 || !bytes) {
                        this._tryEndpoint(index + 1, callback);
                        return;
                    }

                    let parsed = null;
                    try {
                        let raw = bytes.get_data();
                        let text = new TextDecoder('utf-8').decode(raw);
                        let json = JSON.parse(text);
                        parsed = endpoint.parse(json);
                    } catch (e) {
                        parsed = null;
                    }

                    if (!parsed || Math.abs(parsed.lat) > 90 || Math.abs(parsed.lon) > 180) {
                        this._tryEndpoint(index + 1, callback);
                        return;
                    }

                    this._inFlight = false;
                    this._cancellable = null;
                    if (typeof callback === 'function') {
                        callback(null, {
                            lat: _round2(_clamp(parsed.lat, -89.0, 89.0)),
                            lon: _round2(_clamp(parsed.lon, -180.0, 180.0)),
                            city: parsed.city,
                            country: parsed.country
                        });
                    }
                }
            );
        } catch (e) {
            this._tryEndpoint(index + 1, callback);
        }
    }

    cancel() {
        if (this._cancellable) {
            try {
                this._cancellable.cancel();
            } catch (e) {
                // ignore
            }
            this._cancellable = null;
        }
        this._inFlight = false;
    }

    destroy() {
        if (this._destroyed)
            return;
        this._destroyed = true;
        this.cancel();
        if (this._session) {
            try {
                this._session.abort();
            } catch (e) {
                // ignore
            }
            this._session = null;
        }
    }
};
