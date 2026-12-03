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

function buildPreBookPayload({ propertyId, checkIn, checkOut, rooms, nationality, currency }) {
    if (!Array.isArray(rooms) || !rooms.length) throw fail('hyperguest_rooms_invalid');
    return {
        search: {
            dates: { from: checkIn, to: checkOut },
            pax: rooms.map(paxOf),
            propertyId: Number(propertyId),
            ...(nationality ? { nationality } : {}),
            ...(currency ? { currency } : {})
        },
        rooms: rooms.map(selectionOf)
    };
}

// Prebook may change the price or the policy. Room by room, take the price
// prebook confirms; fall back to the searched price only when prebook does not
// return one for that room. `changes` lists every difference for the customer.
function confirmedSelections(preBookData, requestedRooms) {
    const returned = Array.isArray(preBookData?.content?.rooms) ? preBookData.content.rooms
        : Array.isArray(preBookData?.rooms) ? preBookData.rooms : [];
    const changes = [];
    const rooms = requestedRooms.map((room, index) => {
        const requested = selectionOf(room);
        const match = returned.find(item => String(item?.roomId) === String(requested.roomId)
            && String(item?.ratePlanId) === String(requested.ratePlanId)) || returned[index];
        const price = match?.price || match?.expectedPrice || match?.prices?.net;
        const amount = Number(price?.amount ?? price?.price);
        const currency = price?.currency || requested.expectedPrice.currency;
        if (Number.isFinite(amount) && amount !== requested.expectedPrice.amount) {
            changes.push({ room: index + 1, field: 'price', from: requested.expectedPrice.amount, to: amount, currency });
        }
        if (match?.cancellationPolicies) changes.push({ room: index + 1, field: 'cancellationPolicies', to: match.cancellationPolicies });
        return {
            ...requested,
            expectedPrice: Number.isFinite(amount) ? { amount, currency } : requested.expectedPrice,
            confirmedByPreBook: Number.isFinite(amount)
        };
    });
    return { rooms, changes };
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

function paymentDetailsFrom(env = process.env) {
    const mode = String(env.HYPERGUEST_PAYMENT_MODE || 'external').trim().toLowerCase();
    if (mode === 'external') return { type: 'external' };
    if (mode !== 'credit_card') throw fail('hyperguest_payment_mode_invalid', 503);
    // Our own virtual card. Format pending confirmation from HyperGuest (asked 3 Dec).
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
        charge: false,
        details: { number, cvv, expiry: { month, year }, name: { first, last } }
    };
}

function buildCreatePayload({ propertyId, checkIn, checkOut, rooms, confirmed, leadGuest, agencyReference, specialRequests, env }) {
    const lead = leadGuest || {};
    return {
        dates: { from: checkIn, to: checkOut },
        propertyId: Number(propertyId),
        leadGuest: {
            birthDate: lead.birthDate || birthDateForAge(checkIn, 30),
            title: lead.title || 'MR',
            name: { first: lead.firstName, last: lead.lastName },
            contact: {
                address: lead.address, city: lead.city, country: lead.country, email: lead.email,
                phone: lead.phone, state: lead.state, zip: lead.zip
            }
        },
        reference: { agency: agencyReference },
        rooms: rooms.map((room, index) => {
            const { roomId, ratePlanId, expectedPrice } = confirmed[index];
            const request = specialRequests?.[index] || room.specialRequests;
            return {
                roomId, ratePlanId, expectedPrice,
                guests: guestsOf(room, checkIn, room.guestNames),
                ...(request ? { specialRequests: [String(request)] } : {})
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
                const list = await client.listBookings({});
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
        if (pre.changes.length && request.acceptChanges !== true) {
            // The customer must see a new price or policy before we book.
            return { status: 'needs_customer_confirmation', stage: 'prebook', agencyReference, preBook: pre, changes: pre.changes };
        }
        const payload = buildCreatePayload({ ...request, confirmed: pre.rooms, agencyReference, env });
        let response;
        try {
            response = await client.createBooking(payload);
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
                bookingId: bookingIdFrom(response.data), supplierStatus: bookingStatusFrom(response.data), response
            };
        }
        if (response.outcomeUnknown) {
            const settled = await settleByBookingList(agencyReference);
            return { ...settled, stage: 'book', agencyReference, preBook: pre, response };
        }
        return { status: 'failed', stage: 'book', agencyReference, preBook: pre, response, error: response.error };
    }

    async function cancel({ bookingId, nonRefundable = false, reason } = {}) {
        if (bookingId == null) throw fail('hyperguest_booking_id_required');
        const response = await client.cancelBooking({ bookingId, ...(reason ? { reason } : {}) });
        if (response.ok) return { status: 'cancelled', bookingId, response };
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

    return { preBook, book, cancel, settleByBookingList };
}

module.exports = {
    birthDateForAge,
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
