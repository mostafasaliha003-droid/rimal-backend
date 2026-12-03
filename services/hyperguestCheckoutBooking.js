'use strict';

// Books a paid checkout at HyperGuest (called by checkoutReconciliationService).
//
//   payment_verified -> booking_pending: prebook + create, run in the background
//     with its own 10-minute lease, because a create may take the full 300 s and
//     must not hold up the other checkouts the worker is reconciling;
//   create confirmed       -> booking_confirmed (Booking record, confirmation email);
//   create definitely failed (prebook refused, 4xx) -> booking_failed -> refund;
//   outcome unknown (timeout, 5xx, crash) -> stays booking_pending and is settled
//     from HyperGuest's booking list by our agency reference. A missing booking is
//     never refunded automatically: after 30 minutes staff are asked to check, so
//     a room is never confirmed at HyperGuest but failed here.

const { createHyperguestBookingService } = require('./hyperguestBookingService');
const { COMPANY } = require('./documentBrand');
const logger = require('./loggerService');

const CREATE_LEASE_MS = 10 * 60 * 1000;
const RECHECK_MS = 2 * 60 * 1000;
const REVIEW_AFTER_MS = 30 * 60 * 1000;
const inFlight = new Set();

const partnerOrderIdFor = bookingId => `HG-${bookingId}`;
function bookingIdFromPartnerOrderId(value) {
    const match = /^HG-(\d{1,15})$/.exec(String(value || ''));
    return match ? Number(match[1]) : null;
}

const code = error => /^[A-Za-z][A-Za-z0-9_.]{0,79}$/.test(error?.code || '') ? error.code : 'unexpected_error';

function titleFor(person) {
    const gender = String(person?.gender || '').toLowerCase();
    return gender === 'female' ? 'MS' : 'MR';
}

// Guests in HyperGuest's order: adults first, then children in the searched ages.
function namesFor(room, travelers = []) {
    const adults = travelers.filter(person => person.is_child !== true);
    const children = travelers.filter(person => person.is_child === true);
    const ordered = [...adults];
    for (const age of room.childrenAges || []) {
        const index = children.findIndex(person => Number(person.age) === Number(age));
        if (index >= 0) ordered.push(children.splice(index, 1)[0]);
    }
    ordered.push(...children);
    return ordered.map(person => ({ first: person.first_name, last: person.last_name }));
}

function bookingRequest(record, details) {
    const booking = record.hyperguest_booking;
    if (!booking?.agencyReference || !Array.isArray(booking.rooms) || booking.rooms.length !== details.rooms?.length) {
        throw Object.assign(new Error('hyperguest_booking_details_invalid'), { code: 'hyperguest_booking_details_invalid' });
    }
    const lead = details.rooms[0].guests.find(person => person.is_child !== true) || details.rooms[0].guests[0];
    return {
        propertyId: booking.propertyId,
        checkIn: booking.checkIn,
        checkOut: booking.checkOut,
        nationality: booking.nationality,
        currency: booking.currency,
        agencyReference: booking.agencyReference,
        rooms: booking.rooms.map((room, index) => ({
            adults: room.adults, childrenAges: room.childrenAges, selection: room.selection,
            guestNames: namesFor(room, details.rooms[index].guests)
        })),
        // The guest is the lead guest; the postal address is our office (we do not
        // collect a home address), the contact email and phone are the guest's.
        leadGuest: {
            title: titleFor(lead), firstName: lead.first_name, lastName: lead.last_name,
            email: details.user.email, phone: details.user.phone,
            address: COMPANY.address, city: 'Dubai', state: 'Dubai', country: 'AE', zip: '00000'
        },
        specialRequests: details.user.comment ? [details.user.comment] : [],
        acceptChanges: false
    };
}

function supplierState(status) {
    const value = String(status || '').toLowerCase();
    if (/cancel/.test(value)) return 'cancelled';
    if (/fail|reject|declin|error/.test(value)) return 'failed';
    if (/pend|process|wait|request|on.?hold/.test(value)) return 'pending';
    return 'confirmed';
}

