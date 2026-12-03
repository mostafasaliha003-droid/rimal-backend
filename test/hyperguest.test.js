'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createHyperguestClient, guestsParam, maskSecrets, searchParams } = require('../services/hyperguestClient');
const { normalizeSearchResult, cancellationOf, customerPriceFor, taxesOf } = require('../services/hyperguestOffers');
const { createHyperguestBookingService, paymentDetailsFrom, buildPreBookPayload } = require('../services/hyperguestBookingService');

const TOKEN = 'test-token-0123456789abcdef';
const ENV = { HYPERGUEST_API_TOKEN: TOKEN };
const silent = { info() {} };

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

test('customer price never goes below BAR', () => {
    assert.deepEqual(customerPriceFor({ net: 188.12, bar: 228 }, { markupPercent: 10 }), { amount: 228, basis: 'bar_floor' });
    assert.deepEqual(customerPriceFor({ net: 122.27, bar: 135.86 }, { markupPercent: 15 }), { amount: 140.61, basis: 'net_plus_markup' });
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
    assert.equal(offers[0].prices.customer, 83.6);
    assert.deepEqual(offers[0].supplierSelection.expectedPrice, { amount: 75.24, currency: 'USD' });
});

test('prebook payload echoes the exact room, rate and price', () => {
    const payload = buildPreBookPayload(bookingRequest);
    assert.deepEqual(payload.search.pax, [{ adults: 2, children: [8, 1] }]);
    assert.deepEqual(payload.rooms, [selection]);
    assert.deepEqual(payload.search.dates, { from: '2027-01-20', to: '2027-01-22' });
});

test('payment is behind a switch: external by default, our VCC with charge=false when enabled', () => {
    assert.deepEqual(paymentDetailsFrom({}), { type: 'external' });
    assert.throws(() => paymentDetailsFrom({ HYPERGUEST_PAYMENT_MODE: 'credit_card' }), { code: 'hyperguest_vcc_unavailable' });
    const card = paymentDetailsFrom({ HYPERGUEST_PAYMENT_MODE: 'credit_card', HYPERGUEST_VCC_NUMBER: '4111111111111111', HYPERGUEST_VCC_CVV: '123',
        HYPERGUEST_VCC_EXPIRY_MONTH: '12', HYPERGUEST_VCC_EXPIRY_YEAR: '2030', HYPERGUEST_VCC_HOLDER_FIRST: 'Remal', HYPERGUEST_VCC_HOLDER_LAST: 'Group' });
    assert.equal(card.type, 'credit_card');
    assert.equal(card.charge, false);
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
    const service = createHyperguestBookingService({ client, env: {}, sleep: async () => {}, settleDelayMs: 0 });
    const result = await service.book(bookingRequest);
    assert.equal(result.status, 'confirmed');
    assert.equal(result.source, 'booking_list');
    assert.equal(result.bookingId, 777);
});

test('if the booking list never shows it, the outcome stays unknown (not failed)', async () => {
    const client = stubClient({ create: async () => { throw Object.assign(new Error('x'), { code: 'hyperguest_request_timeout', outcomeUnknown: true }); } });
    const service = createHyperguestBookingService({ client, env: {}, sleep: async () => {}, settleAttempts: 3, settleDelayMs: 0 });
    const result = await service.book(bookingRequest);
    assert.equal(result.status, 'unknown');
    assert.equal(client.listCalls, 3);
});

test('a price change at prebook needs the customer to confirm before booking', async () => {
    let created = false;
    const client = stubClient({ create: async () => { created = true; return { ok: true, data: {} }; } });
    client.preBook = async () => ({ ok: true, data: { content: { rooms: [{ roomId: 31447, ratePlanId: 865905, price: { amount: 80, currency: 'USD' } }] } } });
    const service = createHyperguestBookingService({ client, env: {} });
    const result = await service.book({ ...bookingRequest, acceptChanges: false });
    assert.equal(result.status, 'needs_customer_confirmation');
    assert.deepEqual(result.changes[0], { room: 1, field: 'price', from: 75.24, to: 80, currency: 'USD' });
    assert.equal(created, false);
});

test('booking create sends prebook price, guests with birth dates and our agency reference', async () => {
    let sent;
    const client = stubClient({ create: async payload => { sent = payload; return { ok: true, data: { content: { bookingId: 55, status: 'Confirmed' } } }; } });
    const service = createHyperguestBookingService({ client, env: {} });
    const result = await service.book(bookingRequest);
    assert.equal(result.status, 'confirmed');
    assert.equal(result.bookingId, 55);
    assert.match(sent.reference.agency, /^PS-HG-\d{8}-[0-9A-F]{8}$/);
    assert.deepEqual(sent.paymentDetails, { type: 'external' });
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
