'use strict';

// HyperGuest rooms as rates the website and the app already understand (the
// RateHawk rate shape): room name, meal, the price in the guest's currency,
// taxes and fees (included or payable at the hotel), the cancellation schedule in
// UTC, remarks and room photos. What prebook and book need (room, rate plan,
// HyperGuest price, guests) travels in a signed context, never trusted from the
// browser.
//
//   hotel page  -> rates with book_hash "h-hg1-…" and a signed offer_context
//   prebook     -> one rate with book_hash "p-hg1-…" and a signed prebook_context
//   checkout    -> reads the prebook context (checkoutProcessService)

const crypto = require('node:crypto');
const { defaultClient } = require('./hyperguestClient');
const { normalizeSearchResult, BOARD_LABELS } = require('./hyperguestOffers');
const { createHyperguestBookingService } = require('./hyperguestBookingService');
const { hidFor, roomIdentityFor, hyperguestBarEnforced } = require('./hyperguestCatalog');
const { hyperguestIdentity } = require('./checkoutSuppliers');
const payment = require('./paymentService');

const CONTEXT_TTL_MS = 15 * 60 * 1000;
const SEARCH_CURRENCIES = new Set(['USD', 'AED', 'SAR']);
const HASH_PREFIX = Object.freeze({ hotelpage: 'h-hg1-', prebook: 'p-hg1-' });
const MEALS = Object.freeze({ RO: 'nomeal', SC: 'nomeal', BB: 'breakfast', HB: 'half-board', FB: 'full-board', AI: 'all-inclusive' });
// The earliest any time zone can be (UTC+14): used when a hotel's zone is unknown,
// so a free-cancellation deadline is never shown later than it really is.
const EARLIEST_OFFSET_MS = 14 * 60 * 60 * 1000;

function fail(code, httpStatus = 400) {
    return Object.assign(new Error(code), { code, httpStatus });
}

const isHyperguestHash = value => typeof value === 'string'
    && (value.startsWith(HASH_PREFIX.hotelpage) || value.startsWith(HASH_PREFIX.prebook));

const cents = value => Math.round(Number(value) * 100) / 100;
const decimal = value => cents(value).toFixed(2);

// ---- Signed context -------------------------------------------------------------

function contextKey(env) {
    const key = env.PAYMENT_BOOKING_ENCRYPTION_KEY || '';
    return /^[a-f\d]{64}$/i.test(key) ? Buffer.from(key, 'hex') : null;
}

function issueContext(info, kind, { env = process.env, now = Date.now(), expiresAt = now + CONTEXT_TTL_MS } = {}) {
    const key = contextKey(env), scope = hyperguestIdentity(env);
    if (!key || !scope) throw fail('hyperguest_context_unavailable', 503);
    const body = Buffer.from(JSON.stringify({ version: 1, kind, scope, issued_at: now,
        expires_at: Math.min(expiresAt, now + CONTEXT_TTL_MS), info })).toString('base64url');
    const signature = crypto.createHmac('sha256', key).update(`hyperguest-offer-v1:${body}`).digest('base64url');
    return `${body}.${signature}`;
}

function readContext(token, bookHash, { env = process.env, now = Date.now(), kinds = ['hotelpage', 'prebook'] } = {}) {
    const invalid = () => fail('offer_context_expired_or_changed', 409);
    const key = contextKey(env), scope = hyperguestIdentity(env);
    if (!key || !scope || typeof token !== 'string' || token.length > 131072) throw invalid();
    const parts = token.split('.');
    if (parts.length !== 2 || !parts.every(part => /^[A-Za-z0-9_-]+$/.test(part))) throw invalid();
    const expected = crypto.createHmac('sha256', key).update(`hyperguest-offer-v1:${parts[0]}`).digest();
    const actual = Buffer.from(parts[1], 'base64url');
    if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) throw invalid();
    let payload;
    try { payload = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8')); } catch { throw invalid(); }
    const rate = payload.info?.hotels?.[0]?.rates?.[0];
    if (payload.version !== 1 || !kinds.includes(payload.kind) || payload.scope !== scope
        || !Number.isSafeInteger(payload.issued_at) || !Number.isSafeInteger(payload.expires_at)
        || payload.issued_at > now || payload.expires_at <= now || payload.expires_at - payload.issued_at > CONTEXT_TTL_MS
        || payload.info?.hotels?.length !== 1 || payload.info.hotels[0]?.rates?.length !== 1
        || !bookHash || rate?.book_hash !== bookHash || !bookHash.startsWith(HASH_PREFIX[payload.kind])
        || !payload.info.hyperguest?.rooms?.length) throw invalid();
    return { ...payload.info, context_kind: payload.kind, context_expires_at: payload.expires_at };
}

