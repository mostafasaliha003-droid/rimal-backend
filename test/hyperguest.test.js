'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createHyperguestClient, guestsParam, maskSecrets, searchParams } = require('../services/hyperguestClient');
const { normalizeSearchResult, cancellationOf, customerPriceFor, taxesOf } = require('../services/hyperguestOffers');
const { createHyperguestBookingService, paymentDetailsFrom, buildPreBookPayload, confirmedSelections, penaltyFromCancelResponse } = require('../services/hyperguestBookingService');

const TOKEN = 'test-token-0123456789abcdef';
const ENV = { HYPERGUEST_API_TOKEN: TOKEN };
const silent = { info() {} };
const VCC = { HYPERGUEST_VCC_NUMBER: '4111111111111111', HYPERGUEST_VCC_CVV: '123', HYPERGUEST_VCC_EXPIRY_MONTH: '12',
    HYPERGUEST_VCC_EXPIRY_YEAR: '2030', HYPERGUEST_VCC_HOLDER_FIRST: 'Remal', HYPERGUEST_VCC_HOLDER_LAST: 'Group' };

function fakeHttp(handler) {
    const calls = [];
    return { calls, request: async config => { calls.push(config); return handler(config, calls.length); } };
}

const selection = { roomId: 31447, ratePlanId: 865905, expectedPrice: { amount: 75.24, currency: 'USD' } };
const bookingRequest = {
    propertyId: 19912, checkIn: '2027-01-20', checkOut: '2027-01-22', nationality: 'AE', currency: 'USD',
    rooms: [{ adults: 2, childrenAges: [8, 1], selection }],
    leadGuest: { firstName: 'Test', lastName: 'Guest', email: 'ops@example.com', phone: '+97140000000', address: 'A', city: 'Dubai', state: 'Dubai', country: 'AE', zip: '00000' },
    acceptChanges: true
};

test('every request sends the bearer token and Accept-Encoding: gzip, deflate', async () => {
    const http = fakeHttp(() => ({ status: 200, data: { results: [] } }));
    const client = createHyperguestClient({ http, env: ENV, log: silent });
    await client.search({ checkIn: '2027-01-20', checkOut: '2027-01-22', rooms: [{ adults: 2 }], propertyIds: [19912], nationality: 'AE', currency: 'USD' });
    assert.equal(http.calls[0].headers['Accept-Encoding'], 'gzip, deflate');
    assert.equal(http.calls[0].headers.Authorization, `Bearer ${TOKEN}`);
    assert.equal(http.calls[0].url, 'https://search-api.hyperguest.io/2.0/');
});

test('a missing token stops the client before any request', async () => {
    const http = fakeHttp(() => ({ status: 200, data: {} }));
    const client = createHyperguestClient({ http, env: {}, log: silent });
    await assert.rejects(client.listBookings(), { code: 'hyperguest_token_unavailable' });
    assert.equal(http.calls.length, 0);
});

test('the development token can only book the certification property', async () => {
    const http = fakeHttp(() => ({ status: 200, data: {} }));
    const client = createHyperguestClient({ http, env: ENV, log: silent });
    await assert.rejects(client.createBooking({ propertyId: 7459 }), { code: 'hyperguest_development_property_not_allowed' });
    await assert.rejects(client.preBook({ search: { propertyId: 7459 }, rooms: [] }), { code: 'hyperguest_development_property_not_allowed' });
    assert.equal(http.calls.length, 0);
    await client.createBooking({ propertyId: 19912 });
    assert.equal(http.calls.length, 1);
    const live = createHyperguestClient({ http, env: { ...ENV, HYPERGUEST_ENV: 'live' }, log: silent });
    await live.createBooking({ propertyId: 7459 });
    assert.equal(http.calls.length, 2);
});

test('booking create waits the full 300 seconds', async () => {
    const http = fakeHttp(() => ({ status: 200, data: { content: { bookingId: 1 } } }));
    const client = createHyperguestClient({ http, env: ENV, log: silent });
    await client.createBooking({ propertyId: 19912 });
    assert.equal(http.calls[0].timeout, 300000);
});

