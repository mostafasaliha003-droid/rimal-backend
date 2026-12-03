'use strict';

// HyperGuest hotels in our own Hotel collection, shaped like RateHawk content so
// the website and the app show them with the same screens: name, address, photos,
// facilities, check-in/out times, descriptions and room photos.
//
// HyperGuest property IDs and RateHawk hotel IDs are separate number spaces, so a
// HyperGuest hotel gets hid = 9 000 000 000 + propertyId. Both clients already
// accept hotel IDs up to 9 999 999 999.

const { normalizeHotelSearchText, hotelSearchTokens, hotelSoundKeys } = require('./hotelSearchIndex');

const PROVIDER = 'hyperguest';
const HID_BASE = 9000000000;
const MAX_PROPERTY_ID = 999999999;
const REFRESH_AFTER_MS = 24 * 60 * 60 * 1000;
const REGION_RADIUS_KM = 40;

function hidFor(propertyId) {
    const id = Number(propertyId);
    if (!Number.isSafeInteger(id) || id < 1 || id > MAX_PROPERTY_ID) throw Object.assign(new Error('hyperguest_property_id_invalid'), { code: 'hyperguest_property_id_invalid' });
    return HID_BASE + id;
}

function propertyIdFromHid(hid) {
    const value = Number(hid);
    if (!Number.isSafeInteger(value) || value <= HID_BASE || value > HID_BASE + MAX_PROPERTY_ID) return null;
    return value - HID_BASE;
}

const isHyperguestHid = hid => propertyIdFromHid(hid) !== null;

function tokenConfigured(env) {
    const token = env.HYPERGUEST_API_TOKEN;
    return typeof token === 'string' && token.length > 0 && token === token.trim();
}

// HyperGuest is only offered to guests when it is switched on and has a token.
// HyperGuest prices are for signed-in members only (CUG). Every rate endpoint is
// behind the private-membership gate (membershipAccessGate), so HyperGuest also
// switches itself off if that gate is ever turned off.
function hyperguestEnabled(env = process.env) {
    return env.HYPERGUEST_ENABLED === 'true' && env.PRIVATE_MEMBERSHIP_ENABLED === 'true' && tokenConfigured(env);
}

// Booking needs the search switch plus its own switch; development tokens stay
// limited to the certification property inside hyperguestClient.
function hyperguestBookingEnabled(env = process.env) {
    return hyperguestEnabled(env) && env.HYPERGUEST_BOOKING_ENABLED === 'true';
}

// Rate parity. We are registered with HyperGuest as a closed user group (CUG,
// 3 Dec 2026), so members may be sold below BAR: off unless set to "true".
function hyperguestBarEnforced(env = process.env) {
    return String(env.HYPERGUEST_ENFORCE_BAR || '').trim().toLowerCase() === 'true';
}

// Properties to keep in our catalogue. Development: the certification property
// only. Live: an explicit list until the full hotels.json import exists.
function configuredPropertyIds(env = process.env) {
    const environment = String(env.HYPERGUEST_ENV || 'development').trim().toLowerCase();
    const raw = environment === 'live' ? env.HYPERGUEST_PROPERTY_IDS : (env.HYPERGUEST_CERTIFICATION_PROPERTY_IDS || '19912');
    return [...new Set(String(raw || '').split(',').map(value => Number(value.trim()))
        .filter(id => Number.isSafeInteger(id) && id > 0 && id <= MAX_PROPERTY_ID))];
}

function clock(value) {
    return /^([01]\d|2[0-3]):[0-5]\d$/.test(String(value || '')) ? `${value}:00` : undefined;
}

function textIn(descriptions, language, type = 'general') {
    const list = Array.isArray(descriptions) ? descriptions : [];
    const match = list.find(item => item?.language === language && item?.type === type && String(item.description || '').trim());
    return match ? String(match.description).trim() : '';
}

function imageEntries(images, { excludeLogo = true } = {}) {
    return (Array.isArray(images) ? images : [])
        .filter(image => typeof image?.uri === 'string' && /^https:\/\/hg-static\.hyperguest\.com\//.test(image.uri)
            && (!excludeLogo || image.type !== 'logo'))
        .sort((a, b) => (Number(b.priority) || 0) - (Number(a.priority) || 0))
        .map(image => ({ url: image.uri, category_slug: 'unspecified',
            ...(Number(image.size?.width) > 0 && Number(image.size?.height) > 0 ? { width: image.size.width, height: image.size.height } : {}) }));
}

