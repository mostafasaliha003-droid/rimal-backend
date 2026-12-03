'use strict';

// Turns a HyperGuest search 2.0 result into Pillow Stays offers:
// board basis, taxes (included vs payable at the hotel), remarks, the
// cancellation schedule and the customer price. We buy at Net; the price shown
// to the customer is never below BAR when HYPERGUEST_ENFORCE_BAR is on (rate parity;
// off by default, because we are a CUG).

const BOARD_LABELS = Object.freeze({
    RO: { en: 'Room only', ar: 'غرفة فقط' },
    BB: { en: 'Bed and breakfast', ar: 'مع الإفطار' },
    HB: { en: 'Half board', ar: 'نصف إقامة' },
    FB: { en: 'Full board', ar: 'إقامة كاملة' },
    AI: { en: 'All inclusive', ar: 'شامل كليًا' },
    SC: { en: 'Self catering', ar: 'خدمة ذاتية' }
});
const NON_REFUNDABLE_DAYS = 999;

function money(value) {
    const number = Number(value);
    return Number.isFinite(number) ? Math.round(number * 100) / 100 : null;
}

function boardOf(code) {
    const key = String(code || '').toUpperCase();
    return { code: key || null, label: BOARD_LABELS[key] || { en: key || 'Not specified', ar: key || 'غير محدد' } };
}

function chargeItem(item, kind, fallbackCurrency) {
    return {
        kind,
        name: String(item?.name || ''),
        description: String(item?.description || ''),
        amount: money(item?.amount),
        currency: item?.currency || fallbackCurrency || null,
        // The same amount converted by HyperGuest into the searched currency.
        searchAmount: money(item?.searchCurrency),
        // "display" items are NOT in the price: the guest pays them at the hotel.
        includedInPrice: item?.relation !== 'display',
        payableAtHotel: item?.relation === 'display',
        scope: item?.scope || null,
        frequency: item?.frequency || null
    };
}

// Taxes come with each price block; fees sit beside them (prices.fees). The
// hotel works out what the guest pays locally on its own (sell) price, so the
// sell block is preferred and the net block is the fallback.
function taxesOf(priceBlock, fees = []) {
    const items = [
        ...(Array.isArray(priceBlock?.taxes) ? priceBlock.taxes : []).map(tax => chargeItem(tax, 'tax', priceBlock?.currency)),
        ...(Array.isArray(fees) ? fees : []).map(fee => chargeItem(fee, 'fee', priceBlock?.currency))
    ];
    const sum = filter => money(items.filter(filter).reduce((total, item) => total + (item.amount || 0), 0));
    return {
        items,
        includedTotal: sum(item => item.includedInPrice),
        payableAtHotelTotal: sum(item => item.payableAtHotel)
    };
}

function isoDateMinusDays(isoDate, days) {
    const date = new Date(`${isoDate}T00:00:00Z`);
    date.setUTCDate(date.getUTCDate() - days);
    return date.toISOString().slice(0, 10);
}

// Each policy applies from (check-in minus daysBefore, at the deadline hour,
// hotel local time). Overlapping windows: the closest one to check-in wins.
function cancellationOf(policies, { checkIn, totalPrice, currency, nightlyPrices = [] }) {
    const list = (Array.isArray(policies) ? policies : [])
        .map(policy => ({
            daysBefore: Number(policy?.daysBefore),
            penaltyType: String(policy?.penaltyType || ''),
            amount: Number(policy?.amount),
            hour: /^\d{2}:\d{2}$/.test(String(policy?.cancellationDeadlineHour || '')) ? policy.cancellationDeadlineHour : null,
            currency: policy?.currency || currency
        }))
        .filter(policy => Number.isInteger(policy.daysBefore) && policy.daysBefore >= 0 && Number.isFinite(policy.amount))
        .sort((a, b) => b.daysBefore - a.daysBefore);

    const penaltyAmount = policy => {
        if (policy.penaltyType === 'percent') return money(totalPrice * policy.amount / 100);
        if (policy.penaltyType === 'nights') {
            const nights = nightlyPrices.slice(0, Math.max(0, Math.floor(policy.amount)));
            return money(nights.reduce((total, value) => total + value, 0));
        }
        if (policy.penaltyType === 'currency') return money(policy.amount);
        return null;
    };

    // HyperGuest marks non-refundable rates with a window of 999 days.
    const nonRefundable = list.some(policy => policy.daysBefore >= NON_REFUNDABLE_DAYS);
    const schedule = list.map(policy => ({
        fromLocal: policy.daysBefore >= NON_REFUNDABLE_DAYS ? null
            : `${isoDateMinusDays(checkIn, policy.daysBefore)}T${policy.hour || '00:00'}`,
        fromIsBooking: policy.daysBefore >= NON_REFUNDABLE_DAYS,
        hourStated: Boolean(policy.hour),
        penaltyType: policy.penaltyType,
        penaltyValue: policy.amount,
        penaltyAmount: penaltyAmount(policy),
        currency: policy.penaltyType === 'currency' ? policy.currency : currency
    }));
    const first = schedule[0];
    return {
        refundable: !nonRefundable,
        nonRefundable,
        // Free cancellation ends where the first penalty window starts.
        freeCancellationUntilLocal: nonRefundable || !first ? null : first.fromLocal,
        timeZoneNote: 'hotel_local_time',
        schedule
    };
}