function createHyperguestCheckoutBooking({ bookings = createHyperguestBookingService(), now = () => Date.now(), log = logger } = {}) {
    async function runCreate(claimed, request, ctx) {
        let result;
        try {
            result = await bookings.book(request);
        } catch (error) {
            result = { status: 'unknown', error: { code: code(error) } };
        }
        log.info?.('HyperGuest booking result', { reference: claimed.reference, status: result.status, stage: result.stage || null,
            supplier: result.error?.code || null });
        if (result.status === 'confirmed' && result.bookingId != null) return ctx.confirm(claimed, partnerOrderIdFor(result.bookingId));
        if (result.status === 'failed') return ctx.fail(claimed, result.stage === 'prebook' ? 'supplier_rate_unavailable' : 'supplier_booking_failed');
        if (result.status === 'needs_customer_confirmation') return ctx.fail(claimed, 'supplier_price_increased');
        return ctx.release(claimed, { next_check_at: ctx.followUp(RECHECK_MS), action_required: 'verify_hyperguest_booking',
            error: 'supplier_outcome_unknown' });
    }

    async function settle(record, ctx) {
        let found;
        try {
            found = await bookings.findBooking(record.hyperguest_booking.agencyReference);
        } catch (error) {
            found = { ok: false, error: { code: code(error) } };
        }
        const started = new Date(record.hyperguest_create_started_at || record.updatedAt || now()).getTime();
        if (!found.ok) return ctx.release(record, { next_check_at: ctx.followUp(RECHECK_MS), error: 'supplier_status_unavailable' });
        if (!found.booking) {
            if (now() - started < REVIEW_AFTER_MS) return ctx.release(record, { next_check_at: ctx.followUp(RECHECK_MS) });
            return ctx.release(record, { state: 'manual_review', next_check_at: null, action_required: 'verify_hyperguest_booking' });
        }
        const state = supplierState(found.status);
        if (state === 'confirmed' && found.bookingId != null) return ctx.confirm(record, partnerOrderIdFor(found.bookingId));
        if (state === 'failed') return ctx.fail(record, 'supplier_booking_failed');
        if (state === 'cancelled') return ctx.release(record, { state: 'manual_review', next_check_at: null, action_required: 'review_supplier_cancellation' });
        if (now() - started < 24 * 60 * 60 * 1000) return ctx.release(record, { next_check_at: ctx.followUp(RECHECK_MS * 5), action_required: 'review_supplier_pending' });
        return ctx.release(record, { state: 'manual_review', next_check_at: null, action_required: 'review_supplier_pending' });
    }

    // ctx: { claim(record, fields, conditions, leaseMs), release(record, fields, unset),
    //        confirm(record, partnerOrderId), fail(record, error), decryptDetails(record), followUp(ms) }
    async function reconcile(record, ctx) {
        if (record.state === 'booking_confirmed') return ctx.confirm(record, record.partner_order_id);
        if (record.state === 'payment_verified' && !record.hyperguest_create_started_at) {
            let request;
            try {
                request = bookingRequest(record, ctx.decryptDetails(record));
            } catch {
                return ctx.fail(record, 'guest_details_unavailable');
            }
            const claimed = await ctx.claim(record, { state: 'booking_pending', hyperguest_create_started_at: new Date(now()),
                next_check_at: ctx.followUp(CREATE_LEASE_MS + 60000) }, { hyperguest_create_started_at: { $exists: false } }, CREATE_LEASE_MS);
            const work = runCreate(claimed, request, ctx)
                .catch(error => log.error?.('HyperGuest booking step failed', { reference: claimed.reference, error: code(error) }))
                .finally(() => inFlight.delete(work));
            inFlight.add(work);
            return undefined;
        }
        return settle(record, ctx);
    }

    return { reconcile, bookingRequest, supplierState };
}

// Tests and shutdown: wait for background booking steps.
const settleInFlight = () => Promise.allSettled([...inFlight]);

module.exports = { CREATE_LEASE_MS, REVIEW_AFTER_MS, partnerOrderIdFor, bookingIdFromPartnerOrderId, bookingRequest, namesFor,
    supplierState, createHyperguestCheckoutBooking, settleInFlight };
