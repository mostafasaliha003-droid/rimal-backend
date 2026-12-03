'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const KEY = 'a'.repeat(64);
process.env.PAYMENT_BOOKING_ENCRYPTION_KEY = KEY;
process.env.HYPERGUEST_API_TOKEN = 'test-token-0123456789abcdef';

const payment = require('../services/paymentService');
const catalog = require('../services/hyperguestCatalog');
const rates = require('../services/hyperguestRates');
const checkoutBooking = require('../services/hyperguestCheckoutBooking');
const suppliers = require('../services/checkoutSuppliers');
const postBooking = require('../services/postBookingService');

const ENV = { PAYMENT_BOOKING_ENCRYPTION_KEY: KEY, HYPERGUEST_API_TOKEN: 'test-token-0123456789abcdef', HYPERGUEST_ENABLED: 'true', PRIVATE_MEMBERSHIP_ENABLED: 'true' };

function offer({ roomId = 1, ratePlanId = 10, pax = { adults: 2, children: [] }, net = 100, bar = null, displayNet = net, rate = 1,
    currency = 'USD', displayCurrency = currency, policies = [], nonRefundable = false, board = 'BB', available = 5 } = {}) {
    return {
        propertyId: 19912, roomId, roomName: `Room ${roomId}`, searchedPax: pax, availableRooms: available, ratePlanId,
        ratePlanCode: `RP${ratePlanId}`, ratePlanName: 'Flexible', isPackageRate: false, board: { code: board },
        prices: { currency, net, bar }, display: { currency: displayCurrency, net: displayNet, bar: bar == null ? null : bar * rate, rate, nightlyNet: [displayNet / 2, displayNet / 2] },
        taxes: { items: [{ name: 'City tax', amount: 5, searchAmount: 5 * rate, includedInPrice: false }] },
        remarks: ['Shown before and after booking'],
        cancellation: { nonRefundable, refundable: !nonRefundable, schedule: policies },
        supplierSelection: { roomId, ratePlanId, expectedPrice: { amount: net, currency } }
    };
}

test('HyperGuest hotel IDs live in their own range and never collide with RateHawk', () => {
    assert.equal(catalog.hidFor(19912), 9000019912);
    assert.equal(catalog.propertyIdFromHid('9000019912'), 19912);
    assert.equal(catalog.isHyperguestHid(10004834), false);
    assert.equal(catalog.isHyperguestHid(9000000000), false);
    assert.equal(catalog.hyperguestEnabled({ HYPERGUEST_ENABLED: 'true' }), false, 'no token, not enabled');
    assert.equal(catalog.hyperguestEnabled(ENV), true);
    assert.equal(catalog.hyperguestEnabled({ ...ENV, PRIVATE_MEMBERSHIP_ENABLED: 'false' }), false, 'never without the sign-in gate');
    assert.equal(catalog.hyperguestBookingEnabled(ENV), false, 'booking has its own switch');
    assert.deepEqual(catalog.configuredPropertyIds({}), [19912]);
    assert.deepEqual(catalog.configuredPropertyIds({ HYPERGUEST_ENV: 'live', HYPERGUEST_PROPERTY_IDS: '5, 6,x' }), [5, 6]);
});

