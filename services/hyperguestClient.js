'use strict';

// HyperGuest demand API (search 2.0, pre-book 2.1, booking 2.0, static content).
//
// Endpoint shapes (Hub documentation, confirmed against the development API on 2026-12-03):
//   GET  search-api.hyperguest.io/2.0/?checkIn&nights&guests&hotelIds&customerNationality&currency
//   POST book-api.hyperguest.com/2.1/booking/pre-book   { search: { dates, propertyId }, rooms: [{ roomId, ratePlanId, pax, expectedPrice }] }
//        (2.1 rejects search.pax; same price = room as is, lower = new price + priceChange, higher/unavailable = error)
//   POST book-api.hyperguest.com/2.0/booking/create     { dates, propertyId, leadGuest, reference, rooms, paymentDetails }
//   POST book-api.hyperguest.com/2.0/booking/cancel     { bookingId, reason (required, max 256), simulation }
//   POST book-api.hyperguest.com/2.0/booking/list       { dates: { startDate, endDate, createdFrom, createdTo }, agencyReference, clientEmail, page, limit <= 100 }
//   GET  hg-static.hyperguest.com/hotels.json and /<propertyId>/property-static.json
//
// Rules from HyperGuest (ticket #2168722):
//   - every request carries Accept-Encoding: gzip, deflate;
//   - a booking may take the full 300 seconds; a timeout is an UNKNOWN outcome,
//     never a failure, and must be settled through the booking list;
//   - the development token may only book the certification property.

const axios = require('axios');
const logger = require('./loggerService');

const SEARCH_BASE_URL = 'https://search-api.hyperguest.io/2.0/';
const BOOK_BASE_URL = 'https://book-api.hyperguest.com/2.0/';
const PRE_BOOK_BASE_URL = 'https://book-api.hyperguest.com/2.1/';
const LIST_PAGE_LIMIT = 100;
const CANCEL_REASON_MAX = 256;
const STATIC_BASE_URL = 'https://hg-static.hyperguest.com/';
const BOOKING_TIMEOUT_MS = 300000;
const DEFAULT_CERTIFICATION_PROPERTY_IDS = Object.freeze(['19912']);

const ENDPOINTS = Object.freeze({
    hotels: { method: 'get', base: STATIC_BASE_URL, path: 'hotels.json', timeoutMs: 120000, maxBytes: 64 * 1024 * 1024 },
    propertyStatic: { method: 'get', base: STATIC_BASE_URL, timeoutMs: 30000, maxBytes: 16 * 1024 * 1024 },
    search: { method: 'get', base: SEARCH_BASE_URL, path: '', timeoutMs: 30000, maxBytes: 16 * 1024 * 1024 },
    preBook: { method: 'post', base: PRE_BOOK_BASE_URL, path: 'booking/pre-book', timeoutMs: 60000, maxBytes: 8 * 1024 * 1024 },
    createBooking: {
        method: 'post', base: BOOK_BASE_URL, path: 'booking/create',
        timeoutMs: BOOKING_TIMEOUT_MS, maxBytes: 8 * 1024 * 1024, outcomeUnknownOnFailure: true
    },
    cancelBooking: { method: 'post', base: BOOK_BASE_URL, path: 'booking/cancel', timeoutMs: 120000, maxBytes: 8 * 1024 * 1024 },
    listBookings: { method: 'post', base: BOOK_BASE_URL, path: 'booking/list', timeoutMs: 60000, maxBytes: 16 * 1024 * 1024 }
});

function fail(code, httpStatus = 503, details = {}) {
    return Object.assign(new Error(code), { code, httpStatus, ...details });
}

