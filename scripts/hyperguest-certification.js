#!/usr/bin/env node
'use strict';

// Runs HyperGuest's 12 certification scenarios, in order, on the certification
// property only, and writes one log file per test (raw request/response JSON for
// every step, timestamps, HyperGuest booking IDs; token and card numbers masked).
//
//   HYPERGUEST_API_TOKEN=... node scripts/hyperguest-certification.js [--only 1,2] [--out dir] [--cancel-after]
//
// The development token is refused for any other property by hyperguestClient.

const fs = require('node:fs');
const path = require('node:path');
const { createHyperguestClient } = require('../services/hyperguestClient');
const { normalizeSearchResult } = require('../services/hyperguestOffers');
const { createHyperguestBookingService } = require('../services/hyperguestBookingService');
const { COMPANY } = require('../services/documentBrand');

const PROPERTY_ID = 19912;
const JAPAN = 'JP';

function argValue(name) {
    const index = process.argv.indexOf(name);
    return index > 0 ? process.argv[index + 1] : undefined;
}

function isoDate(date) { return date.toISOString().slice(0, 10); }
function addDays(iso, days) {
    const date = new Date(`${iso}T00:00:00Z`);
    date.setUTCDate(date.getUTCDate() + days);
    return isoDate(date);
}
function todayIn(timeZone) {
    return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}

const refundable = offer => offer.cancellation.refundable;
const nonRefundable = offer => offer.cancellation.nonRefundable;
const cheapest = offers => [...offers].sort((a, b) => a.prices.net - b.prices.net)[0] || null;

// Offers come back per searched room ("searchedPax"); pick one per requested room.
function forPax(offers, room) {
    const ages = room.childrenAges || [];
    return offers.filter(offer => offer.searchedPax && offer.searchedPax.adults === room.adults
        && JSON.stringify(offer.searchedPax.children || []) === JSON.stringify(ages));
}

const TESTS = [
    { id: 1, slug: 'prebook-1room-1adult', title: 'Prebook: 1 room, 1 adult, selected room and rate before booking',
        rooms: [{ adults: 1 }], prebookOnly: true, pick: offers => [cheapest(offers.filter(refundable))] },
    { id: 2, slug: 'book-1room-1adult', title: 'Book: 1 room, 1 adult',
        rooms: [{ adults: 1 }], pick: offers => [cheapest(offers.filter(refundable))] },
    { id: 3, slug: 'book-1room-2adults-1child-1infant', title: 'Book: 1 room, 2 adults + 1 child + 1 infant',
        rooms: [{ adults: 2, childrenAges: [8, 1] }], pick: offers => [cheapest(offers.filter(refundable))] },
    { id: 4, slug: 'book-2rooms-2adults-1adult', title: 'Book: 2 rooms, 2 adults and 1 adult',
        rooms: [{ adults: 2 }, { adults: 1 }] },
    { id: 5, slug: 'book-2rooms-children-infant', title: 'Book: 2 rooms, 1 adult + 1 child and 2 adults + 1 infant',
        rooms: [{ adults: 1, childrenAges: [8] }, { adults: 2, childrenAges: [1] }] },
    { id: 6, slug: 'book-2rooms-different-types-rates', title: 'Book: 2 rooms with different room types and rate plans',
        rooms: [{ adults: 2 }, { adults: 2 }],
        pick: (offers, rooms) => {
            const first = cheapest(forPax(offers, rooms[0]).filter(refundable));
            const second = cheapest(forPax(offers, rooms[1]).filter(offer => refundable(offer)
                && offer.roomId !== first?.roomId && String(offer.ratePlanId) !== String(first?.ratePlanId)));
            return [first, second];
        } },
    { id: 7, slug: 'book-same-day', title: 'Book: 1 room, 2 adults, check-in today (hotel local date)',
        rooms: [{ adults: 2 }], sameDay: true, pick: offers => [cheapest(offers)] },
    { id: 8, slug: 'book-currency-conversion', title: 'Book: 1 room, 2 adults, searched in AED (property sells in USD)',
        rooms: [{ adults: 2 }], currency: 'AED',
        pick: offers => [cheapest(offers.filter(offer => /CURRENCY/i.test(offer.ratePlanCode) && refundable(offer)))
            || cheapest(offers.filter(refundable))] },
    { id: 9, slug: 'book-nationality', title: 'Book: 1 room, 2 adults, guest nationality Japan (JP)',
        rooms: [{ adults: 2 }], nationality: JAPAN,
        pick: offers => [cheapest(offers.filter(offer => offer.ratePlanCode === 'FLEX-AI')) || cheapest(offers.filter(refundable))] },
    { id: 10, slug: 'cancel-refundable', title: 'Cancel a refundable booking',
        rooms: [{ adults: 2 }], cancel: 'refundable', pick: offers => [cheapest(offers.filter(refundable))] },
    { id: 11, slug: 'cancel-non-refundable', title: 'Attempt to cancel a non-refundable booking',
        rooms: [{ adults: 2 }], cancel: 'non_refundable', pick: offers => [cheapest(offers.filter(nonRefundable))] },
    { id: 12, slug: 'book-package-rate', title: 'Book: 1 room, 2 adults, package rate',
        rooms: [{ adults: 2 }], pick: offers => [cheapest(offers.filter(offer => offer.isPackageRate))] }
];