// ---- Time ---------------------------------------------------------------------------

function zoneOffsetMs(utcMs, timeZone) {
    const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
        timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit'
    }).formatToParts(new Date(utcMs)).map(part => [part.type, part.value]));
    return Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute, +parts.second) - utcMs;
}

// "2027-01-18T00:00" in the hotel's zone -> UTC milliseconds.
function hotelLocalToUtc(local, timeZone) {
    const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(String(local || ''));
    if (!match) return null;
    const wall = Date.UTC(+match[1], +match[2] - 1, +match[3], +match[4], +match[5]);
    try {
        const first = zoneOffsetMs(wall, timeZone);
        const second = zoneOffsetMs(wall - first, timeZone);
        return wall - second;
    } catch {
        return wall - EARLIEST_OFFSET_MS;
    }
}

// ETG's format: UTC without a zone suffix.
const etgTime = ms => new Date(ms).toISOString().slice(0, 19);

// ---- Rates --------------------------------------------------------------------------

function normalizeGuests(guests) {
    if (!Array.isArray(guests) || guests.length < 1 || guests.length > 9) throw fail('invalid_occupancy');
    return guests.map(room => {
        const adults = Number(room?.adults);
        const children = room?.children === undefined ? [] : room.children;
        if (!Number.isInteger(adults) || adults < 1 || adults > 6 || !Array.isArray(children) || children.length > 4
            || children.some(age => !Number.isInteger(age) || age < 0 || age > 17)) throw fail('invalid_occupancy');
        return { adults, childrenAges: [...children] };
    });
}

const samePax = (searched, room) => searched && Number(searched.adults) === room.adults
    && JSON.stringify([...(searched.children || [])].map(Number).sort((a, b) => a - b))
        === JSON.stringify([...room.childrenAges].sort((a, b) => a - b));

const cheapest = offers => [...offers].sort((a, b) => a.display.net - b.display.net)[0] || null;

// One offer per requested room. First the same room and rate plan for every
// room; then, for rooms with different guests, the cheapest room per rate plan.
function combinations(offers, rooms) {
    const perRoom = rooms.map(room => offers.filter(offer => samePax(offer.searchedPax, room)));
    if (perRoom.some(list => !list.length)) return [];
    const keyOf = offer => `${offer.roomId}:${offer.ratePlanId}`;
    const result = [];
    const seen = new Set();
    const add = picks => {
        const key = picks.map(keyOf).join('|');
        if (seen.has(key)) return;
        // Enough rooms of each type for this booking.
        const counts = new Map();
        picks.forEach(offer => counts.set(offer.roomId, (counts.get(offer.roomId) || 0) + 1));
        if (picks.some(offer => offer.availableRooms != null && Number(offer.availableRooms) < counts.get(offer.roomId))) return;
        seen.add(key);
        result.push(picks);
    };
    for (const offer of perRoom[0]) {
        const picks = perRoom.map(list => list.find(item => keyOf(item) === keyOf(offer)));
        if (picks.every(Boolean)) add(picks);
    }
    if (rooms.length > 1) {
        for (const ratePlanId of new Set(perRoom[0].map(offer => String(offer.ratePlanId)))) {
            const picks = perRoom.map(list => cheapest(list.filter(offer => String(offer.ratePlanId) === ratePlanId)));
            if (picks.every(Boolean)) add(picks);
        }
    }
    return result;
}

// One room's penalty windows in the display currency, from the booking onwards.
function roomWindows(offer, timeZone) {
    const roomTotal = cents(offer.display.net);
    if (offer.cancellation.nonRefundable) return [{ start: -Infinity, amount: roomTotal }];
    const windows = [{ start: -Infinity, amount: 0 }];
    for (const item of offer.cancellation.schedule) {
        const start = hotelLocalToUtc(item.fromLocal, timeZone);
        if (start === null) return [{ start: -Infinity, amount: roomTotal }];
        // An unknown penalty type, or a fixed penalty in another currency than the
        // room's price, counts as the whole room price.
        const unknown = item.penaltyAmount == null || (item.currency && item.currency !== offer.prices.currency);
        const amount = unknown ? roomTotal : Math.min(roomTotal, cents(item.penaltyAmount * offer.display.rate));
        windows.push({ start, amount });
    }
    return windows.sort((a, b) => a.start - b.start);
}

