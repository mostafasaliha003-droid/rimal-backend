const mongoose = require('mongoose');
const checkout = require('./checkoutProcessService');

async function persistConfirmedCheckout(record, { Model = mongoose.models.Booking,
    HotelModel = mongoose.connection.readyState === 1 ? require('../models/Hotel') : null } = {}) {
    if (!Model || !record.ownerSubject || !record.realm || !record.partner_order_id || !record.payment_verified_at) {
        throw new Error('confirmed_booking_persistence_unavailable');
    }
    const details = checkout.decryptDetails(record);
    const guest = details.rooms?.[0]?.guests?.[0];
    const hotel = HotelModel && Number.isSafeInteger(details.hid)
        ? await HotelModel.findOne({ hid: String(details.hid) }).select('name staticData.name').lean() : null;
    const hotelName = require('./hotelPresentationService').resolveHotelName(hotel?.name, hotel?.staticData?.name, details.hotelName) || 'Hotel';
    if (!guest || !details.user?.email) throw new Error('confirmed_booking_guest_unavailable');
    const provider = require('./checkoutSuppliers').supplierOf(record);
    const remarks = provider === 'hyperguest' && Array.isArray(record.hyperguest_booking?.remarks)
        ? record.hyperguest_booking.remarks.map(text => String(text || '').trim()).filter(Boolean).slice(0, 20) : [];
    const value = {
        bookingReference: record.reference, ownerSubject: record.ownerSubject, realm: record.realm,
        supplierReference: record.partner_order_id, supplierStatus: 'CONFIRMED', provider,
        ...(remarks.length ? { supplierRemarks: remarks } : {}),
        ...(record.ziina_intent_id ? { ziinaPaymentId: record.ziina_intent_id } : {}), email: details.user.email, phone: details.user.phone,
        customerName: `${guest.first_name} ${guest.last_name}`, hotelName,
        ...(Number.isSafeInteger(details.hid) ? { providerHotelCode: String(details.hid) } : {}),
        roomType: details.roomName, price: require('./ziinaClient').majorUnits(record.amount_minor, record.currency), priceCurrency: record.currency,
        paymentMethod: record.payment_provider === 'tabby' ? 'tabby' : 'ziina', supplierPaymentType: record.supplier_payment?.type || 'deposit',
        status: 'active', checkInDate: details.checkin, checkOutDate: details.checkout,
        confirmedAt: new Date()
    };
    // Unique bookingReference makes a crash/retry idempotent. Never reactivate
    // an existing cancelled booking or overwrite its original ownership.
    await Model.updateOne({ bookingReference: record.reference }, { $setOnInsert: value }, {
        upsert: true, runValidators: true, writeConcern: { w: 'majority', j: true, wtimeout: 10000 }
    });
    const saved = await Model.findOne({ bookingReference: record.reference }).lean();
    if (!saved || saved.ownerSubject !== record.ownerSubject || saved.realm !== record.realm
        || saved.supplierReference !== record.partner_order_id || saved.provider !== provider) {
        throw new Error('confirmed_booking_owner_mismatch');
    }
    return saved;
}

module.exports = { persistConfirmedCheckout };
