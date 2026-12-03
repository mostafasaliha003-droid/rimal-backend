'use strict';

// Prebook -> Book -> (Booking List fallback) -> Cancel for HyperGuest.
//
// Booking safety rules:
//   - always prebook the exact room + rate first, then book with what prebook returned;
//   - a create call may take 300 s; a timeout or 5xx is "unknown", and is settled
//     through the booking list by our own agency reference before anyone is told
//     the booking failed (a room must never be confirmed at HyperGuest but failed here);
//   - HyperGuest has no modification call: a change is cancel + new booking.

const crypto = require('node:crypto');
const { defaultClient } = require('./hyperguestClient');

const SETTLE_ATTEMPTS = 6;
const SETTLE_DELAY_MS = 10000;

function fail(code, httpStatus = 400, details = {}) {
    return Object.assign(new Error(code), { code, httpStatus, ...details });
}

function newAgencyReference(now = Date.now()) {
    return `PS-HG-${new Date(now).toISOString().slice(0, 10).replace(/-/g, '')}-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
}

function paxOf(room) {
    return {
        adults: Number(room.adults),
        children: Array.isArray(room.childrenAges) ? room.childrenAges.map(Number) : []
    };
}

function selectionOf(room) {
    const selection = room?.selection;
    if (!selection || selection.roomId == null || selection.ratePlanId == null
        || !Number.isFinite(Number(selection.expectedPrice?.amount)) || !/^[A-Z]{3}$/.test(String(selection.expectedPrice?.currency))) {
        throw fail('hyperguest_room_selection_invalid');
    }
    return {
        roomId: Number(selection.roomId),
        ratePlanId: selection.ratePlanId,
        expectedPrice: { amount: Number(selection.expectedPrice.amount), currency: selection.expectedPrice.currency }
    };
}

// Pre-book 2.1: guests travel with each room (rooms[].pax); search.pax is rejected.
// Nationality and currency repeat the search so the price basis is the same.
function buildPreBookPayload({ propertyId, checkIn, checkOut, rooms, nationality, currency }) {
    if (!Array.isArray(rooms) || !rooms.length) throw fail('hyperguest_rooms_invalid');
    return {
        search: {
            dates: { from: checkIn, to: checkOut },
            propertyId: Number(propertyId),
            ...(nationality ? { nationality } : {}),
            ...(currency ? { currency } : {})
        },
        rooms: rooms.map(room => {
            const { roomId, ratePlanId, expectedPrice } = selectionOf(room);
            return { roomId, ratePlanId, pax: paxOf(room), expectedPrice };
        })
    };
}

function amountOf(value) {
    if (value == null) return null;
    if (typeof value === 'number' || typeof value === 'string') {
        const number = Number(value);
        return Number.isFinite(number) ? number : null;
    }
    for (const key of ['amount', 'price', 'newPrice', 'to', 'current', 'net']) {
        const number = amountOf(value[key]);
        if (number != null) return number;
    }
    return null;
}

// Pre-book answers. Hub docs: same price = the room as it is; lower = the new
// price with a priceChange object; higher or unavailable = the pre-book fails.
// Development API (3 Dec 2026): pre-book succeeded whatever expectedPrice we sent,
// echoed it in payment.chargeAmount, and never sent priceChange; its
// prices.net.price is not binding either (a package rate pre-booked at 79.20 was
// created at the searched 75.24). Create is the strict check (BN.402, handled in
// book()). So: honour a priceChange when one comes, otherwise book at the searched
// price; prices.net.price is kept only for the logs.
function confirmedSelections(preBookData, requestedRooms) {
    const content = preBookData?.content || preBookData || {};
    const returned = Array.isArray(content.rooms) ? content.rooms : [];
    const changes = [];
    const rooms = requestedRooms.map((room, index) => {
        const requested = selectionOf(room);
        const match = returned.find(item => String(item?.roomId) === String(requested.roomId)
            && String(item?.ratePlanId) === String(requested.ratePlanId)) || returned[index] || null;
        const changed = match?.priceChange && typeof match.priceChange === 'object' ? match.priceChange : null;
        const returnedAmount = amountOf(changed) ?? amountOf(match?.expectedPrice) ?? amountOf(match?.price) ?? amountOf(match?.prices?.net);
        const currency = match?.expectedPrice?.currency || match?.price?.currency || changed?.currency || requested.expectedPrice.currency;
        const amount = changed && returnedAmount != null ? Math.round(returnedAmount * 100) / 100 : requested.expectedPrice.amount;
        if (amount !== requested.expectedPrice.amount) {
            changes.push({ room: index + 1, field: 'price', from: requested.expectedPrice.amount, to: amount, currency,
                direction: amount < requested.expectedPrice.amount ? 'lower' : 'higher' });
        }
        return {
            ...requested,
            expectedPrice: { amount, currency },
            confirmedByPreBook: Boolean(match),
            ...(amountOf(match?.prices?.net) != null ? { preBookNet: amountOf(match.prices.net) } : {}),
            ...(changed ? { priceChange: changed } : {})
        };
    });
    return {
        rooms,
        changes,
        // Only a higher price would need the guest's agreement; HyperGuest fails the
        // pre-book instead, so this guards against an unexpected answer.
        requiresCustomerConfirmation: changes.some(change => change.direction === 'higher'),
        paymentOptions: content.paymentOptions ?? null
    };
}

function birthDateForAge(checkIn, age) {
    const date = new Date(`${checkIn}T00:00:00Z`);
    date.setUTCFullYear(date.getUTCFullYear() - age);
    date.setUTCDate(date.getUTCDate() - 1);
    return date.toISOString().slice(0, 10);
}

// HyperGuest requires a birth date for every guest. We do not ask adults for
// one, so adults get an adult-age placeholder; children's dates follow their age.
function guestsOf(room, checkIn, names = []) {
    const pax = paxOf(room);
    const guests = [];
    for (let index = 0; index < pax.adults; index += 1) {
        const name = names[guests.length] || { first: 'Guest', last: `Adult${index + 1}` };
        guests.push({ birthDate: birthDateForAge(checkIn, 30), title: 'MR', name });
    }
    pax.children.forEach((age, index) => {
        const name = names[guests.length] || { first: 'Guest', last: `Child${index + 1}` };
        guests.push({ birthDate: birthDateForAge(checkIn, age), title: 'C', name });
    });
    return guests;
}

// We pay HyperGuest with our own virtual card; HyperGuest never charges it
// (charge: false, always). Format confirmed in the Hub docs on 3 Dec 2026.
// HYPERGUEST_PAYMENT_MODE=external remains for a contract that settles by invoice.
function paymentDetailsFrom(env = process.env) {
    const mode = String(env.HYPERGUEST_PAYMENT_MODE || 'credit_card').trim().toLowerCase();
    if (mode === 'external') return { type: 'external' };
    if (mode !== 'credit_card') throw fail('hyperguest_payment_mode_invalid', 503);
    const number = String(env.HYPERGUEST_VCC_NUMBER || '').replace(/\s+/g, '');
    const cvv = String(env.HYPERGUEST_VCC_CVV || '');
    const month = String(env.HYPERGUEST_VCC_EXPIRY_MONTH || '');
    const year = String(env.HYPERGUEST_VCC_EXPIRY_YEAR || '');
    const first = String(env.HYPERGUEST_VCC_HOLDER_FIRST || '');
    const last = String(env.HYPERGUEST_VCC_HOLDER_LAST || '');
    if (!/^\d{12,19}$/.test(number) || !/^\d{3,4}$/.test(cvv) || !/^\d{1,2}$/.test(month) || !/^\d{2,4}$/.test(year) || !first || !last) {
        throw fail('hyperguest_vcc_unavailable', 503);
    }
    return {
        type: 'credit_card',
        details: { number, cvv, expiry: { month, year }, name: { first, last } },
        charge: false
    };
}

function buildCreatePayload({ propertyId, checkIn, checkOut, rooms, confirmed, leadGuest, agencyReference, specialRequests, nationality, env }) {
    const lead = leadGuest || {};
    // HyperGuest prices the booking for the lead guest's contact country, not for
    // any nationality field (tested 3 Dec 2026: country AE booked a Japan rate at
    // the AE price, BN.402; country JP booked it at the Japan price). So the
    // country is the searched nationality; the street address stays our office.
    const country = /^[A-Z]{2}$/.test(String(nationality || '')) ? nationality : lead.country;
    return {
        dates: { from: checkIn, to: checkOut },
        propertyId: Number(propertyId),
        leadGuest: {
            birthDate: lead.birthDate || birthDateForAge(checkIn, 30),
            title: lead.title || 'MR',
            name: { first: lead.firstName, last: lead.lastName },
            contact: {
                address: lead.address, city: lead.city, country, email: lead.email,
                phone: lead.phone, state: lead.state, zip: lead.zip,
                ...(/^[A-Z]{2}$/.test(String(nationality || '')) ? { nationality } : {})
            }
        },
        reference: { agency: agencyReference },
        rooms: rooms.map((room, index) => {
            const { roomId, ratePlanId, expectedPrice } = confirmed[index];
            const requests = [specialRequests?.[index], room.specialRequests].flat()
                .map(text => typeof text === 'string' ? text.trim().slice(0, 1000) : '').filter(Boolean);
            return {
                roomId, ratePlanId, expectedPrice,
                guests: guestsOf(room, checkIn, room.guestNames),
                ...(requests.length ? { specialRequests: requests } : {})
            };
        }),
        paymentDetails: paymentDetailsFrom(env)
    };
}

function bookingIdFrom(data) {
    const content = data?.content || data;
    const id = content?.bookingId ?? content?.booking?.bookingId ?? content?.id;
    return id == null ? null : id;
}

function bookingStatusFrom(data) {
    const content = data?.content || data;
    return String(content?.status ?? content?.booking?.status ?? '').toLowerCase() || null;
}

function findInList(listData, agencyReference) {
    const bookings = Array.isArray(listData?.content?.bookings) ? listData.content.bookings
        : Array.isArray(listData?.bookings) ? listData.bookings : [];
    return bookings.find(booking => JSON.stringify(booking).includes(`"${agencyReference}"`)) || null;
}

// The penalty in a cancel (or simulation) answer. The Hub documents the
// simulation flag but not the answer's fields, so this reads the common shapes
// and returns null rather than guess; callers then rely on the booked policy.
function penaltyFromCancelResponse(data) {
    const content = data?.content || data || {};
    // Seen on the development API (3 Dec 2026): what HyperGuest charges us after
    // the cancellation is content.payment.chargeAmount { price, currency }: 0 inside
    // free cancellation, the penalty otherwise. Same field in a simulation.
    const charged = content.payment?.chargeAmount;
    if (charged && typeof charged === 'object') {
        const amount = amountOf(charged);
        if (amount != null && amount >= 0 && /^[A-Z]{3}$/.test(String(charged.currency || ''))) {
            return { amount: Math.round(amount * 100) / 100, currency: charged.currency };
        }
    }
    for (const key of ['penalty', 'cancellationPenalty', 'cancellationFee', 'fee', 'charge', 'penaltyAmount']) {
        const value = content[key];
        const amount = amountOf(value);
        const currency = (value && typeof value === 'object' ? value.currency : null) || content.currency || null;
        if (amount != null && amount >= 0 && /^[A-Z]{3}$/.test(String(currency || ''))) {
            return { amount: Math.round(amount * 100) / 100, currency };
        }
    }
    return null;
}

// BN.402 on create: "Expected price sent on booking request (92.94 USD) does not
// match booking rate: 114.94 USD [Room: 31447, RatePlan: 865906]". Returns the
// real rate per room and rate plan, or null for any other error.
function bookingRatesFrom(error) {
    if (String(error?.code || '') !== 'BN.402') return null;
    const text = (error.details || []).map(detail => detail?.message || '').join(' ');
    const pattern = /does not match booking rate:\s*([\d.]+)\s*([A-Z]{3})\s*\[Room:\s*(\d+),\s*RatePlan:\s*([\d.]+)\]/g;
    const rates = [];
    for (const match of text.matchAll(pattern)) {
        const amount = Number(match[1]);
        if (Number.isFinite(amount) && amount > 0) rates.push({ amount, currency: match[2], roomId: match[3], ratePlanId: match[4] });
    }
    return rates.length ? rates : null;
}

// The rooms at HyperGuest's real rates, only when none of them costs more.
function lowerRates(rooms, real) {
    const changes = [];
    const next = rooms.map((room, index) => {
        const found = real.find(item => item.roomId === String(room.roomId) && item.ratePlanId === String(room.ratePlanId));
        if (!found) return room;
        if (found.currency !== room.expectedPrice.currency || !(found.amount < room.expectedPrice.amount)) return null;
        changes.push({ room: index + 1, field: 'price', from: room.expectedPrice.amount, to: found.amount, currency: found.currency, direction: 'lower' });
        return { ...room, expectedPrice: { amount: found.amount, currency: found.currency } };
    });
    return next.every(Boolean) && changes.length ? { rooms: next, changes } : null;
}

function createHyperguestBookingService({
    client = defaultClient,
    env = process.env,
    sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
    now = () => Date.now(),
    settleAttempts = SETTLE_ATTEMPTS,
    settleDelayMs = SETTLE_DELAY_MS
} = {}) {
    async function preBook(request) {
        const payload = buildPreBookPayload(request);
        const response = await client.preBook(payload);
        if (!response.ok) return { ok: false, payload, response, error: response.error };
        const confirmed = confirmedSelections(response.data, request.rooms);
        return { ok: true, payload, response, ...confirmed };
    }

    // Settles an unknown create outcome. Never reports "failed" unless the list
    // positively shows no booking with our reference after every attempt.
    async function settleByBookingList(agencyReference) {
        for (let attempt = 1; attempt <= settleAttempts; attempt += 1) {
            try {
                const list = await client.listBookings({ agencyReference, limit: 100 });
                if (list.ok) {
                    const found = findInList(list.data, agencyReference);
                    if (found) return { status: 'confirmed', source: 'booking_list', bookingId: bookingIdFrom(found), booking: found, attempt };
                }
            } catch { /* keep trying: the outcome is still unknown */ }
            if (attempt < settleAttempts) await sleep(settleDelayMs);
        }
        return { status: 'unknown', source: 'booking_list' };
    }

    async function book(request) {
        const agencyReference = request.agencyReference || newAgencyReference(now());
        const pre = await preBook(request);
        if (!pre.ok) return { status: 'failed', stage: 'prebook', agencyReference, preBook: pre, error: pre.error };
        if (pre.requiresCustomerConfirmation && request.acceptChanges !== true) {
            // Never book at a higher price than the guest agreed to.
            return { status: 'needs_customer_confirmation', stage: 'prebook', agencyReference, preBook: pre, changes: pre.changes };
        }
        let confirmed = pre.rooms;
        let payload = buildCreatePayload({ ...request, confirmed, agencyReference, env });
        let response;
        let repriced = null;
        try {
            response = await client.createBooking(payload);
            // Create is HyperGuest's strict price check: BN.402 names the real rate.
            // Lower: book once more at that rate (the guest keeps the price they
            // paid). Higher: fail, so the guest is refunded.
            const real = !response.ok && !response.outcomeUnknown ? bookingRatesFrom(response.error) : null;
            const rebooked = real && lowerRates(confirmed, real);
            if (rebooked) {
                repriced = rebooked.changes;
                confirmed = rebooked.rooms;
                payload = buildCreatePayload({ ...request, confirmed, agencyReference, env });
                response = await client.createBooking(payload);
            } else if (real) {
                return { status: 'failed', stage: 'book', agencyReference, preBook: pre, response,
                    error: { ...response.error, code: 'hyperguest_price_increased' } };
            }
        } catch (error) {
            if (error.outcomeUnknown) {
                const settled = await settleByBookingList(agencyReference);
                return { ...settled, stage: 'book', agencyReference, preBook: pre, createError: error.code };
            }
            return { status: 'failed', stage: 'book', agencyReference, preBook: pre, error: { code: error.code } };
        }
        if (response.ok) {
            return {
                status: bookingStatusFrom(response.data) === 'failed' ? 'failed' : 'confirmed',
                stage: 'book', agencyReference, preBook: pre,
                bookingId: bookingIdFrom(response.data), supplierStatus: bookingStatusFrom(response.data), response,
                ...(repriced ? { repriced } : {})
            };
        }
        if (response.outcomeUnknown) {
            const settled = await settleByBookingList(agencyReference);
            return { ...settled, stage: 'book', agencyReference, preBook: pre, response };
        }
        return { status: 'failed', stage: 'book', agencyReference, preBook: pre, response, error: response.error };
    }

    // simulation=true returns HyperGuest's penalty without cancelling.
    async function simulateCancel({ bookingId, reason } = {}) {
        if (bookingId == null) throw fail('hyperguest_booking_id_required');
        const response = await client.cancelBooking({ bookingId, reason, simulation: true });
        if (!response.ok) return { ok: false, response, error: response.error, penalty: null };
        // A simulation answers status "Cancelled" with cancelSimulation: true. Without
        // that flag, treat the booking as really cancelled.
        const simulated = (response.data?.content || response.data)?.cancelSimulation === true;
        return { ok: true, response, simulated, cancelled: !simulated && bookingStatusFrom(response.data) === 'cancelled',
            penalty: penaltyFromCancelResponse(response.data) };
    }

    async function cancel({ bookingId, nonRefundable = false, reason } = {}) {
        if (bookingId == null) throw fail('hyperguest_booking_id_required');
        let response;
        try {
            response = await client.cancelBooking({ bookingId, reason, simulation: false });
        } catch (error) {
            // A lost answer may still have cancelled: the caller checks the booking list.
            return { status: 'unknown', bookingId, error: { code: error.code || 'hyperguest_request_unavailable' } };
        }
        if (response.ok) return { status: 'cancelled', bookingId, response, penalty: penaltyFromCancelResponse(response.data) };
        if (response.httpStatus >= 500) return { status: 'unknown', bookingId, response, error: response.error };
        return {
            status: 'not_cancelled',
            bookingId,
            response,
            error: response.error,
            // A clear message for the guest instead of a supplier error.
            customerMessage: nonRefundable
                ? { en: 'This booking is non-refundable, so it cannot be cancelled for a refund. Our care team can help with any questions.',
                    ar: 'هذا الحجز غير قابل للاسترداد، لذلك لا يمكن إلغاؤه مع استرداد المبلغ. فريق العناية جاهز لمساعدتك.' }
                : { en: 'We could not cancel this booking right now. Our care team has been told and will confirm with you.',
                    ar: 'تعذّر إلغاء هذا الحجز الآن. أبلغنا فريق العناية وسيؤكد لك قريبًا.' }
        };
    }

    // The booking as HyperGuest's list shows it now, found by our own reference.
    async function findBooking(agencyReference) {
        const list = await client.listBookings({ agencyReference, limit: 100 });
        if (!list.ok) return { ok: false, error: list.error };
        const booking = findInList(list.data, agencyReference);
        return { ok: true, booking, bookingId: booking ? bookingIdFrom(booking) : null, status: booking ? bookingStatusFrom(booking) : null };
    }

    return { preBook, book, cancel, simulateCancel, findBooking, settleByBookingList };
}

module.exports = {
    birthDateForAge,
    bookingRatesFrom,
    lowerRates,
    bookingStatusFrom,
    penaltyFromCancelResponse,
    buildCreatePayload,
    buildPreBookPayload,
    bookingIdFrom,
    confirmedSelections,
    createHyperguestBookingService,
    findInList,
    guestsOf,
    newAgencyReference,
    paymentDetailsFrom
};