function cancellationPenalties(picks, timeZone) {
    const perRoom = picks.map(offer => roomWindows(offer, timeZone));
    const breakpoints = [...new Set(perRoom.flat().map(window => window.start).filter(Number.isFinite))].sort((a, b) => a - b);
    const amountAt = time => cents(perRoom.reduce((total, windows) =>
        total + windows.filter(window => window.start <= time).reduce((last, window) => window, windows[0]).amount, 0));
    const starts = [-Infinity, ...breakpoints];
    const policies = [];
    starts.forEach((start, index) => {
        const amount = amountAt(Number.isFinite(start) ? start : -8.64e15);
        const end = starts[index + 1];
        const previous = policies[policies.length - 1];
        if (previous && previous.amount === amount) { previous.end = end; return; }
        policies.push({ start, end, amount });
    });
    const first = policies[0];
    return {
        free_cancellation_before: first && first.amount === 0 && Number.isFinite(first.end) ? etgTime(first.end) : null,
        policies: policies.map(policy => ({
            start_at: Number.isFinite(policy.start) ? etgTime(policy.start) : null,
            end_at: Number.isFinite(policy.end) ? etgTime(policy.end) : null,
            amount_charge: decimal(policy.amount),
            amount_show: decimal(policy.amount)
        }))
    };
}

function taxData(picks, currency) {
    const totals = new Map();
    for (const offer of picks) {
        const converted = offer.display.currency !== offer.prices.currency;
        for (const item of offer.taxes.items) {
            const amount = converted ? item.searchAmount : item.amount;
            if (amount == null || !item.name) continue;
            const key = `${item.name}|${item.includedInPrice}`;
            const current = totals.get(key) || { name: item.name, amount: 0, currency_code: currency, included_by_supplier: item.includedInPrice };
            current.amount = cents(current.amount + amount);
            totals.set(key, current);
        }
    }
    return [...totals.values()].map(tax => ({ ...tax, amount: decimal(tax.amount) }));
}

function nightly(picks) {
    const nights = Math.max(...picks.map(offer => offer.display.nightlyNet.length));
    if (!Number.isFinite(nights) || nights < 1) return [];
    return Array.from({ length: nights }, (_, index) => decimal(picks.reduce((total, offer) => total + (offer.display.nightlyNet[index] || 0), 0)));
}

function rateHash(kind, selection) {
    const digest = crypto.createHash('sha256').update(JSON.stringify(selection)).digest('base64url').slice(0, 32);
    return `${HASH_PREFIX[kind]}${digest}`;
}

function roomLabel(picks) {
    const names = picks.map(offer => offer.roomName || 'Room');
    const label = new Set(names).size === 1 ? names[0] : names.join(' + ');
    return label.slice(0, 256);
}