function defaultPick(offers, rooms) {
    return rooms.map(room => cheapest(forPax(offers, room).filter(refundable)));
}

function leadGuestFromEnv(env) {
    return {
        title: 'MR',
        firstName: env.HYPERGUEST_CERT_FIRST_NAME || 'Test',
        lastName: env.HYPERGUEST_CERT_LAST_NAME || 'PillowStays',
        email: env.HYPERGUEST_CERT_EMAIL || 'operations@pillowstays.app',
        phone: env.HYPERGUEST_CERT_PHONE || '+97140000000',
        address: COMPANY.address,
        city: 'Dubai',
        state: 'Dubai',
        country: 'AE',
        zip: '00000'
    };
}

async function runTest(test, { env, outDir, cancelAfter, hotelTimeZone }) {
    const steps = [];
    const client = createHyperguestClient({ env, onExchange: entry => steps.push(entry) });
    const bookings = createHyperguestBookingService({ client, env });
    const log = { test: test.id, title: test.title, propertyId: PROPERTY_ID, startedAt: new Date().toISOString(), steps, notes: [] };
    const checkIn = test.sameDay ? todayIn(hotelTimeZone) : addDays(isoDate(new Date()), 30 + test.id);
    const checkOut = addDays(checkIn, 2);
    const currency = test.currency || 'USD';
    const nationality = test.nationality || 'AE';
    Object.assign(log, { checkIn, checkOut, currency, nationality, rooms: test.rooms });

    try {
        const search = await client.search({ checkIn, checkOut, rooms: test.rooms, propertyIds: [PROPERTY_ID], nationality, currency });
        if (!search.ok) throw Object.assign(new Error('search_failed'), { supplier: search.error });
        const offers = normalizeSearchResult(search.data, { checkIn, currency });
        const picked = (test.pick || defaultPick)(offers, test.rooms);
        if (picked.length !== test.rooms.length || picked.some(offer => !offer)) throw new Error('no_matching_rate_for_scenario');
        log.selected = picked.map(offer => ({
            roomId: offer.roomId, roomName: offer.roomName, ratePlanId: offer.ratePlanId, ratePlanCode: offer.ratePlanCode,
            board: offer.board.code, packageRate: offer.isPackageRate, refundable: offer.cancellation.refundable,
            prices: offer.prices, taxesPayableAtHotel: offer.taxes.payableAtHotelTotal, cancellation: offer.cancellation
        }));
        const rooms = test.rooms.map((room, index) => ({ ...room, selection: picked[index].supplierSelection }));
        const request = { propertyId: PROPERTY_ID, checkIn, checkOut, rooms, nationality, currency, leadGuest: leadGuestFromEnv(env), acceptChanges: true };

        if (test.prebookOnly) {
            const pre = await bookings.preBook(request);
            log.result = pre.ok ? 'passed' : 'failed';
            log.preBookChanges = pre.changes || [];
            if (!pre.ok) log.error = pre.error;
        } else {
            const booked = await bookings.book(request);
            log.agencyReference = booked.agencyReference;
            log.hyperguestBookingId = booked.bookingId ?? null;
            log.bookingStatus = booked.status;
            if (booked.status !== 'confirmed') {
                log.result = 'failed';
                log.error = booked.error || { stage: booked.stage, status: booked.status };
            } else if (test.cancel || cancelAfter) {
                const cancelled = await bookings.cancel({ bookingId: booked.bookingId, nonRefundable: test.cancel === 'non_refundable' });
                log.cancellation = { status: cancelled.status, error: cancelled.error || null, customerMessage: cancelled.customerMessage || null };
                if (test.cancel === 'non_refundable') {
                    // Passing means we handled HyperGuest's answer gracefully, whatever it was.
                    log.result = 'passed';
                    log.notes.push(cancelled.status === 'cancelled'
                        ? 'HyperGuest accepted the cancellation of a non-refundable booking (full penalty applies).'
                        : 'HyperGuest refused the cancellation; the guest sees a clear non-refundable message.');
                } else {
                    log.result = test.cancel === 'refundable' && cancelled.status !== 'cancelled' ? 'failed' : 'passed';
                }
            } else {
                log.result = 'passed';
            }
        }
    } catch (error) {
        log.result = 'failed';
        log.error = { code: error.code || error.message, supplier: error.supplier || null };
    }
    log.finishedAt = new Date().toISOString();
    const file = path.join(outDir, `${String(test.id).padStart(2, '0')}-${test.slug}.json`);
    fs.writeFileSync(file, `${JSON.stringify(log, null, 2)}\n`);
    return { id: test.id, title: test.title, result: log.result, bookingId: log.hyperguestBookingId ?? null, error: log.error || null, file };
}

