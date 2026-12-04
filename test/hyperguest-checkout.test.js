'use strict';

// HyperGuest through the real checkout preflight: hotel page -> prebook -> Ziina
// intent, with the store, the supplier and Ziina replaced by fixtures.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const mongoose = require('mongoose');

const KEY = 'b'.repeat(64);
const ENV = {
    PAYMENT_BOOKING_ENCRYPTION_KEY: KEY, HYPERGUEST_API_TOKEN: 'fixture-hyperguest-token', HYPERGUEST_ENABLED: 'true', PRIVATE_MEMBERSHIP_ENABLED: 'true',
    HYPERGUEST_BOOKING_ENABLED: 'true', ZIINA_TEST_MODE: 'true', RIMAL_AUTH_REALM: 'fixture-staging'
};

const store = require('../models/CheckoutAttempt');
const payment = require('../services/paymentService');
const ziina = require('../services/ziinaClient');
const checkout = require('../services/checkoutProcessService');
const { createHyperguestRates } = require('../services/hyperguestRates');
const { hyperguestIdentity } = require('../services/checkoutSuppliers');

const identity = { role: 'user', subject: 'fixture-owner', realm: 'fixture-staging' };

function environment(context) {
    const saved = Object.fromEntries(Object.keys(ENV).map(key => [key, process.env[key]]));
    Object.assign(process.env, ENV);
    context.after(() => { for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });
    const descriptor = Object.getOwnPropertyDescriptor(mongoose.connection, 'readyState');
    Object.defineProperty(mongoose.connection, 'readyState', { configurable: true, get: () => 1 });
    context.after(() => { if (descriptor) Object.defineProperty(mongoose.connection, 'readyState', descriptor); else delete mongoose.connection.readyState; });
    context.mock.method(payment, 'isCheckoutReady', () => true);
    const records = new Map();
    let record;
    context.mock.method(store, 'findById', id => ({ lean: async () => records.has(id) ? structuredClone(records.get(id)) : null }));
    context.mock.method(store, 'create', async value => { record = structuredClone(value); records.set(record._id, record); return structuredClone(record); });
    context.mock.method(store, 'findOneAndUpdate', (filter, update) => ({ lean: async () => {
        const current = records.get(filter._id);
        if (!current || current.state !== filter.state) return null;
        Object.assign(current, structuredClone(update.$set));
        return structuredClone(current);
    } }));
    context.mock.method(store, 'updateOne', async (filter, update) => {
        const current = records.get(filter._id);
        if (!current || current.state !== filter.state) return { matchedCount: 0 };
        Object.assign(current, structuredClone(update.$set || {}));
        for (const field of Object.keys(update.$unset || {})) delete current[field];
        return { matchedCount: 1 };
    });
    const intent = context.mock.method(ziina, 'createIntent', async data => ({ id: `intent-${data.amount}`, accountId: 'fixture-account',
        operationId: crypto.randomUUID(), redirectUrl: 'https://pay.ziina.com/test', status: 'pending' }));
    return { intent, get record() { return record; } };
}

const searchData = { results: [{ propertyId: 19912, remarks: ['General message shown before and after booking'], rooms: [{
    roomId: 31447, roomName: 'Double room', searchedPax: { adults: 1, children: [5] }, numberOfAvailableRooms: 3,
    ratePlans: [{ ratePlanId: 865905, ratePlanCode: 'FLEX-BB', ratePlanName: 'Flex', board: 'BB', remarks: [],
        prices: { net: { price: 100, currency: 'USD', taxes: [] }, bar: { price: 110, currency: 'USD' }, fees: [] },
        cancellationPolicies: [{ daysBefore: 2, penaltyType: 'percent', amount: 50, cancellationDeadlineHour: '00:00' }],
        nightlyBreakdown: [{ prices: { net: { price: 50 } } }, { prices: { net: { price: 50 } } }] }]
}] }] };

async function prebookedOffer(context) {
    const client = { search: async () => ({ ok: true, data: searchData }) };
    const bookings = { preBook: async request => ({ ok: true, rooms: request.rooms.map(room => room.selection), changes: [], requiresCustomerConfirmation: false }) };
    const rates = createHyperguestRates({ client, env: process.env, bookings });
    const hotel = { hid: '9000019912', staticData: { name: 'Certification Property', hyperguest: { propertyId: 19912, timezone: 'UTC', rooms: {} } } };
    const page = await rates.hotelPage(hotel, { checkin: '2099-10-15', checkout: '2099-10-17', guests: [{ adults: 1, children: [5] }], residency: 'ae', currency: 'USD' });
    const prebooked = await rates.prebook(page.rates[0].book_hash, page.rates[0].offer_context);
    // The checkout service builds its own rates helper; give it the same fixtures.
    const module = require('../services/hyperguestRates');
    context.mock.method(module, 'createHyperguestRates', () => rates);
    return { page, prebooked, rate: prebooked.hotels[0].rates[0] };
}

function input(rate, context, extra = {}) {
    return {
        hid: 9000019912, book_hash: rate.book_hash, roomName: rate.room_name, hotelName: 'Certification Property',
        checkin: '2099-10-15', checkout: '2099-10-17', currency: 'USD', total: rate.customer_display_amount,
        guests: [{ adults: 1, children: [5] }], prebook_context: context,
        guest: { firstName: 'Test', lastName: 'Guest', email: 'guest@example.com', phone: '+971500000000', specialRequests: 'High floor' },
        rooms: [{ guests: [{ firstName: 'Test', lastName: 'Guest', is_child: false }, { firstName: 'Kid', lastName: 'Guest', is_child: true, age: 5 }] }],
        ...extra
    };
}