test('guests string: rooms split by "." and children ages after "-"', () => {
    assert.equal(guestsParam([{ adults: 1 }]), '1');
    assert.equal(guestsParam([{ adults: 2, childrenAges: [8, 1] }]), '2-8,1');
    assert.equal(guestsParam([{ adults: 1, childrenAges: [8] }, { adults: 2, childrenAges: [1] }]), '1-8.2-1');
    assert.throws(() => guestsParam([{ adults: 0 }]), { code: 'hyperguest_adults_invalid' });
    assert.equal(searchParams({ checkIn: '2027-01-20', checkOut: '2027-01-23', rooms: [{ adults: 2 }], propertyIds: [19912], nationality: 'JP', currency: 'AED' }).nights, 3);
});

test('masking hides the token, card numbers and CVV but keeps other numbers', () => {
    const masked = maskSecrets({
        headers: { Authorization: `Bearer ${TOKEN}` },
        url: `https://x/?t=${TOKEN}`,
        paymentDetails: { details: { number: '4111 1111 1111 1111', cvv: '123', expiry: { month: '12', year: '2030' } } },
        coordinates: { latitude: 39.734901428222656 },
        bookingId: 123456
    }, { token: TOKEN });
    const text = JSON.stringify(masked);
    assert.ok(!text.includes(TOKEN));
    assert.ok(!text.includes('4111 1111'));
    assert.equal(masked.paymentDetails.details.number, '****1111');
    assert.equal(masked.paymentDetails.details.cvv, '***');
    assert.equal(masked.coordinates.latitude, 39.734901428222656);
    assert.equal(masked.bookingId, 123456);
});

test('customer price: below BAR by default (CUG); never below BAR when enforced', () => {
    assert.deepEqual(customerPriceFor({ net: 188.12, bar: 228 }, { markupPercent: 10 }), { amount: 206.94, basis: 'net_plus_markup' });
    assert.deepEqual(customerPriceFor({ net: 188.12, bar: 228 }, { markupPercent: 10, enforceBar: true }), { amount: 228, basis: 'bar_floor' });
    // Rounded up to the cent, so the markup is never short.
    assert.deepEqual(customerPriceFor({ net: 122.27, bar: 135.86 }, { markupPercent: 15 }), { amount: 140.62, basis: 'net_plus_markup' });
    assert.deepEqual(customerPriceFor({ net: 122.27, bar: 120 }), { amount: 130.83, basis: 'net_plus_markup' });
    assert.deepEqual(customerPriceFor({ net: 100, bar: null }, { markupPercent: 10 }), { amount: 110, basis: 'net_plus_markup' });
});

test('taxes: "display" taxes are payable at the hotel, others are included', () => {
    const taxes = taxesOf({ currency: 'USD', taxes: [
        { name: 'City tax', amount: 10.1, relation: 'display' },
        { name: 'VAT', amount: 8.24, relation: 'included' }
    ] });
    assert.equal(taxes.payableAtHotelTotal, 10.1);
    assert.equal(taxes.includedTotal, 8.24);
    assert.equal(taxes.items[0].payableAtHotel, true);
});

test('cancellation: 999 days means non-refundable; windows are dated from check-in', () => {
    const nonRefundable = cancellationOf([{ daysBefore: 999, penaltyType: 'percent', amount: 100 }], { checkIn: '2027-01-20', totalPrice: 200, currency: 'USD' });
    assert.equal(nonRefundable.nonRefundable, true);
    assert.equal(nonRefundable.refundable, false);
    assert.equal(nonRefundable.freeCancellationUntilLocal, null);
    const flexible = cancellationOf([
        { daysBefore: 0, penaltyType: 'nights', amount: 1, cancellationDeadlineHour: '01:00' },
        { daysBefore: 2, penaltyType: 'currency', amount: 40, currency: 'USD', cancellationDeadlineHour: '00:00' }
    ], { checkIn: '2027-01-20', totalPrice: 200, currency: 'USD', nightlyPrices: [90, 110] });
    assert.equal(flexible.refundable, true);
    assert.equal(flexible.freeCancellationUntilLocal, '2027-01-18T00:00');
    assert.deepEqual(flexible.schedule.map(item => [item.fromLocal, item.penaltyAmount]), [['2027-01-18T00:00', 40], ['2027-01-20T01:00', 90]]);
});