test('static content becomes RateHawk-shaped hotel content (photos, facilities, times, room photos)', () => {
    const document = catalog.hotelDocument({
        id: 19912, name: 'Certification Property (Test only)', rating: 5, isTest: 1,
        coordinates: { latitude: 39.7, longitude: -89.7 },
        location: { countryCode: 'us', city: { name: 'Springfield' }, address: 'the simpsons road 29', postcode: '30000' },
        settings: { timezone: 'America/Kentucky/Louisville', currency: 'USD', checkIn: '15:00', checkOut: '11:00', maxInfantAge: 3 },
        descriptions: [{ language: 'en_US', type: 'general', description: 'Certification only.' }],
        images: [
            { type: 'logo', priority: 50, uri: 'https://hg-static.hyperguest.com/19912/images/logo.jpg' },
            { type: 'photo', priority: 10, uri: 'https://hg-static.hyperguest.com/19912/images/a.jpg' },
            { type: 'photo', priority: 90, uri: 'https://hg-static.hyperguest.com/19912/images/b.jpg' },
            { type: 'photo', priority: 99, uri: 'https://elsewhere.example/c.jpg' }
        ],
        facilities: [{ type: 'hotel', name: 'Outdoor pool', category: 'Wellness' }, { type: 'room', name: 'Bathroom', category: 'Bathroom' }],
        rooms: [{ id: 31446, name: 'Single Room', beds: [{ type: 'Double', quantity: 1 }], images: [{ uri: 'https://hg-static.hyperguest.com/19912/images/r.jpg' }] }]
    });
    assert.equal(document.hid, '9000019912');
    assert.equal(document.provider, 'hyperguest');
    assert.equal(document.hotelId, 'hyperguest:19912');
    assert.deepEqual(document.staticData.images, ['https://hg-static.hyperguest.com/19912/images/b.jpg', 'https://hg-static.hyperguest.com/19912/images/a.jpg']);
    assert.deepEqual(document.staticData.amenity_groups, [{ group_name: 'Wellness', amenities: ['Outdoor pool'], non_free_amenities: [] }]);
    assert.equal(document.staticData.check_in_time, '15:00:00');
    assert.equal(document.staticData.country_code, 'US');
    assert.deepEqual(document.staticData.room_groups[0].rg_ext, catalog.roomIdentityFor(31446));
    assert.equal(document.staticData.hyperguest.rooms['31446'].bedding, '1 × Double');
    assert.ok(document.searchTokens.length > 0);
});

test('hotel local deadlines become UTC (Louisville midnight = 05:00 UTC in winter)', () => {
    assert.equal(new Date(rates.hotelLocalToUtc('2027-01-18T00:00', 'America/Kentucky/Louisville')).toISOString(), '2027-01-18T05:00:00.000Z');
    assert.equal(new Date(rates.hotelLocalToUtc('2027-07-18T00:00', 'America/Kentucky/Louisville')).toISOString(), '2027-07-18T04:00:00.000Z');
    assert.equal(new Date(rates.hotelLocalToUtc('2027-01-18T12:00', 'Asia/Dubai')).toISOString(), '2027-01-18T08:00:00.000Z');
    // An unknown zone gives the earliest possible moment, never a later deadline.
    assert.equal(new Date(rates.hotelLocalToUtc('2027-01-18T14:00', 'Not/AZone')).toISOString(), '2027-01-18T00:00:00.000Z');
});

test('several rooms: penalties add up per window and free cancellation ends at the first penalty', () => {
    const first = offer({ net: 100, policies: [{ fromLocal: '2027-01-18T00:00', penaltyAmount: 20 }, { fromLocal: '2027-01-20T00:00', penaltyAmount: 100 }] });
    const second = offer({ roomId: 2, net: 50, policies: [{ fromLocal: '2027-01-19T00:00', penaltyAmount: 50 }] });
    const result = rates.cancellationPenalties([first, second], 'UTC');
    assert.equal(result.free_cancellation_before, '2027-01-18T00:00:00');
    assert.deepEqual(result.policies.map(policy => [policy.start_at, policy.end_at, policy.amount_charge]), [
        [null, '2027-01-18T00:00:00', '0.00'],
        ['2027-01-18T00:00:00', '2027-01-19T00:00:00', '20.00'],
        ['2027-01-19T00:00:00', '2027-01-20T00:00:00', '70.00'],
        ['2027-01-20T00:00:00', null, '150.00']
    ]);
    const nonRefundable = rates.cancellationPenalties([offer({ net: 80, nonRefundable: true })], 'UTC');
    assert.equal(nonRefundable.free_cancellation_before, null);
    assert.deepEqual(nonRefundable.policies, [{ start_at: null, end_at: null, amount_charge: '80.00', amount_show: '80.00' }]);
});

test('a fixed penalty in another currency, or of an unknown kind, counts as the whole room', () => {
    const result = rates.cancellationPenalties([offer({ net: 100, policies: [{ fromLocal: '2027-01-18T00:00', penaltyAmount: 10, currency: 'EUR' }] })], 'UTC');
    assert.equal(result.policies[1].amount_charge, '100.00');
});