function buildRate(picks, { hotel, criteria, currency, enforceBar = false }) {
    const timeZone = hotel?.staticData?.hyperguest?.timezone || 'UTC';
    const rooms = hotel?.staticData?.hyperguest?.rooms || {};
    const board = picks[0].board.code;
    const sameBoard = picks.every(offer => offer.board.code === board);
    const meal = sameBoard ? MEALS[board] || 'nomeal' : 'nomeal';
    const amount = cents(picks.reduce((total, offer) => total + offer.display.net, 0));
    const bar = picks.every(offer => offer.display.bar != null)
        ? cents(picks.reduce((total, offer) => total + offer.display.bar, 0)) : null;
    const sameRoom = picks.every(offer => offer.roomId === picks[0].roomId);
    const selection = picks.map((offer, index) => ({
        adults: criteria.rooms[index].adults,
        childrenAges: criteria.rooms[index].childrenAges,
        selection: offer.supplierSelection
    }));
    const paymentType = {
        type: 'deposit',
        amount: decimal(amount),
        show_amount: decimal(amount),
        currency_code: currency,
        show_currency_code: currency,
        is_need_credit_card_data: false,
        is_need_cvc: false,
        cancellation_penalties: cancellationPenalties(picks, timeZone),
        tax_data: { taxes: taxData(picks, currency) }
    };
    // Rate parity (HYPERGUEST_ENFORCE_BAR): the guest never pays less than BAR.
    // Off by default: as a CUG member we may sell below BAR, so the floor is
    // simply our marked-up price.
    const marked = payment.customerPrice({ payment_options: { payment_types: [paymentType] } }).amount;
    paymentType.customer_price_floor = decimal(enforceBar ? Math.max(marked, bar ?? 0) : marked);
    const bedding = sameRoom ? rooms[String(picks[0].roomId)]?.bedding : '';
    const remarks = [...new Set(picks.flatMap(offer => offer.remarks))];
    return {
        book_hash: rateHash('hotelpage', { propertyId: picks[0].propertyId, criteria, selection }),
        supplier: 'hyperguest',
        room_name: roomLabel(picks),
        room_data_trans: { main_name: roomLabel(picks), ...(bedding ? { bedding_type: bedding } : {}) },
        ...(sameRoom && roomIdentityFor(picks[0].roomId) ? { rg_ext: roomIdentityFor(picks[0].roomId) } : {}),
        meal,
        meal_data: { value: meal, has_breakfast: sameBoard && ['BB', 'HB', 'FB', 'AI'].includes(board), no_child_meal: false },
        board: sameBoard ? { code: board, ...(BOARD_LABELS[board] || {}) } : null,
        payment_options: { payment_types: [paymentType] },
        daily_prices: nightly(picks),
        remarks,
        rate_plans: picks.map(offer => ({ code: offer.ratePlanCode, name: offer.ratePlanName, package_rate: offer.isPackageRate })),
        allotment: Math.min(...picks.map(offer => Number(offer.availableRooms) || 0)) || null,
        _selection: selection
    };
}

function publicHotel(hotel) {
    const content = hotel?.staticData || {};
    return {
        hid: Number(hotel.hid),
        id: `hyperguest-${content.hyperguest?.propertyId}`,
        supplier: 'hyperguest',
        name: content.name || hotel.name,
        address: content.address || hotel.address || '',
        city: content.city || hotel.city || '',
        star_rating: content.star_rating || Number(hotel.stars) || 0,
        latitude: content.latitude,
        longitude: content.longitude,
        images: content.images || [],
        images_ext: content.images_ext || [],
        room_groups: content.room_groups || [],
        requestedLanguage: 'en',
        resolvedLanguage: 'en'
    };
}