test('search normalisation keeps board, remarks, package flag and what prebook needs', () => {
    const offers = normalizeSearchResult({ results: [{
        propertyId: 19912, propertyInfo: { name: 'Certification Property' }, remarks: ['Shown before and after booking'],
        rooms: [{ roomId: 31447, roomName: 'Double room', roomTypeCode: 'DBL', searchedPax: { adults: 2, children: [] }, ratePlans: [{
            ratePlanId: 992873, ratePlanCode: 'FLEX-FB', ratePlanName: 'Flex FB', board: 'FB', ratePlanInfo: { isPackageRate: true },
            prices: { net: { price: 75.24, currency: 'USD', taxes: [] }, sell: { price: 83.6 }, bar: { price: 83.6 } },
            remarks: ['Rate remark'], cancellationPolicies: [{ daysBefore: 1, penaltyType: 'nights', amount: 1 }],
            nightlyBreakdown: [{ prices: { net: { price: 37.62 } } }, { prices: { net: { price: 37.62 } } }]
        }] }]
    }] }, { checkIn: '2027-01-20', currency: 'USD', markupPercent: 10 });
    assert.equal(offers.length, 1);
    assert.equal(offers[0].board.label.en, 'Full board');
    assert.equal(offers[0].isPackageRate, true);
    assert.deepEqual(offers[0].remarks, ['Shown before and after booking', 'Rate remark']);
    assert.equal(offers[0].prices.customer, 82.77, 'net + 10%, below BAR (83.60) because BAR is not enforced');
    assert.deepEqual(offers[0].supplierSelection.expectedPrice, { amount: 75.24, currency: 'USD' });
});

test('pre-book 2.1 sends guests on each room, never search.pax', () => {
    const payload = buildPreBookPayload(bookingRequest);
    assert.equal(payload.search.pax, undefined);
    assert.deepEqual(payload.rooms, [{ ...selection, pax: { adults: 2, children: [8, 1] } }]);
    assert.deepEqual(payload.search.dates, { from: '2027-01-20', to: '2027-01-22' });
    assert.equal(payload.search.propertyId, 19912);
});

test('payment: our VCC with charge=false by default; external only when switched', () => {
    assert.throws(() => paymentDetailsFrom({}), { code: 'hyperguest_vcc_unavailable' });
    assert.deepEqual(paymentDetailsFrom({ HYPERGUEST_PAYMENT_MODE: 'external' }), { type: 'external' });
    assert.deepEqual(paymentDetailsFrom(VCC), { type: 'credit_card', charge: false,
        details: { number: '4111111111111111', cvv: '123', expiry: { month: '12', year: '2030' }, name: { first: 'Remal', last: 'Group' } } });
});

test('pre-book result: same room as is, a lower price comes with priceChange', () => {
    const rooms = [{ adults: 2, selection }, { adults: 1, selection: { ...selection, roomId: 1, expectedPrice: { amount: 50, currency: 'USD' } } }];
    const result = confirmedSelections({ content: { paymentOptions: [{ type: 'credit_card' }], rooms: [
        { roomId: 31447, ratePlanId: 865905 },
        { roomId: 1, ratePlanId: 865905, priceChange: { amount: 45.5, currency: 'USD' } }
    ] } }, rooms);
    assert.deepEqual(result.rooms.map(room => room.expectedPrice.amount), [75.24, 45.5]);
    assert.deepEqual(result.changes, [{ room: 2, field: 'price', from: 50, to: 45.5, currency: 'USD', direction: 'lower' }]);
    assert.equal(result.requiresCustomerConfirmation, false);
    assert.deepEqual(result.paymentOptions, [{ type: 'credit_card' }]);
});