test('rooms are combined per requested room; enough rooms of a type must be free', () => {
    const rooms = [{ adults: 2, childrenAges: [] }, { adults: 2, childrenAges: [] }];
    assert.equal(rates.combinations([offer({ available: 1 })], rooms).length, 0);
    assert.equal(rates.combinations([offer({ available: 2 })], rooms).length, 1);
    const mixed = [{ adults: 1, childrenAges: [8] }, { adults: 2, childrenAges: [1] }];
    const combos = rates.combinations([
        offer({ roomId: 1, pax: { adults: 1, children: [8] }, net: 60 }),
        offer({ roomId: 2, pax: { adults: 2, children: [1] }, net: 90 })
    ], mixed);
    assert.equal(combos.length, 1);
    assert.deepEqual(combos[0].map(item => item.roomId), [1, 2]);
});

test('a rate is priced in the guest currency, below BAR unless BAR is enforced, and the floor only binds HyperGuest rates', () => {
    const criteria = { rooms: [{ adults: 2, childrenAges: [] }] };
    const hotel = { staticData: { hyperguest: { timezone: 'UTC', rooms: {} } } };
    // Default (CUG): net + 7%, even below BAR.
    const cug = rates.buildRate([offer({ net: 100, displayNet: 367.25, rate: 3.6725, bar: 120, displayCurrency: 'AED' })], { hotel, criteria, currency: 'AED' });
    assert.equal(cug.payment_options.payment_types[0].customer_price_floor, '392.96');
    assert.deepEqual(payment.customerPrice(cug), { amount: 392.96, currency: 'AED' });
    const belowBar = rates.buildRate([offer({ net: 100, displayNet: 367.25, rate: 3.6725, bar: 120, displayCurrency: 'AED' })], { hotel, criteria, currency: 'AED', enforceBar: true });
    const type = belowBar.payment_options.payment_types[0];
    assert.equal(type.currency_code, 'AED');
    assert.equal(type.amount, '367.25');
    assert.equal(type.customer_price_floor, '440.70');
    assert.deepEqual(payment.customerPrice(belowBar), { amount: 440.7, currency: 'AED' });
    assert.equal(belowBar.meal, 'breakfast');
    assert.deepEqual(belowBar.remarks, ['Shown before and after booking']);
    assert.match(belowBar.book_hash, /^h-hg1-/);
    const aboveBar = rates.buildRate([offer({ net: 100, bar: 101 })], { hotel, criteria, currency: 'USD', enforceBar: true });
    assert.deepEqual(payment.customerPrice(aboveBar), { amount: 107, currency: 'USD' });
    // Someone else's rate with a "floor" field is priced as usual.
    const foreign = { payment_options: { payment_types: [{ type: 'deposit', amount: '100', currency_code: 'USD', customer_price_floor: '999' }] } };
    assert.deepEqual(payment.customerPrice(foreign), { amount: 107, currency: 'USD' });
});

test('the signed context rejects tampering, expiry and the wrong step', () => {
    const rate = { book_hash: 'h-hg1-abc', room_name: 'Room' };
    const info = { original_request_params: {}, hotels: [{ hid: 9000019912, rates: [rate] }], hyperguest: { rooms: [{ adults: 1 }] } };
    const token = rates.issueContext(info, 'hotelpage', { env: ENV, now: 1000 });
    assert.equal(rates.readContext(token, 'h-hg1-abc', { env: ENV, now: 2000 }).context_kind, 'hotelpage');
    assert.throws(() => rates.readContext(token, 'h-hg1-abd', { env: ENV, now: 2000 }), { code: 'offer_context_expired_or_changed' });
    assert.throws(() => rates.readContext(token, 'h-hg1-abc', { env: ENV, now: 1000 + rates.CONTEXT_TTL_MS }), { code: 'offer_context_expired_or_changed' });
    assert.throws(() => rates.readContext(token, 'h-hg1-abc', { env: ENV, now: 2000, kinds: ['prebook'] }), { code: 'offer_context_expired_or_changed' });
    const [body, signature] = token.split('.');
    const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(body, 'base64url')), info: { ...info, hyperguest: { rooms: [{ adults: 9 }] } } })).toString('base64url');
    assert.throws(() => rates.readContext(`${forged}.${signature}`, 'h-hg1-abc', { env: ENV, now: 2000 }), { code: 'offer_context_expired_or_changed' });
    assert.throws(() => rates.readContext(token, 'h-hg1-abc', { env: { ...ENV, HYPERGUEST_API_TOKEN: 'other-token' }, now: 2000 }),
        { code: 'offer_context_expired_or_changed' }, 'another HyperGuest account cannot use it');
});