function configurationFrom(env = process.env) {
    const token = typeof env.HYPERGUEST_API_TOKEN === 'string' ? env.HYPERGUEST_API_TOKEN : '';
    if (!token || token !== token.trim() || /[\s\u0000-\u001f]/.test(token)) {
        throw fail('hyperguest_token_unavailable');
    }
    const environment = String(env.HYPERGUEST_ENV || 'development').trim().toLowerCase();
    if (!['development', 'live'].includes(environment)) throw fail('hyperguest_environment_invalid');
    // A development token must never book a real property. Unless the environment
    // is explicitly "live", booking calls are limited to the certification list.
    const certificationPropertyIds = String(env.HYPERGUEST_CERTIFICATION_PROPERTY_IDS || '')
        .split(',').map(value => value.trim()).filter(Boolean);
    return {
        token,
        environment,
        allowedBookingPropertyIds: environment === 'live' ? null
            : new Set(certificationPropertyIds.length ? certificationPropertyIds : DEFAULT_CERTIFICATION_PROPERTY_IDS)
    };
}

const CVV_KEY = /^(cvv|cvc|cvv2|securityCode|cardCode)$/i;
const CARD_KEY = /^(number|cardNumber|pan|ccNumber|card)$/i;

// Masks secrets, field by field, in anything that may be written to a log or a
// certification file: the token anywhere, CVVs, and card numbers (last 4 kept).
function maskSecrets(value, { token } = {}) {
    const maskString = text => {
        let masked = token ? text.split(token).join('***TOKEN***') : text;
        masked = masked.replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/g, '$1***TOKEN***');
        // A whole value that looks like a card number (12-19 digits, optional spaces/dashes).
        if (/^\d(?:[ -]?\d){11,18}$/.test(masked)) masked = `****${masked.replace(/\D/g, '').slice(-4)}`;
        return masked;
    };
    const walk = (node, key) => {
        if (node == null) return node;
        if (key && CVV_KEY.test(key)) return '***';
        if (typeof node === 'string') return maskString(node);
        if (typeof node === 'number') {
            return key && CARD_KEY.test(key) && /^\d{12,19}$/.test(String(node)) ? `****${String(node).slice(-4)}` : node;
        }
        if (Array.isArray(node)) return node.map(item => walk(item));
        if (typeof node === 'object') {
            return Object.fromEntries(Object.entries(node).map(([childKey, child]) => [childKey, walk(child, childKey)]));
        }
        return node;
    };
    return walk(value);
}

function propertyIdOf(operation, payload) {
    if (operation === 'createBooking') return payload?.propertyId;
    if (operation === 'preBook') return payload?.search?.propertyId;
    return undefined;
}