test('cancel always sends a reason ("N/A" if none) and the simulation flag', async () => {
    const http = fakeHttp(() => ({ status: 200, data: { content: {} } }));
    const client = createHyperguestClient({ http, env: ENV, log: silent });
    await client.cancelBooking({ bookingId: 12 });
    await client.cancelBooking({ bookingId: '13', reason: 'x'.repeat(300), simulation: true });
    assert.deepEqual(http.calls[0].data, { bookingId: 12, reason: 'N/A', simulation: false });
    assert.equal(http.calls[1].data.reason.length, 256);
    assert.equal(http.calls[1].data.simulation, true);
    assert.throws(() => client.cancelBooking({ bookingId: 'abc' }), { code: 'hyperguest_booking_id_invalid' });
});

test('booking list filters by our reference, at most 100 per page', async () => {
    const http = fakeHttp(() => ({ status: 200, data: { content: { bookings: [] } } }));
    const client = createHyperguestClient({ http, env: ENV, log: silent });
    await client.listBookings({ agencyReference: 'PS-HG-1', limit: 500, dates: { createdFrom: '2026-12-01', bogus: 'x' } });
    assert.deepEqual(http.calls[0].data, { page: 1, limit: 100, agencyReference: 'PS-HG-1', dates: { createdFrom: '2026-12-01' } });
});

function stubClient({ create, list = [] }) {
    let listCalls = 0;
    return {
        get listCalls() { return listCalls; },
        preBook: async () => ({ ok: true, data: { content: { rooms: [{ roomId: 31447, ratePlanId: 865905, price: { amount: 75.24, currency: 'USD' } }] } } }),
        createBooking: create,
        listBookings: async () => { listCalls += 1; return { ok: true, data: { content: { bookings: list.shift?.() ?? [] } } }; },
        cancelBooking: async () => ({ ok: false, error: { code: 'BN.400', message: 'non refundable' } })
    };
}

test('a booking timeout is settled through the booking list, never reported as failed', async () => {
    let reference;
    const client = stubClient({
        create: async payload => { reference = payload.reference.agency; throw Object.assign(new Error('hyperguest_request_timeout'), { code: 'hyperguest_request_timeout', outcomeUnknown: true }); },
        list: [[], []]
    });
    client.listBookings = async () => ({ ok: true, data: { content: { bookings: [{ bookingId: 777, reference: { agency: reference } }] } } });
    const service = createHyperguestBookingService({ client, env: VCC, sleep: async () => {}, settleDelayMs: 0 });
    const result = await service.book(bookingRequest);
    assert.equal(result.status, 'confirmed');
    assert.equal(result.source, 'booking_list');
    assert.equal(result.bookingId, 777);
});

test('if the booking list never shows it, the outcome stays unknown (not failed)', async () => {
    const client = stubClient({ create: async () => { throw Object.assign(new Error('x'), { code: 'hyperguest_request_timeout', outcomeUnknown: true }); } });
    const service = createHyperguestBookingService({ client, env: VCC, sleep: async () => {}, settleAttempts: 3, settleDelayMs: 0 });
    const result = await service.book(bookingRequest);
    assert.equal(result.status, 'unknown');
    assert.equal(client.listCalls, 3);
});

test('an unexpected higher price at pre-book is never booked without the guest', async () => {
    let created = false;
    const client = stubClient({ create: async () => { created = true; return { ok: true, data: {} }; } });
    client.preBook = async () => ({ ok: true, data: { content: { rooms: [{ roomId: 31447, ratePlanId: 865905, priceChange: { amount: 80, currency: 'USD' } }] } } });
    const service = createHyperguestBookingService({ client, env: VCC });
    const result = await service.book({ ...bookingRequest, acceptChanges: false });
    assert.equal(result.status, 'needs_customer_confirmation');
    assert.deepEqual(result.changes[0], { room: 1, field: 'price', from: 75.24, to: 80, currency: 'USD', direction: 'higher' });
    assert.equal(created, false);
});