function pageFixture() {
    const searchData = { results: [{ propertyId: 19912, remarks: ['General message'], rooms: [{
        roomId: 31447, roomName: 'Double room', searchedPax: { adults: 2, children: [] }, numberOfAvailableRooms: 3,
        ratePlans: [{ ratePlanId: 865905, ratePlanCode: 'FLEX-BB', ratePlanName: 'Flex', board: 'BB', remarks: [],
            prices: { net: { price: 100, currency: 'USD', taxes: [] }, bar: { price: 110, currency: 'USD' }, fees: [] },
            cancellationPolicies: [{ daysBefore: 2, penaltyType: 'percent', amount: 50, cancellationDeadlineHour: '00:00' }],
            nightlyBreakdown: [{ prices: { net: { price: 50 } } }, { prices: { net: { price: 50 } } }] }]
    }] }] };
    const client = { search: async () => ({ ok: true, data: searchData }) };
    const hotel = { hid: '9000019912', staticData: { name: 'Certification Property', hyperguest: { propertyId: 19912, timezone: 'UTC', rooms: {} } } };
    return { client, hotel };
}

test('hotel page → prebook: a lower HyperGuest price keeps the price the guest saw', async () => {
    const { client, hotel } = pageFixture();
    let prebookRequest;
    const bookings = { preBook: async request => {
        prebookRequest = request;
        return { ok: true, rooms: [{ ...request.rooms[0].selection, expectedPrice: { amount: 95, currency: 'USD' } }],
            changes: [{ direction: 'lower' }], requiresCustomerConfirmation: false };
    } };
    const service = rates.createHyperguestRates({ client, env: ENV, bookings, now: () => Date.parse('2026-12-03T10:00:00Z') });
    const page = await service.hotelPage(hotel, { checkin: '2027-01-20', checkout: '2027-01-22', guests: [{ adults: 2 }], residency: 'ae', currency: 'USD' });
    assert.equal(page.rates.length, 1);
    const rate = page.rates[0];
    assert.equal(rate.customer_display_amount, 107, 'net + 7%, below BAR 110 (BAR not enforced)');
    assert.equal(rate.payment_options.payment_types[0].cancellation_penalties.free_cancellation_before, '2027-01-18T00:00:00');
    const result = await service.prebook(rate.book_hash, rate.offer_context);
    assert.equal(prebookRequest.propertyId, 19912);
    assert.equal(prebookRequest.nationality, 'AE');
    const prebooked = result.hotels[0].rates[0];
    assert.match(prebooked.book_hash, /^p-hg1-/);
    assert.equal(prebooked.customer_display_amount, 107);
    assert.equal(result.changes.price_changed, false);
    const context = service.readContext(result.prebook_context, prebooked.book_hash, ['prebook']);
    assert.equal(context.hyperguest.rooms[0].selection.expectedPrice.amount, 95);
});

test('prebook failures: unavailable or dearer = rate gone (409); account problems = temporary (502)', async () => {
    const { client, hotel } = pageFixture();
    const answer = { current: null };
    const bookings = { preBook: async () => answer.current };
    const service = rates.createHyperguestRates({ client, env: ENV, bookings });
    const page = await service.hotelPage(hotel, { checkin: '2027-01-20', checkout: '2027-01-22', guests: [{ adults: 2 }], currency: 'USD' });
    const { book_hash: hash, offer_context: token } = page.rates[0];
    answer.current = { ok: false, response: { httpStatus: 400 }, error: { code: 'BN.500' } };
    await assert.rejects(service.prebook(hash, token), { code: 'rate_not_found', httpStatus: 409 });
    answer.current = { ok: false, response: { httpStatus: 400 }, error: { code: 'BN.506' } };
    await assert.rejects(service.prebook(hash, token), { code: 'hyperguest_prebook_unavailable', httpStatus: 502 });
    answer.current = { ok: true, rooms: [], requiresCustomerConfirmation: true };
    await assert.rejects(service.prebook(hash, token), { code: 'rate_changed' });
});