// RateHawk identifies room photos by a full rg_ext object; both clients use it
// only as an identity key. A HyperGuest room is identified by its room ID.
function roomIdentityFor(roomId) {
    const id = Number(roomId);
    if (!Number.isSafeInteger(id) || id < 0) return null;
    return { class: id, quality: 0, sex: 0, bathroom: 0, bedding: 0, family: 0, capacity: 0, club: 0, bedrooms: 0, balcony: 0, view: 0, floor: 0 };
}

function amenityGroups(facilities) {
    const groups = new Map();
    for (const facility of Array.isArray(facilities) ? facilities : []) {
        const name = String(facility?.name || '').trim();
        if (!name || facility?.type === 'room') continue;
        const group = String(facility.category || 'General').trim();
        if (!groups.has(group)) groups.set(group, []);
        if (!groups.get(group).includes(name)) groups.get(group).push(name);
    }
    return [...groups].map(([group_name, amenities]) => ({ group_name, amenities, non_free_amenities: [] }));
}

function bedding(beds) {
    return (Array.isArray(beds) ? beds : []).map(bed => {
        const type = String(bed?.type || '').trim();
        const quantity = Number(bed?.quantity) || 1;
        return type ? `${quantity} × ${type}` : '';
    }).filter(Boolean).join(', ');
}

function roomContent(rooms) {
    const result = {};
    for (const room of Array.isArray(rooms) ? rooms : []) {
        if (!Number.isSafeInteger(Number(room?.id))) continue;
        result[String(room.id)] = {
            name: String(room.name || '').trim(),
            type: room.type || null,
            description: textIn(room.descriptions, 'en_US'),
            bedding: bedding(room.beds),
            sizeSquareMeters: Number(room.settings?.size?.squareMeters) || null,
            maxOccupancy: Number(room.settings?.maxOccupancy) || null,
            facilities: (Array.isArray(room.facilities) ? room.facilities : []).map(item => String(item?.name || '').trim()).filter(Boolean),
            images: imageEntries(room.images, { excludeLogo: false })
        };
    }
    return result;
}

function distanceKm(a, b) {
    const rad = value => value * Math.PI / 180;
    const dLat = rad(b.latitude - a.latitude);
    const dLon = rad(b.longitude - a.longitude);
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.latitude)) * Math.cos(rad(b.latitude)) * Math.sin(dLon / 2) ** 2;
    return 6371 * 2 * Math.asin(Math.sqrt(h));
}

// The nearest RateHawk city region, so a destination search for that city also
// finds the HyperGuest hotel.
async function nearestRegionId(coordinates, countryCode, RegionModel) {
    if (!RegionModel || !Number.isFinite(coordinates?.latitude) || !Number.isFinite(coordinates?.longitude)) return null;
    const span = 0.5;
    const candidates = await RegionModel.find({
        'center.latitude': { $gte: coordinates.latitude - span, $lte: coordinates.latitude + span },
        'center.longitude': { $gte: coordinates.longitude - span, $lte: coordinates.longitude + span },
        ...(countryCode ? { country_code: countryCode } : {})
    }).select({ id: 1, type: 1, center: 1 }).limit(200).lean();
    const ranked = candidates
        .filter(region => Number.isFinite(region.center?.latitude) && Number.isFinite(region.center?.longitude))
        .map(region => ({ id: region.id, city: /city/i.test(String(region.type || '')), km: distanceKm(coordinates, region.center) }))
        .filter(region => region.km <= REGION_RADIUS_KM)
        .sort((a, b) => Number(b.city) - Number(a.city) || a.km - b.km);
    return ranked[0]?.id ?? null;
}