test('a lower price at pre-book is booked at the lower price without asking', async () => {
    let sent;
    const client = stubClient({ create: async payload => { sent = payload; return { ok: true, data: { content: { bookingId: 5 } } }; } });
    client.preBook = async () => ({ ok: true, data: { content: { rooms: [{ roomId: 31447, ratePlanId: 865905, priceChange: { amount: 70, currency: 'USD' } }] } } });
    const service = createHyperguestBookingService({ client, env: VCC });
    const result = await service.book({ ...bookingRequest, acceptChanges: false });
    assert.equal(result.status, 'confirmed');
    assert.deepEqual(sent.rooms[0].expectedPrice, { amount: 70, currency: 'USD' });
});

test('penalty is read from a cancel answer only when its amount and currency are clear', () => {
    assert.deepEqual(penaltyFromCancelResponse({ content: { penalty: { amount: 12.5, currency: 'USD' } } }), { amount: 12.5, currency: 'USD' });
    assert.equal(penaltyFromCancelResponse({ content: { penalty: 12.5 } }), null);
    assert.equal(penaltyFromCancelResponse({ content: { cancelSimulation: true } }), null);
});

test('booking create sends prebook price, guests with birth dates and our agency reference', async () => {
    let sent;
    const client = stubClient({ create: async payload => { sent = payload; return { ok: true, data: { content: { bookingId: 55, status: 'Confirmed' } } }; } });
    const service = createHyperguestBookingService({ client, env: VCC });
    const result = await service.book(bookingRequest);
    assert.equal(result.status, 'confirmed');
    assert.equal(result.bookingId, 55);
    assert.match(sent.reference.agency, /^PS-HG-\d{8}-[0-9A-F]{8}$/);
    assert.equal(sent.paymentDetails.type, 'credit_card');
    assert.equal(sent.paymentDetails.charge, false);
    assert.equal(sent.rooms[0].guests.length, 4);
    assert.deepEqual(sent.rooms[0].guests.map(guest => guest.title), ['MR', 'MR', 'C', 'C']);
    assert.equal(sent.rooms[0].guests[2].birthDate, '2019-01-19');
});

test('a refused cancellation of a non-refundable booking gives the guest a clear message', async () => {
    const service = createHyperguestBookingService({ client: stubClient({ create: async () => ({}) }), env: {} });
    const result = await service.cancel({ bookingId: 9, nonRefundable: true });
    assert.equal(result.status, 'not_cancelled');
    assert.match(result.customerMessage.en, /non-refundable/);
    assert.ok(result.customerMessage.ar);
});

// Shapes below are copied from the development API answers of 3 Dec 2026.

test('create prices the booking for the guest nationality: contact country = nationality, office address kept', async () => {
    let sent;
    const client = stubClient({ create: async payload => { sent = payload; return { ok: true, data: { content: { bookingId: 3660894, status: 'Confirmed' } } }; } });
    const service = createHyperguestBookingService({ client, env: VCC });
    await service.book({ ...bookingRequest, nationality: 'JP' });
    assert.equal(sent.leadGuest.contact.country, 'JP');
    assert.equal(sent.leadGuest.contact.nationality, 'JP');
    assert.equal(sent.leadGuest.contact.address, 'A');
    assert.equal(sent.leadGuest.contact.city, 'Dubai');
});

const bn402 = (expected, real, roomId = 31447, ratePlanId = 865905) => ({ ok: false, httpStatus: 400, error: { httpStatus: 400, code: 'BN.402', message: 'Validation Error',
    details: [{ field: null, message: `Expected price sent on booking request (${expected} USD) does not match booking rate: ${real} USD [Room: ${roomId}, RatePlan: ${ratePlanId}]` }] } });