test('booking request: adults then children in searched age order, guest contact, special requests', () => {
    const record = { hyperguest_booking: { propertyId: 19912, checkIn: '2027-01-20', checkOut: '2027-01-22', nationality: 'AE', currency: 'USD',
        agencyReference: 'PS-HG-1', rooms: [{ adults: 2, childrenAges: [8, 1], selection: { roomId: 1, ratePlanId: 2, expectedPrice: { amount: 10, currency: 'USD' } } }] } };
    const details = { user: { email: 'guest@example.com', phone: '+971500000000', comment: 'Late arrival' }, rooms: [{ guests: [
        { first_name: 'Baby', last_name: 'One', is_child: true, age: 1 },
        { first_name: 'Lead', last_name: 'Guest', is_child: false, gender: 'female' },
        { first_name: 'Kid', last_name: 'Eight', is_child: true, age: 8 },
        { first_name: 'Second', last_name: 'Adult', is_child: false }
    ] }] };
    const request = checkoutBooking.bookingRequest(record, details);
    assert.deepEqual(request.rooms[0].guestNames.map(name => name.first), ['Lead', 'Second', 'Kid', 'Baby']);
    assert.equal(request.leadGuest.title, 'MS');
    assert.equal(request.leadGuest.email, 'guest@example.com');
    assert.equal(request.agencyReference, 'PS-HG-1');
    assert.deepEqual(request.specialRequests, ['Late arrival']);
    assert.equal(request.acceptChanges, false);
});

function reconcileContext(log) {
    return {
        claim: async (record, fields, conditions, leaseMs) => { log.push(['claim', fields.state, leaseMs]); return { ...record, ...fields }; },
        release: async (record, fields) => { log.push(['release', fields.state || record.state, fields.action_required || null]); },
        confirm: async (record, partnerOrderId) => { log.push(['confirm', partnerOrderId]); },
        fail: async (record, error) => { log.push(['fail', error]); },
        decryptDetails: () => ({ user: { email: 'g@example.com', phone: '+971500000000' }, rooms: [{ guests: [{ first_name: 'A', last_name: 'B' }] }] }),
        followUp: ms => new Date(Date.now() + ms)
    };
}
const paidRecord = { reference: 'r1', state: 'payment_verified', hyperguest_booking: { propertyId: 19912, checkIn: '2027-01-20', checkOut: '2027-01-22',
    agencyReference: 'PS-HG-1', rooms: [{ adults: 1, childrenAges: [], selection: {} }] } };

for (const [label, result, expected] of [
    ['confirmed booking', { status: 'confirmed', bookingId: 4321 }, ['confirm', 'HG-4321']],
    ['refused prebook → full refund', { status: 'failed', stage: 'prebook' }, ['fail', 'supplier_rate_unavailable']],
    ['refused create → full refund', { status: 'failed', stage: 'book' }, ['fail', 'supplier_booking_failed']],
    ['unknown outcome → stays pending, never refunded', { status: 'unknown' }, ['release', 'booking_pending', 'verify_hyperguest_booking']]
]) {
    test(`after payment: ${label}`, async () => {
        const log = [];
        const service = checkoutBooking.createHyperguestCheckoutBooking({ bookings: { book: async () => result }, log: {} });
        await service.reconcile(paidRecord, reconcileContext(log));
        await checkoutBooking.settleInFlight();
        assert.deepEqual(log[0], ['claim', 'booking_pending', checkoutBooking.CREATE_LEASE_MS]);
        assert.deepEqual(log[1], expected);
    });
}