function createHyperguestClient({
    http = axios.create({ validateStatus: () => true }),
    env = process.env,
    now = () => Date.now(),
    log = logger,
    onExchange = null
} = {}) {
    async function request(operation, { payload, params, path } = {}) {
        const endpoint = ENDPOINTS[operation];
        if (!endpoint) throw fail('hyperguest_operation_not_supported', 400);
        const config = configurationFrom(env);
        if (endpoint.method === 'post' && (!payload || typeof payload !== 'object' || Array.isArray(payload))) {
            throw fail('hyperguest_invalid_request', 400);
        }
        const bookingPropertyId = propertyIdOf(operation, payload);
        if (bookingPropertyId !== undefined && config.allowedBookingPropertyIds
            && !config.allowedBookingPropertyIds.has(String(bookingPropertyId))) {
            throw fail('hyperguest_development_property_not_allowed', 403);
        }

        const url = `${endpoint.base}${path ?? endpoint.path}`;
        const headers = {
            Authorization: `Bearer ${config.token}`,
            'Accept-Encoding': 'gzip, deflate',
            Accept: 'application/json',
            ...(endpoint.method === 'post' ? { 'Content-Type': 'application/json' } : {})
        };
        const startedAt = now();
        const exchange = {
            operation,
            method: endpoint.method.toUpperCase(),
            url,
            params: params || null,
            requestBody: payload || null,
            startedAt: new Date(startedAt).toISOString()
        };
        const report = extra => {
            const finishedAt = now();
            const entry = { ...exchange, ...extra, finishedAt: new Date(finishedAt).toISOString(), latencyMs: finishedAt - startedAt };
            if (typeof onExchange === 'function') {
                // Recording must not change supplier behaviour, but a step must never
                // vanish from the evidence either: keep a marker if masking fails.
                try { onExchange(maskSecrets(entry, config)); } catch {
                    try { onExchange({ operation, startedAt: entry.startedAt, finishedAt: entry.finishedAt, httpStatus: entry.httpStatus ?? null, recordError: 'masking_failed' }); } catch { /* ignore */ }
                }
            }
            try {
                log.info?.('[hyperguest]', { operation, httpStatus: entry.httpStatus ?? null, latencyMs: entry.latencyMs, error: entry.error?.code || null });
            } catch { /* logging must not change supplier behaviour */ }
        };

        let response;
        try {
            response = await http.request({
                method: endpoint.method,
                url,
                headers,
                ...(params ? { params } : {}),
                ...(endpoint.method === 'post' ? { data: payload } : {}),
                timeout: endpoint.timeoutMs,
                decompress: true,
                maxRedirects: 0,
                maxContentLength: endpoint.maxBytes,
                maxBodyLength: endpoint.maxBytes,
                validateStatus: () => true
            });
        } catch (error) {
            const timedOut = error.code === 'ECONNABORTED' || error.code === 'ETIMEDOUT';
            report({ httpStatus: null, responseBody: null, error: { code: timedOut ? 'timeout' : (error.code || 'request_failed') } });
            throw fail(timedOut ? 'hyperguest_request_timeout' : 'hyperguest_request_unavailable', 502,
                endpoint.outcomeUnknownOnFailure ? { outcomeUnknown: true } : {});
        }

        const data = response.data === undefined || response.data === '' ? null : response.data;
        report({ httpStatus: response.status, responseBody: data });
        const ok = response.status >= 200 && response.status < 300;
        return {
            ok,
            httpStatus: response.status,
            data,
            // A 5xx on create may still have booked the room at the hotel.
            outcomeUnknown: Boolean(endpoint.outcomeUnknownOnFailure && !ok && response.status >= 500),
            error: ok ? null : supplierErrorFrom(data, response.status)
        };
    }

    return {
        hotels: () => request('hotels'),
        propertyStatic: propertyId => {
            const id = String(propertyId ?? '');
            if (!/^\d{1,10}$/.test(id)) throw fail('hyperguest_property_id_invalid', 400);
            return request('propertyStatic', { path: `${id}/property-static.json` });
        },
        search: params => request('search', { params: searchParams(params) }),
        preBook: payload => request('preBook', { payload }),
        createBooking: payload => request('createBooking', { payload }),
        cancelBooking: input => request('cancelBooking', { payload: cancelPayload(input) }),
        listBookings: (filters = {}) => request('listBookings', { payload: listPayload(filters) })
    };
}

// reason is required by HyperGuest ("N/A" when there is none); simulation=true
// returns the penalty without cancelling.
function cancelPayload({ bookingId, reason, simulation = false } = {}) {
    const id = Number(bookingId);
    if (!Number.isSafeInteger(id) || id <= 0) throw fail('hyperguest_booking_id_invalid', 400);
    const text = typeof reason === 'string' ? reason.replace(/[\u0000-\u001f]+/g, ' ').trim() : '';
    return { bookingId: id, reason: (text || 'N/A').slice(0, CANCEL_REASON_MAX), simulation: simulation === true };
}

const LIST_DATE_KEYS = ['startDate', 'endDate', 'createdFrom', 'createdTo'];
function listPayload({ agencyReference, clientEmail, dates, page = 1, limit = LIST_PAGE_LIMIT } = {}) {
    const payload = {
        page: Number.isSafeInteger(Number(page)) && Number(page) > 0 ? Number(page) : 1,
        limit: Math.min(LIST_PAGE_LIMIT, Number.isSafeInteger(Number(limit)) && Number(limit) > 0 ? Number(limit) : LIST_PAGE_LIMIT)
    };
    if (typeof agencyReference === 'string' && agencyReference.trim()) payload.agencyReference = agencyReference.trim();
    if (typeof clientEmail === 'string' && clientEmail.trim()) payload.clientEmail = clientEmail.trim();
    const window = {};
    for (const key of LIST_DATE_KEYS) {
        if (typeof dates?.[key] === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(dates[key])) window[key] = dates[key];
    }
    if (Object.keys(window).length) payload.dates = window;
    return payload;
}