test('BN.402 with a lower real rate: booked once more at that rate; a higher rate fails and is never retried', async () => {
    const sent = [];
    const lower = stubClient({ create: async payload => { sent.push(payload.rooms[0].expectedPrice.amount);
        return sent.length === 1 ? bn402(75.24, 72.22) : { ok: true, data: { content: { bookingId: 8, status: 'Confirmed' } } }; } });
    const ok = await createHyperguestBookingService({ client: lower, env: VCC }).book(bookingRequest);
    assert.equal(ok.status, 'confirmed');
    assert.deepEqual(sent, [75.24, 72.22]);
    assert.deepEqual(ok.repriced, [{ room: 1, field: 'price', from: 75.24, to: 72.22, currency: 'USD', direction: 'lower' }]);

    let calls = 0;
    const higher = stubClient({ create: async () => { calls += 1; return bn402(75.24, 121); } });
    const refused = await createHyperguestBookingService({ client: higher, env: VCC }).book(bookingRequest);
    assert.equal(refused.status, 'failed');
    assert.equal(refused.stage, 'book');
    assert.equal(refused.error.code, 'hyperguest_price_increased');
    assert.equal(calls, 1);

    // Another validation error is a plain failure, not a reprice.
    let other = 0;
    const invalid = stubClient({ create: async () => { other += 1; return { ok: false, httpStatus: 400, error: { code: 'BN.402', details: [{ message: 'leadGuest.name is required' }] } }; } });
    assert.equal((await createHyperguestBookingService({ client: invalid, env: VCC }).book(bookingRequest)).status, 'failed');
    assert.equal(other, 1);
});

test('a BN.402 errorDetails sentence reaches the caller', async () => {
    const http = fakeHttp(() => ({ status: 400, data: { error: 'Validation Error', errorCode: 'BN.402',
        errorDetails: 'Expected price sent on booking request (92.94 USD) does not match booking rate: 114.94 USD [Room: 31447, RatePlan: 865906]' } }));
    const client = createHyperguestClient({ http, env: ENV, log: silent });
    const response = await client.createBooking({ propertyId: 19912 });
    assert.equal(response.ok, false);
    assert.match(response.error.details[0].message, /booking rate: 114\.94 USD/);
});

test('cancel answers: the penalty is payment.chargeAmount; a simulation counts only with cancelSimulation: true', async () => {
    const answer = (price, extra = {}) => ({ content: { status: 'Cancelled', payment: { type: 'credit_card', chargeAmount: { price, currency: 'USD' } }, bookingId: 3660857, ...extra } });
    assert.deepEqual(penaltyFromCancelResponse(answer(71.82)), { amount: 71.82, currency: 'USD' });
    assert.deepEqual(penaltyFromCancelResponse(answer(0)), { amount: 0, currency: 'USD' });
    const client = stubClient({ create: async () => ({}) });
    client.cancelBooking = async () => ({ ok: true, data: answer(71.82, { cancelSimulation: true }) });
    const simulated = await createHyperguestBookingService({ client, env: VCC }).simulateCancel({ bookingId: 3660857 });
    assert.equal(simulated.simulated, true);
    assert.equal(simulated.cancelled, false, 'status "Cancelled" in a simulation does not mean cancelled');
    assert.deepEqual(simulated.penalty, { amount: 71.82, currency: 'USD' });
    client.cancelBooking = async () => ({ ok: true, data: answer(0) });
    const real = await createHyperguestBookingService({ client, env: VCC }).simulateCancel({ bookingId: 3660857 });
    assert.equal(real.simulated, false);
    assert.equal(real.cancelled, true, 'no simulation flag: treat as really cancelled');
});

test('booking list statuses as HyperGuest sends them', async () => {
    const { supplierState } = require('../services/hyperguestCheckoutBooking');
    const client = stubClient({ create: async () => ({}) });
    client.listBookings = async () => ({ ok: true, data: { content: { bookings: [
        { status: 'Confirmed', bookingId: 3660850, reference: { agency: 'PS-HG-20261203-FDA447DB' } },
        { status: 'Cancelled', bookingId: 3660860, reference: { agency: 'PS-HG-20261203-4114187F' } }
    ] } } });
    const service = createHyperguestBookingService({ client, env: VCC });
    const confirmed = await service.findBooking('PS-HG-20261203-FDA447DB');
    assert.deepEqual([confirmed.bookingId, confirmed.status, supplierState(confirmed.status)], [3660850, 'confirmed', 'confirmed']);
    const cancelled = await service.findBooking('PS-HG-20261203-4114187F');
    assert.deepEqual([cancelled.bookingId, supplierState(cancelled.status)], [3660860, 'cancelled']);
    assert.equal((await service.findBooking('PS-HG-20261203-00000000')).booking, null);
});