test('a HyperGuest room goes from prebook to a Ziina payment at the price the guest saw (below BAR, CUG)', async context => {
    const scenario = environment(context);
    const { prebooked, rate } = await prebookedOffer(context);
    assert.equal(rate.customer_display_amount, 107);
    const result = await checkout.createCheckout(input(rate, prebooked.prebook_context), crypto.randomUUID(), '192.0.2.10', identity);
    assert.equal(result.status, 'awaiting_payment');
    assert.equal(result.payment_url, 'https://pay.ziina.com/test');
    assert.equal(scenario.intent.mock.calls[0].arguments[0].amount, 107);
    const record = scenario.record;
    assert.equal(record.supplier, 'hyperguest');
    assert.equal(record.supplier_identity, hyperguestIdentity(process.env));
    assert.equal(record.amount_minor, 10700);
    assert.equal(record.hyperguest_booking.propertyId, 19912);
    assert.match(record.hyperguest_booking.agencyReference, /^PS-HG-\d{8}-[0-9A-F]{8}$/);
    assert.deepEqual(record.hyperguest_booking.rooms[0].selection.expectedPrice, { amount: 100, currency: 'USD' });
    assert.deepEqual(record.hyperguest_booking.remarks, ['General message shown before and after booking']);
    assert.equal(record.prebook_snapshot.cancellation_info.policies.length, 2);
    assert.equal(record.booking_process_id, undefined, 'no RateHawk booking form');
    assert.equal(JSON.stringify(record).includes('guest@example.com'), false, 'guest details are encrypted');
});

test('with HYPERGUEST_ENFORCE_BAR=true checkout charges BAR, not less', async context => {
    const scenario = environment(context);
    process.env.HYPERGUEST_ENFORCE_BAR = 'true';
    context.after(() => { delete process.env.HYPERGUEST_ENFORCE_BAR; });
    const { prebooked, rate } = await prebookedOffer(context);
    assert.equal(rate.customer_display_amount, 110);
    await checkout.createCheckout(input(rate, prebooked.prebook_context), crypto.randomUUID(), '192.0.2.10', identity);
    assert.equal(scenario.intent.mock.calls[0].arguments[0].amount, 110);
    assert.equal(scenario.record.amount_minor, 11000);
});

test('HyperGuest checkout refuses a changed total, another room, and is off unless booking is switched on', async context => {
    const scenario = environment(context);
    const { prebooked, rate } = await prebookedOffer(context);
    await assert.rejects(checkout.createCheckout(input(rate, prebooked.prebook_context, { total: 100 }), crypto.randomUUID(), '192.0.2.10', identity),
        { code: 'rate_changed' });
    await assert.rejects(checkout.createCheckout(input(rate, prebooked.prebook_context, { roomName: 'Suite' }), crypto.randomUUID(), '192.0.2.10', identity),
        { code: 'offer_identity_mismatch' });
    await assert.rejects(checkout.createCheckout(input(rate, prebooked.prebook_context, { guests: [{ adults: 1, children: [6] }],
        rooms: [{ guests: [{ firstName: 'Test', lastName: 'Guest', is_child: false }, { firstName: 'Kid', lastName: 'Guest', is_child: true, age: 6 }] }] }),
    crypto.randomUUID(), '192.0.2.10', identity), { code: 'offer_identity_mismatch' });
    assert.equal(scenario.intent.mock.callCount(), 0);
    process.env.HYPERGUEST_BOOKING_ENABLED = 'false';
    await assert.rejects(checkout.createCheckout(input(rate, prebooked.prebook_context), crypto.randomUUID(), '192.0.2.10', identity),
        { code: 'checkout_unavailable' });
});

test('the website payment quote accepts a HyperGuest room and checkout charges the quoted AED amount', async context => {
    const scenario = environment(context);
    const { page, prebooked, rate } = await prebookedOffer(context);
    const fx = require('../services/checkoutCurrencyService');
    const rows = [{ base: 'USD', quote: 'AED', date: new Date().toISOString().slice(0, 10), rate: '3.6725' }];
    const fetcher = async () => ({ ok: true, json: async () => rows });
    const quoteInput = ctx => ({ ...input(rate, ctx), payment_currency: 'AED' });
    // The quote is asked for with the prebook context (website) or the hotel-page one.
    const quote = await fx.createQuote(quoteInput(prebooked.prebook_context), identity, { fetcher });
    assert.equal(quote.currency, 'AED');
    assert.equal(quote.amount, 392.96);
    const fromPage = page.rates[0];
    const pageQuote = await fx.createQuote({ ...input(fromPage, page.rates[0].offer_context), prebook_context: undefined,
        offer_context: fromPage.offer_context, payment_currency: 'USD' }, identity, { fetcher });
    assert.equal(pageQuote.amount, 107);
    await assert.rejects(fx.createQuote({ ...quoteInput(prebooked.prebook_context), total: 99 }, identity, { fetcher }), /rate|price|mismatch|changed/i);
    const result = await checkout.createCheckout(input(rate, prebooked.prebook_context, { payment_quote: quote.token }), crypto.randomUUID(), '192.0.2.10', identity);
    assert.equal(result.status, 'awaiting_payment');
    assert.equal(scenario.intent.mock.calls[0].arguments[0].currency, 'AED');
    assert.equal(scenario.record.currency, 'AED');
});