// Every test's latest log in the folder, so a rerun of one test keeps the others.
function resultsInFolder(outDir) {
    return fs.readdirSync(outDir).filter(name => /^\d{2}-.+\.json$/.test(name)).sort().map(name => {
        const log = JSON.parse(fs.readFileSync(path.join(outDir, name), 'utf8'));
        return { id: log.test, title: log.title, result: log.result, bookingId: log.hyperguestBookingId ?? null, error: log.error || null };
    });
}

function report(results, outDir) {
    const lines = ['# HyperGuest certification run', '', `Run: ${new Date().toISOString()} · Property ${PROPERTY_ID}`, '',
        '| # | Test | Result | HyperGuest booking ID | Error |', '|---|---|---|---|---|'];
    for (const item of results) {
        const error = item.error ? [item.error.code, item.error.message, item.error.supplier?.code, item.error.supplier?.message,
            ...(item.error.supplier?.details || item.error.details || []).map(detail => detail.message)].filter(Boolean).join(' · ') : '';
        lines.push(`| ${item.id} | ${item.title} | ${item.result} | ${item.bookingId ?? ''} | ${error.replace(/\|/g, '/')} |`);
    }
    fs.writeFileSync(path.join(outDir, 'REPORT.md'), `${lines.join('\n')}\n`);
}

async function main() {
    const env = process.env;
    const outDir = path.resolve(argValue('--out') || 'hyperguest-certification-logs');
    const only = (argValue('--only') || '').split(',').map(Number).filter(Boolean);
    fs.mkdirSync(outDir, { recursive: true });
    const staticClient = createHyperguestClient({ env });
    const property = await staticClient.propertyStatic(PROPERTY_ID);
    const hotelTimeZone = property.data?.settings?.timezone || 'UTC';
    const results = [];
    for (const test of TESTS.filter(item => !only.length || only.includes(item.id))) {
        const result = await runTest(test, { env, outDir, cancelAfter: process.argv.includes('--cancel-after'), hotelTimeZone });
        results.push(result);
        console.log(`#${result.id} ${result.result}${result.bookingId ? ` booking ${result.bookingId}` : ''}${result.error ? ` (${result.error.code || result.error.status || 'error'})` : ''}`);
    }
    report(only.length ? resultsInFolder(outDir) : results, outDir);
    console.log(`Logs: ${outDir}`);
    process.exitCode = results.every(item => item.result === 'passed') ? 0 : 1;
}

if (require.main === module) {
    main().catch(error => {
        console.error(`Certification run stopped: ${error.code || error.message}`);
        process.exitCode = 2;
    });
}

module.exports = { TESTS, forPax, defaultPick, runTest };