// Same markup as every other Pillow Stays rate (paymentService.B2C_MARKUP_PERCENT).
// BAR is a floor only when enforceBar is set (HYPERGUEST_ENFORCE_BAR); as a CUG
// member we may sell below it. paymentService applies the floor again at payment.
const DEFAULT_MARKUP_PERCENT = 7;
function customerPriceFor({ net, bar }, { markupPercent = DEFAULT_MARKUP_PERCENT, enforceBar = false } = {}) {
    const marked = Math.ceil(net * (1 + Number(markupPercent) / 100) * 100 - 1e-6) / 100;
    if (enforceBar && bar != null && marked < bar) return { amount: money(bar), basis: 'bar_floor' };
    return { amount: marked, basis: 'net_plus_markup' };
}

function normalizeSearchResult(payload, { checkIn, currency, markupPercent, enforceBar = false } = {}) {
    const results = Array.isArray(payload?.results) ? payload.results : [];
    const offers = [];
    for (const property of results) {
        const propertyRemarks = Array.isArray(property?.remarks) ? property.remarks : [];
        for (const room of Array.isArray(property?.rooms) ? property.rooms : []) {
            for (const rate of Array.isArray(room?.ratePlans) ? room.ratePlans : []) {
                const prices = rate?.prices || {};
                const net = money(prices.net?.price);
                if (net == null) continue;
                const bar = money(prices.bar?.price);
                const sell = money(prices.sell?.price);
                const rateCurrency = prices.net?.currency || currency;
                const nightlyNet = (Array.isArray(rate?.nightlyBreakdown) ? rate.nightlyBreakdown : [])
                    .map(night => money(night?.prices?.net?.price)).filter(value => value != null);
                const customer = customerPriceFor({ net, bar }, { markupPercent, enforceBar });
                // HyperGuest prices in the hotel's currency (what it bills us) and
                // converts each amount into the searched currency (searchCurrency).
                const searchNet = money(prices.net?.searchCurrency);
                const converted = currency && rateCurrency !== currency && searchNet > 0;
                const display = converted ? {
                    currency,
                    net: searchNet,
                    bar: money(prices.bar?.searchCurrency),
                    rate: searchNet / net,
                    nightlyNet: (Array.isArray(rate?.nightlyBreakdown) ? rate.nightlyBreakdown : [])
                        .map(night => money(night?.prices?.net?.searchCurrency)).filter(value => value != null)
                } : { currency: rateCurrency, net, bar, rate: 1, nightlyNet: null };
                const remarks = [...new Set([...propertyRemarks, ...(Array.isArray(rate?.remarks) ? rate.remarks : [])]
                    .map(text => String(text || '').trim()).filter(Boolean))];
                offers.push({
                    provider: 'hyperguest',
                    propertyId: property.propertyId,
                    propertyName: property.propertyInfo?.name || null,
                    roomId: room.roomId,
                    roomName: String(room.roomName || '').trim(),
                    roomTypeCode: room.roomTypeCode || null,
                    searchedPax: room.searchedPax || null,
                    availableRooms: room.numberOfAvailableRooms ?? null,
                    ratePlanId: rate.ratePlanId,
                    ratePlanCode: rate.ratePlanCode,
                    ratePlanName: rate.ratePlanName,
                    isPackageRate: rate.ratePlanInfo?.isPackageRate === true,
                    isPromotion: rate.ratePlanInfo?.isPromotion === true,
                    board: boardOf(rate.board),
                    payment: { charge: rate.payment?.charge || null, chargeType: rate.payment?.chargeType || null },
                    prices: { currency: rateCurrency, net, sell, bar, customer: customer.amount, customerBasis: customer.basis },
                    display: { ...display, nightlyNet: display.nightlyNet || nightlyNet },
                    taxes: taxesOf(prices.sell?.taxes ? prices.sell : prices.net, prices.fees),
                    remarks,
                    nightlyNet,
                    // Penalties are what HyperGuest charges us (net basis), exactly as
                    // RateHawk's amount_charge: the guest's fee on cancelling is this amount.
                    cancellation: cancellationOf(rate.cancellationPolicies, {
                        checkIn, totalPrice: net, currency: rateCurrency, nightlyPrices: nightlyNet
                    }),
                    // What prebook/book must echo back.
                    supplierSelection: {
                        roomId: room.roomId,
                        ratePlanId: rate.ratePlanId,
                        roomCode: room.roomTypeCode || null,
                        rateCode: rate.ratePlanCode || null,
                        expectedPrice: { amount: net, currency: rateCurrency }
                    }
                });
            }
        }
    }
    return offers;
}

module.exports = {
    BOARD_LABELS,
    DEFAULT_MARKUP_PERCENT,
    NON_REFUNDABLE_DAYS,
    boardOf,
    cancellationOf,
    customerPriceFor,
    normalizeSearchResult,
    taxesOf
};