function supplierErrorFrom(data, httpStatus) {
    // errorDetails is a list of { field, message }, or one sentence (BN.402 names
    // the real booking rate there).
    const details = Array.isArray(data?.errorDetails) ? data.errorDetails
        : typeof data?.errorDetails === 'string' ? [{ field: null, message: data.errorDetails.slice(0, 1000) }] : [];
    return {
        httpStatus,
        code: data?.errorCode != null ? String(data.errorCode) : null,
        message: typeof data?.error === 'string' ? data.error : null,
        details: details.map(item => ({
            field: typeof item?.field === 'string' ? item.field : null,
            message: typeof item?.message === 'string' ? item.message : null
        }))
    };
}

// Rooms are separated by "." and each room is "adults[-childAge,childAge]".
// Infants are children aged 0-2 (the certification property allows infants up to 3).
function guestsParam(rooms) {
    if (!Array.isArray(rooms) || rooms.length < 1 || rooms.length > 9) throw fail('hyperguest_rooms_invalid', 400);
    return rooms.map(room => {
        const adults = Number(room?.adults);
        if (!Number.isInteger(adults) || adults < 1 || adults > 9) throw fail('hyperguest_adults_invalid', 400);
        const ages = Array.isArray(room?.childrenAges) ? room.childrenAges : [];
        if (ages.length > 6 || ages.some(age => !Number.isInteger(age) || age < 0 || age > 17)) {
            throw fail('hyperguest_children_invalid', 400);
        }
        return ages.length ? `${adults}-${ages.join(',')}` : String(adults);
    }).join('.');
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

function nightsBetween(checkIn, checkOut) {
    if (!ISO_DATE.test(String(checkIn)) || !ISO_DATE.test(String(checkOut))) throw fail('hyperguest_dates_invalid', 400);
    const nights = Math.round((Date.parse(`${checkOut}T00:00:00Z`) - Date.parse(`${checkIn}T00:00:00Z`)) / 86400000);
    if (!Number.isInteger(nights) || nights < 1 || nights > 30) throw fail('hyperguest_dates_invalid', 400);
    return nights;
}

function searchParams({ checkIn, checkOut, rooms, propertyIds, nationality, currency }) {
    const ids = (Array.isArray(propertyIds) ? propertyIds : [propertyIds]).map(String);
    if (!ids.length || ids.some(id => !/^\d{1,10}$/.test(id))) throw fail('hyperguest_property_id_invalid', 400);
    if (!/^[A-Z]{2}$/.test(String(nationality || ''))) throw fail('hyperguest_nationality_invalid', 400);
    if (!/^[A-Z]{3}$/.test(String(currency || ''))) throw fail('hyperguest_currency_invalid', 400);
    return {
        checkIn,
        nights: nightsBetween(checkIn, checkOut),
        guests: guestsParam(rooms),
        hotelIds: ids.join(','),
        customerNationality: nationality,
        currency
    };
}

const defaultClient = createHyperguestClient();

module.exports = {
    PRE_BOOK_BASE_URL,
    cancelPayload,
    listPayload,
    SEARCH_BASE_URL,
    BOOK_BASE_URL,
    STATIC_BASE_URL,
    BOOKING_TIMEOUT_MS,
    ENDPOINTS,
    configurationFrom,
    createHyperguestClient,
    guestsParam,
    maskSecrets,
    nightsBetween,
    searchParams,
    supplierErrorFrom,
    defaultClient
};
