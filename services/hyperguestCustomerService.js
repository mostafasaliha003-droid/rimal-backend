'use strict';

// HyperGuest inside the existing customer endpoints (server.js): hotel content,
// hotel-page rates, rates for a list of hotels or a destination, and prebook.
// Everything returns the shapes those endpoints already return for RateHawk, so
// the website and the app need no separate HyperGuest screens. When HyperGuest is
// switched off (HYPERGUEST_ENABLED != true) every function is a no-op.

const logger = require('./loggerService');
const { defaultClient } = require('./hyperguestClient');
const catalogModule = require('./hyperguestCatalog');
const { createHyperguestRates, isHyperguestHash } = require('./hyperguestRates');

function createHyperguestCustomerService({
    HotelModel,
    RegionModel = null,
    client = defaultClient,
    env = process.env,
    rates = createHyperguestRates({ client, env }),
    catalog = catalogModule.createHyperguestCatalog({ client, HotelModel, RegionModel }),
    log = logger
}) {
    const enabled = () => catalogModule.hyperguestEnabled(env);

    // /api/v1/hotels/:hid for a HyperGuest hotel, in the same shape as RateHawk's.
    async function hotelContent(hid) {
        if (!enabled()) return null;
        const hotel = await catalog.ensureHotel(hid);
        if (!hotel || hotel.staticData?.deleted) return null;
        const content = hotel.staticData || {};
        return {
            ...content,
            hid: Number(hotel.hid),
            hotelId: hotel.hotelId,
            supplier: 'hyperguest',
            requestedLanguage: 'en',
            resolvedLanguage: 'en',
            availableLanguages: ['en'],
            image: hotel.image || content.images?.[0] || '',
            images: content.images || [],
            reviews: [],
            detailed_ratings: {}
        };
    }

    async function hotelPage(hid, body) {
        if (!enabled()) return { success: true, hotels: [], hotel: null, rates: [] };
        const hotel = await catalog.ensureHotel(hid);
        return rates.hotelPage(hotel, criteria(body));
    }

    function criteria(body) {
        return { checkin: body.checkin, checkout: body.checkout, guests: body.guests, residency: body.residency, currency: body.currency || 'USD' };
    }

    // Extra hotels for a RateHawk result. A HyperGuest failure never breaks the
    // RateHawk answer: it is logged and the RateHawk hotels are returned alone.
    async function safely(label, work) {
        if (!enabled()) return [];
        try {
            return await work();
        } catch (error) {
            log.warn?.('HyperGuest hotels skipped', { label, error: error.code || 'unexpected_error' });
            return [];
        }
    }

    const hotelsForHids = (hids, body) => safely('hids', async () => {
        const wanted = (hids || []).filter(catalogModule.isHyperguestHid);
        if (!wanted.length) return [];
        const stored = await catalog.hotelsByHid(wanted);
        const missing = wanted.filter(hid => !stored.some(hotel => String(hotel.hid) === String(hid)));
        const synced = (await Promise.all(missing.slice(0, 5).map(hid => catalog.ensureHotel(hid).catch(() => null)))).filter(Boolean);
        return rates.searchHotels([...stored, ...synced], criteria(body));
    });

    const hotelsForRegion = (regionId, body) => safely('region', async () =>
        rates.searchHotels(await catalog.hotelsForRegion(regionId), criteria(body)));

    async function prebook(hash, offerContext) {
        return rates.prebook(hash, offerContext);
    }

    // Keeps the configured properties (development: the certification property)
    // in our hotel collection, so a guest can find them by name.
    async function syncConfiguredProperties() {
        if (!enabled()) return { synced: 0 };
        let synced = 0;
        for (const propertyId of catalogModule.configuredPropertyIds(env)) {
            try {
                if (await catalog.syncProperty(propertyId)) synced += 1;
            } catch (error) {
                log.warn?.('HyperGuest property sync failed', { propertyId, error: error.code || 'unexpected_error' });
            }
        }
        return { synced };
    }

    return { enabled, hotelContent, hotelPage, hotelsForHids, hotelsForRegion, prebook, syncConfiguredProperties,
        isHyperguestHid: catalogModule.isHyperguestHid, isHyperguestHash };
}

module.exports = { createHyperguestCustomerService };