function hotelDocument(property, { regionId = null, now = new Date() } = {}) {
    const propertyId = Number(property?.id);
    const hid = hidFor(propertyId);
    const name = String(property.name || '').trim() || 'Hotel';
    const latitude = Number(property.coordinates?.latitude);
    const longitude = Number(property.coordinates?.longitude);
    const images = imageEntries(property.images);
    const description = textIn(property.descriptions, 'en_US');
    const rooms = roomContent(property.rooms);
    const countryCode = String(property.location?.countryCode || '').toUpperCase() || undefined;
    const staticData = {
        hid,
        name,
        address: String(property.location?.address || '').trim(),
        city: String(property.location?.city?.name || '').trim(),
        country_code: countryCode,
        postal_code: String(property.location?.postcode || '').trim(),
        star_rating: Number(property.rating) || 0,
        latitude: Number.isFinite(latitude) ? latitude : undefined,
        longitude: Number.isFinite(longitude) ? longitude : undefined,
        images: images.map(image => image.url),
        images_ext: images,
        description,
        description_struct: description ? [{ title: 'About the property', paragraphs: [description] }] : [],
        amenity_groups: amenityGroups(property.facilities),
        check_in_time: clock(property.settings?.checkIn),
        check_out_time: clock(property.settings?.checkOut),
        room_groups: Object.entries(rooms).map(([roomId, room]) => ({
            name: room.name, rg_ext: roomIdentityFor(roomId), images: room.images.map(image => image.url), images_ext: room.images
        })),
        ...(regionId != null ? { region_id: regionId } : {}),
        hyperguest: {
            propertyId,
            isTest: property.isTest === 1 || property.isTest === true,
            timezone: property.settings?.timezone || null,
            currency: property.settings?.currency || null,
            maxInfantAge: Number.isInteger(property.settings?.maxInfantAge) ? property.settings.maxInfantAge : null,
            maxChildAge: Number.isInteger(property.settings?.maxChildAge) ? property.settings.maxChildAge : null,
            rooms,
            syncedAt: now.toISOString(),
            version: property.version ?? null,
            updated: property.updated || null
        }
    };
    return {
        hid: String(hid),
        hotelId: `hyperguest:${propertyId}`,
        provider: PROVIDER,
        name,
        address: staticData.address,
        city: staticData.city,
        countryCode,
        stars: String(staticData.star_rating || ''),
        latitude: Number.isFinite(latitude) ? String(latitude) : undefined,
        longitude: Number.isFinite(longitude) ? String(longitude) : undefined,
        image: images[0]?.url || '',
        staticData,
        normalizedSupplierName: normalizeHotelSearchText(name),
        searchTokens: hotelSearchTokens(name),
        soundKeys: hotelSoundKeys(name)
    };
}

function createHyperguestCatalog({
    client,
    HotelModel,
    RegionModel = null,
    now = () => new Date(),
    refreshAfterMs = REFRESH_AFTER_MS
}) {
    async function syncProperty(propertyId) {
        const response = await client.propertyStatic(propertyId);
        if (!response.ok || Number(response.data?.id) !== Number(propertyId)) {
            throw Object.assign(new Error('hyperguest_property_content_unavailable'), { code: 'hyperguest_property_content_unavailable', httpStatus: 502 });
        }
        if (response.data.allowSell === false || /^(inactive|disabled|closed)$/i.test(String(response.data.status || ''))) {
            await HotelModel.updateOne({ hotelId: `hyperguest:${propertyId}` }, { $set: { 'staticData.deleted': true } });
            return null;
        }
        let regionId = null;
        try {
            regionId = await nearestRegionId(response.data.coordinates, String(response.data.location?.countryCode || '').toUpperCase(), RegionModel);
        } catch { /* a hotel without a region is still found by name */ }
        const document = hotelDocument(response.data, { regionId, now: now() });
        await HotelModel.updateOne({ hotelId: document.hotelId }, { $set: document }, { upsert: true });
        return document;
    }

    async function findHotel(hid) {
        return HotelModel.findOne({ provider: PROVIDER, hid: String(hid) }).lean();
    }

    // The stored hotel, refreshed from HyperGuest once a day; a stale copy is kept
    // when HyperGuest is unreachable.
    async function ensureHotel(hid) {
        const propertyId = propertyIdFromHid(hid);
        if (propertyId === null) return null;
        const stored = await findHotel(hid);
        const syncedAt = Date.parse(stored?.staticData?.hyperguest?.syncedAt || '');
        if (stored && Number.isFinite(syncedAt) && now().getTime() - syncedAt < refreshAfterMs) return stored;
        try {
            return await syncProperty(propertyId) || null;
        } catch (error) {
            if (stored) return stored;
            throw error;
        }
    }

    async function hotelsForRegion(regionId, { limit = 50 } = {}) {
        return HotelModel.find({ provider: PROVIDER, 'staticData.region_id': Number(regionId), 'staticData.deleted': { $ne: true } })
            .limit(limit).lean();
    }

    async function hotelsByHid(hids) {
        const ids = [...new Set((hids || []).filter(isHyperguestHid).map(String))];
        if (!ids.length) return [];
        return HotelModel.find({ provider: PROVIDER, hid: { $in: ids }, 'staticData.deleted': { $ne: true } }).lean();
    }

    return { syncProperty, ensureHotel, findHotel, hotelsForRegion, hotelsByHid };
}

module.exports = {
    hyperguestBarEnforced,
    PROVIDER,
    HID_BASE,
    hidFor,
    propertyIdFromHid,
    isHyperguestHid,
    hyperguestEnabled,
    hyperguestBookingEnabled,
    configuredPropertyIds,
    hotelDocument,
    roomIdentityFor,
    nearestRegionId,
    createHyperguestCatalog
};