function createHyperguestRates({
    client = defaultClient,
    env = process.env,
    bookings = createHyperguestBookingService({ client, env }),
    now = () => Date.now()
} = {}) {
    function criteriaFrom({ checkin, checkout, guests, residency, currency }) {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(String(checkin || '')) || !/^\d{4}-\d{2}-\d{2}$/.test(String(checkout || ''))
            || checkout <= checkin) throw fail('invalid_dates');
        const nationality = String(residency || env.RATEHAWK_RESIDENCY || 'ae').trim().toUpperCase();
        if (!/^[A-Z]{2}$/.test(nationality)) throw fail('invalid_residency');
        return {
            checkin, checkout, nationality,
            currency: SEARCH_CURRENCIES.has(currency) ? currency : 'USD',
            rooms: normalizeGuests(guests),
            guests: guests.map(room => ({ adults: Number(room.adults), children: [...(room.children || [])] }))
        };
    }

    // HyperGuest hotels with their rates, each rate carrying a signed context.
    async function searchHotels(hotelDocs, input) {
        const hotels = (hotelDocs || []).filter(hotel => Number.isSafeInteger(hotel?.staticData?.hyperguest?.propertyId));
        if (!hotels.length) return [];
        const criteria = criteriaFrom(input);
        const byProperty = new Map(hotels.map(hotel => [hotel.staticData.hyperguest.propertyId, hotel]));
        const response = await client.search({
            checkIn: criteria.checkin, checkOut: criteria.checkout, rooms: criteria.rooms,
            propertyIds: [...byProperty.keys()], nationality: criteria.nationality, currency: criteria.currency
        });
        if (!response.ok) throw Object.assign(fail('hyperguest_search_unavailable', 502), { supplier: response.error });
        const enforceBar = hyperguestBarEnforced(env);
        const offers = normalizeSearchResult(response.data, { checkIn: criteria.checkin, currency: criteria.currency, enforceBar })
            // Only rooms priced in a currency we can charge.
            .filter(offer => offer.display.currency === criteria.currency && offer.display.net > 0);
        const original_request_params = { checkin: criteria.checkin, checkout: criteria.checkout, guests: criteria.guests,
            residency: criteria.nationality.toLowerCase(), currency: criteria.currency };
        const result = [];
        for (const [propertyId, hotel] of byProperty) {
            const own = offers.filter(offer => Number(offer.propertyId) === propertyId);
            const rates = combinations(own, criteria.rooms)
                .map(picks => buildRate(picks, { hotel, criteria, currency: criteria.currency, enforceBar }))
                .sort((a, b) => Number(a.payment_options.payment_types[0].customer_price_floor) - Number(b.payment_options.payment_types[0].customer_price_floor));
            if (!rates.length) continue;
            const hid = hidFor(propertyId);
            const signed = rates.map(({ _selection, ...rate }) => ({
                ...rate,
                offer_context: issueContext({
                    original_request_params,
                    hotels: [{ hid, rates: [rate] }],
                    hyperguest: { propertyId, nationality: criteria.nationality, currency: criteria.currency, rooms: _selection }
                }, 'hotelpage', { env, now: now() })
            }));
            result.push({ ...publicHotel(hotel), rates: payment.decorateHotels([{ rates: signed }])[0].rates });
        }
        return result;
    }

    async function hotelPage(hotelDoc, input) {
        const hotels = hotelDoc ? await searchHotels([hotelDoc], input) : [];
        return { success: true, hotels, hotel: hotels[0] || null, rates: hotels[0]?.rates || [] };
    }

    // Prebook the exact rooms again at HyperGuest. A lower price is accepted (the
    // guest still pays the price shown); a higher price or no availability fails.
    async function prebook(hash, token) {
        if (typeof hash !== 'string' || !hash.startsWith(HASH_PREFIX.hotelpage)) throw fail('invalid_offer_context', 409);
        const info = readContext(token, hash, { env, now: now(), kinds: ['hotelpage'] });
        const supplier = info.hyperguest;
        const original = info.original_request_params;
        const pre = await bookings.preBook({ propertyId: supplier.propertyId, checkIn: original.checkin, checkOut: original.checkout,
            rooms: supplier.rooms, nationality: supplier.nationality, currency: supplier.currency });
        if (!pre.ok) {
            const code = String(pre.error?.code || '');
            const status = Number(pre.response?.httpStatus) || 0;
            const temporary = status >= 500 || status === 401 || status === 403 || code === 'BN.506';
            throw Object.assign(fail(temporary ? 'hyperguest_prebook_unavailable' : 'rate_not_found', temporary ? 502 : 409), { supplier: pre.error });
        }
        if (pre.requiresCustomerConfirmation) throw fail('rate_changed', 409);
        const rooms = supplier.rooms.map((room, index) => ({ ...room, selection: { ...room.selection, expectedPrice: pre.rooms[index].expectedPrice } }));
        const { offer_context: ignored, ...source } = info.hotels[0].rates[0];
        const rate = { ...source, book_hash: rateHash('prebook', { hash, rooms, at: now() }) };
        const hotels = [{ hid: info.hotels[0].hid, rates: [rate] }];
        return {
            hotels: payment.decorateHotels(hotels),
            changes: { price_changed: false },
            prebook_context: issueContext({ original_request_params: original, hotels,
                hyperguest: { ...supplier, rooms, preBookChanges: pre.changes, paymentOptions: pre.paymentOptions ?? null } },
            'prebook', { env, now: now(), expiresAt: info.context_expires_at })
        };
    }

    return { searchHotels, hotelPage, prebook, readContext: (token, hash, kinds) => readContext(token, hash, { env, now: now(), kinds }) };
}

module.exports = {
    CONTEXT_TTL_MS,
    HASH_PREFIX,
    SEARCH_CURRENCIES,
    isHyperguestHash,
    issueContext,
    readContext,
    hotelLocalToUtc,
    combinations,
    cancellationPenalties,
    buildRate,
    createHyperguestRates
};