test('an unknown booking is settled from the list; missing after 30 minutes goes to staff, not to a refund', async () => {
    const started = Date.parse('2026-12-03T10:00:00Z');
    const pending = { ...paidRecord, state: 'booking_pending', hyperguest_create_started_at: new Date(started) };
    const run = async (found, minutes) => {
        const log = [];
        const service = checkoutBooking.createHyperguestCheckoutBooking({ bookings: { findBooking: async () => found }, now: () => started + minutes * 60000, log: {} });
        await service.reconcile(pending, reconcileContext(log));
        return log[0];
    };
    assert.deepEqual(await run({ ok: true, booking: { bookingId: 9 }, bookingId: 9, status: 'Confirmed' }, 5), ['confirm', 'HG-9']);
    assert.deepEqual(await run({ ok: true, booking: null }, 5), ['release', 'booking_pending', null]);
    assert.deepEqual(await run({ ok: true, booking: null }, 31), ['release', 'manual_review', 'verify_hyperguest_booking']);
    assert.deepEqual(await run({ ok: true, booking: { bookingId: 9 }, bookingId: 9, status: 'Cancelled' }, 5), ['release', 'manual_review', 'review_supplier_cancellation']);
    assert.deepEqual(await run({ ok: false }, 5), ['release', 'booking_pending', null]);
});

test('records are bound to the supplier account they were made with', () => {
    const identity = suppliers.hyperguestIdentity(ENV);
    assert.ok(identity);
    assert.notEqual(identity, suppliers.hyperguestIdentity({ ...ENV, HYPERGUEST_ENV: 'live' }));
    assert.equal(suppliers.sameSupplierAccount({ supplier: 'hyperguest', supplier_identity: identity }, ENV), true);
    assert.equal(suppliers.sameSupplierAccount({ supplier: 'hyperguest', supplier_identity: identity }, { ...ENV, HYPERGUEST_API_TOKEN: 'x' }), false);
    assert.equal(suppliers.supplierOf({}), 'ratehawk');
});

test('HyperGuest cancellation: simulate first; a higher penalty stops it; a lost answer stays pending', async () => {
    const checkout = { supplier_payment: { amount: '367.25', currency_code: 'AED' }, prebook_snapshot: { cancellation_info: { policies: [] } },
        hyperguest_booking: { rooms: [{ selection: { expectedPrice: { amount: 100, currency: 'USD' } } }] } };
    assert.deepEqual(postBooking.hyperguestPenaltyInBilling(checkout, { amount: '73.45', currency_code: 'AED' }), { amount: 20, currency: 'USD' });
    const accepted = { amount: '73.45', currency_code: 'AED' };
    const service = (penalty, status) => ({ simulateCancel: async () => ({ ok: true, penalty }), cancel: async () => ({ status }) });
    assert.deepEqual(await postBooking.submitHyperguestCancellation('HG-5', checkout, accepted, { service: service({ amount: 50, currency: 'USD' }, 'cancelled') }),
        { success: false, pending: false, error: 'cancellation_penalty_changed' });
    assert.deepEqual(await postBooking.submitHyperguestCancellation('HG-5', checkout, accepted, { service: service({ amount: 20, currency: 'USD' }, 'cancelled') }),
        { success: true, pending: false });
    assert.deepEqual(await postBooking.submitHyperguestCancellation('HG-5', checkout, accepted, { service: service(null, 'unknown') }),
        { success: false, pending: true, error: 'supplier_outcome_unknown' });
    assert.deepEqual(await postBooking.submitHyperguestCancellation('HG-5', checkout, accepted, { service: service(null, 'not_cancelled') }),
        { success: false, pending: false, error: 'supplier_cancellation_refused' });
    // A "simulation" HyperGuest did not mark as one may have cancelled for real.
    let cancelCalled = false;
    assert.deepEqual(await postBooking.submitHyperguestCancellation('HG-5', checkout, accepted, { service: {
        simulateCancel: async () => ({ ok: true, simulated: false, cancelled: true, penalty: { amount: 0, currency: 'USD' } }),
        cancel: async () => { cancelCalled = true; return { status: 'not_cancelled' }; } } }), { success: true, pending: false });
    assert.equal(cancelCalled, false);
    assert.equal(postBooking.cancellationEnabledFor({ supplier: 'hyperguest' }, ENV), false);
    assert.equal(postBooking.cancellationEnabledFor({ supplier: 'hyperguest' }, { ...ENV, HYPERGUEST_BOOKING_ENABLED: 'true' }), true);
});
