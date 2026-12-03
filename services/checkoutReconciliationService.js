const crypto = require('node:crypto');
const mongoose = require('mongoose');
const CheckoutAttempt = require('../models/CheckoutAttempt');
const BookingCancellation = require('../models/BookingCancellation');
const booking = require('./bookingProcessService');
const payment = require('./paymentService');
const ziina = require('./ziinaClient');
const tabby = require('./tabbyClient');
const checkout = require('./checkoutProcessService');
const ratehawk = require('./ratehawkService');
const notification = require('./notificationService');
const logger = require('./loggerService');
const bookingPersistence = require('./ratehawkCheckoutBookingPersistence');

const RECONCILE_STATES = [
    'preparing', 'intent_creating', 'awaiting_payment', 'payment_verified', 'booking_pending',
    'booking_confirmed', 'booking_cancelled', 'booking_failed', 'refund_creating', 'refund_unknown', 'refund_pending', 'refund_completed'
];

async function updateClaim(record, fields, unset = {}, conditions = {}, leaseMs = 120000) {
    const updated = await CheckoutAttempt.findOneAndUpdate({ _id: record._id, state: record.state,
        lease_id: record.lease_id, lease_until: { $gt: new Date() }, ...conditions }, {
        $set: { ...fields, lease_until: new Date(Date.now() + leaseMs) }, $unset: unset
    }, { new: true }).lean();
    if (!updated) throw new Error('checkout_state_conflict');
    return updated;
}

async function releaseClaim(record, fields = {}, unset = {}, conditions = {}) {
    const result = await CheckoutAttempt.updateOne({ _id: record._id, state: record.state,
        lease_id: record.lease_id, lease_until: { $gt: new Date() }, ...conditions }, {
        $set: fields, $unset: { lease_id: '', lease_until: '', ...unset }
    });
    if (result.matchedCount !== 1) throw new Error('checkout_state_conflict');
}

function followUp(delay = 5000) {
    return new Date(Date.now() + delay);
}

// Ziina refused the request outright (4xx with a reason), as opposed to a lost or ambiguous answer.
function ziinaRefused(error) {
    return Number.isInteger(error?.httpStatus) && error.httpStatus >= 400 && error.httpStatus < 500
        && ![408, 409, 425, 429].includes(error.httpStatus);
}
const REFUND_RESEND_AFTER_MS = 10 * 60 * 1000;

// Refund checks slow down as the refund ages: Ziina usually answers within minutes, banks take days.
function refundCheckDelay(record, now = Date.now()) {
    const age = now - new Date(record.refund_sent_at || now).getTime();
    if (age < 10 * 60 * 1000) return 30 * 1000;
    if (age < 60 * 60 * 1000) return 2 * 60 * 1000;
    if (age < 6 * 60 * 60 * 1000) return 10 * 60 * 1000;
    return 30 * 60 * 1000;
}

// Sends (or re-sends, with the same refund id) the Ziina refund already recorded on the claimed checkout.
async function sendZiinaRefund(claimed) {
    try {
        const refund = await ziina.createRefund({ id: claimed.refund_id, intentId: claimed.ziina_intent_id,
            amount: ziina.majorUnits(claimed.refund_amount_minor, claimed.currency), currency: claimed.currency, test: claimed.ziina_test });
        ziina.validateRefund(refund, { id: claimed.refund_id, intentId: claimed.ziina_intent_id,
            amount: claimed.refund_amount_minor, currency: claimed.currency });
        await releaseClaim(claimed, { state: 'refund_pending', refund_status: 'pending', next_check_at: followUp(5000) },
            { encrypted_details: '', error: '' });
    } catch (error) {
        if (ziinaRefused(error)) {
            logger.error('Ziina refused the refund', { reference: claimed.reference, httpStatus: error.httpStatus, code: error.ziinaCode });
            await releaseClaim(claimed, { state: 'refund_review', refund_status: 'failed', next_check_at: null,
                action_required: 'refund_rejected', error: `refund_rejected${error.ziinaCode ? ':' + error.ziinaCode : ''}` });
            return;
        }
        await releaseClaim(claimed, { state: 'refund_unknown', next_check_at: followUp(15000),
            action_required: 'reconcile_refund', error: 'refund_outcome_unknown' });
    }
}

function contactDetails(record) {
    const details = checkout.decryptDetails(record);
    const guest = details.rooms[0].guests[0];
    const deleteAt = Date.parse(`${details.checkout}T00:00:00Z`) + 30 * 24 * 60 * 60 * 1000;
    if (!details.user.email || !guest.first_name || !guest.last_name || !details.checkin
        || !Number.isFinite(deleteAt)) throw new Error('missing_notification_details');
    return {
        encrypted_notification: checkout.encryptDetails({ email: details.user.email,
            guestName: `${guest.first_name} ${guest.last_name}`, checkin: details.checkin, checkout: details.checkout }),
        notification_delete_at: new Date(deleteAt)
    };
}

function validProviderIdentity(record, intent) {
    ziina.validateIntent(intent, {
        id: record.ziina_intent_id, accountId: record.ziina_account_id,
        operationId: record.ziina_operation_id, amount: record.amount_minor,
        currency: record.currency, test: record.ziina_test
    });
    if (typeof record.ziina_test !== 'boolean' || record.ziina_account_id !== process.env.ZIINA_ACCOUNT_ID
        || process.env.ZIINA_TEST_MODE !== String(record.ziina_test)) throw new Error('payment_environment_mismatch');
}

function tabbyEnvironmentMatches(record) {
    return typeof record.tabby_test === 'boolean' && record.tabby_test === tabby.settings().test
        && typeof record.ziina_test === 'boolean' && process.env.ZIINA_TEST_MODE === String(record.ziina_test)
        && record.tabby_test === record.ziina_test;
}

async function readTabbyPayment(record) {
    return tabby.validatePayment(await tabby.getPayment(record.tabby_payment_id), {
        id: record.tabby_payment_id, amount: record.amount_minor, test: record.tabby_test, reference: record.reference });
}

/*
 * Tabby: CREATED (guest still in checkout) -> AUTHORIZED (approved) -> captured in full -> CLOSED.
 * The whole amount is captured as soon as Tabby authorizes it (Tabby's own guidance), with a
 * fixed reference so a retry never captures twice. Only a fully captured, unrefunded payment
 * counts as paid; then the hotel is booked exactly as after a card payment.
 */
async function verifyTabbyPayment(record) {
    if (!tabbyEnvironmentMatches(record)) {
        await releaseClaim(record, { state: 'manual_review', next_check_at: null,
            action_required: 'payment_environment_mismatch', error: 'payment_environment_mismatch' });
        return;
    }
    let payment;
    try {
        payment = await readTabbyPayment(record);
    } catch (error) {
        await releaseClaim(record, error.code === 'invalid_tabby_payment'
            ? { state: 'manual_review', next_check_at: null, action_required: 'payment_identity_mismatch', error: 'payment_identity_mismatch' }
            : { next_check_at: followUp(15000), error: 'payment_status_unavailable' });
        return;
    }
    if (payment.status === 'AUTHORIZED' && tabby.capturedAmount(payment) === 0) {
        try {
            await tabby.capturePayment({ id: record.tabby_payment_id, amount: record.amount_minor, referenceId: `capture-${record.reference}` });
            payment = await readTabbyPayment(record);
        } catch {
            await releaseClaim(record, { tabby_capture_requested_at: record.tabby_capture_requested_at || new Date(),
                next_check_at: followUp(10000), error: 'payment_capture_pending' });
            return;
        }
    }
    const captured = tabby.capturedAmount(payment);
    if (payment.status === 'CLOSED' && captured === record.amount_minor && tabby.refundedAmount(payment) === 0) {
        await releaseClaim(record, { state: 'payment_verified', payment_verified_at: new Date(),
            next_check_at: followUp(0) }, { error: '', redirect_url: '' });
    } else if (payment.status === 'REJECTED' || payment.status === 'EXPIRED' || payment.status === 'CLOSED' && captured === 0) {
        await releaseClaim(record, { state: 'payment_failed', next_check_at: null,
            error: payment.status === 'REJECTED' ? 'tabby_rejected' : payment.status === 'EXPIRED' ? 'tabby_expired' : 'tabby_closed' },
        { encrypted_details: '', redirect_url: '' });
    } else if (payment.status === 'CREATED') {
        // Tabby expires an unfinished checkout about 30 minutes after it starts.
        const late = Date.now() >= new Date(record.payment_expires_at).getTime() + 25 * 60 * 1000;
        await releaseClaim(record, { next_check_at: followUp(late ? 60000 : 10000),
            ...(late ? { action_required: 'payment_pending_after_expiry' } : {}) }, { error: '' });
    } else {
        // Partly captured or refunded before booking: a person decides.
        await releaseClaim(record, { state: 'manual_review', next_check_at: null,
            action_required: 'review_tabby_payment', error: 'tabby_payment_unexpected' });
    }
}

async function verifyPayment(record) {
    if (record.payment_provider === 'tabby') return verifyTabbyPayment(record);
    let intent;
    try {
        intent = await ziina.getIntent(record.ziina_intent_id);
    } catch (error) {
        await releaseClaim(record, error.code === 'invalid_ziina_intent'
            ? { state: 'manual_review', next_check_at: null, action_required: 'payment_identity_mismatch', error: 'payment_identity_mismatch' }
            : { next_check_at: followUp(15000), error: 'payment_status_unavailable' });
        return;
    }
    try {
        validProviderIdentity(record, intent);
    } catch {
        await releaseClaim(record, { state: 'manual_review', next_check_at: null,
            action_required: 'payment_identity_mismatch', error: 'payment_identity_mismatch' });
        return;
    }
    if (intent.status === 'completed') {
        await releaseClaim(record, { state: 'payment_verified', payment_verified_at: new Date(),
            next_check_at: followUp(0) }, { error: '', redirect_url: '' });
    } else if (intent.status === 'failed' || intent.status === 'canceled') {
        await releaseClaim(record, { state: 'payment_failed', next_check_at: null },
            { encrypted_details: '', redirect_url: '' });
    } else {
        const expired = Date.now() >= new Date(record.payment_expires_at).getTime();
        await releaseClaim(record, { next_check_at: followUp(expired ? 60000 : 10000),
            ...(expired ? { action_required: 'payment_pending_after_expiry' } : {}) }, { error: '' });
    }
}

// A confirmed supplier booking: our Booking record first, then the confirmation email.
async function confirmBooking(record, partnerOrderId) {
    try {
        await bookingPersistence.persistConfirmedCheckout({ ...record, partner_order_id: partnerOrderId });
    } catch {
        await releaseClaim(record, { state: 'booking_confirmed', partner_order_id: partnerOrderId,
            notification_status: 'record_pending', action_required: 'persist_confirmed_booking', next_check_at: followUp(60000) });
        return;
    }
    let notification;
    try {
        notification = contactDetails(record);
    } catch {
        await releaseClaim(record, { state: 'booking_confirmed', partner_order_id: partnerOrderId,
            notification_status: 'review', action_required: 'review_notification_details', next_check_at: null },
        { encrypted_details: '', redirect_url: '', error: '' });
        return;
    }
    await releaseClaim(record, { state: 'booking_confirmed', partner_order_id: partnerOrderId,
        ...notification, notification_status: 'voucher_pending', next_check_at: followUp(0) },
    { encrypted_details: '', redirect_url: '', error: '', action_required: '' });
}

// The supplier definitely did not book: the guest is refunded in full.
async function failBooking(record, error) {
    let contact;
    try { contact = contactDetails(record); }
    catch { contact = { refund_notification_status: 'review', action_required: 'review_refund_notification_details' }; }
    await releaseClaim(record, { state: 'booking_failed', next_check_at: followUp(0), ...contact, error }, { encrypted_details: '' });
}

let hyperguestBooking;
function reconcileHyperguestBooking(record) {
    hyperguestBooking ||= require('./hyperguestCheckoutBooking').createHyperguestCheckoutBooking();
    return hyperguestBooking.reconcile(record, {
        claim: (current, fields, conditions, leaseMs) => updateClaim(current, fields, {}, conditions, leaseMs),
        release: (current, fields, unset = {}) => releaseClaim(current, fields, unset),
        confirm: confirmBooking,
        fail: failBooking,
        decryptDetails: current => checkout.decryptDetails(current),
        followUp
    });
}

async function reconcileBooking(record) {
    if (!record.payment_verified_at || typeof record.ziina_test !== 'boolean'
        || process.env.ZIINA_TEST_MODE !== String(record.ziina_test)) {
        await releaseClaim(record, { state: 'manual_review', next_check_at: null, action_required: 'payment_not_verified' });
        return;
    }
    if (!require('./checkoutSuppliers').sameSupplierAccount(record)) {
        await releaseClaim(record, { state: 'manual_review', next_check_at: null,
            action_required: 'supplier_environment_mismatch' });
        return;
    }
    if (record.supplier === 'hyperguest') {
        await reconcileHyperguestBooking(record);
        return;
    }
    let result;
    try {
        result = await booking.checkProcess(record.booking_process_id);
    } catch {
        await releaseClaim(record, { next_check_at: followUp(15000), error: 'supplier_status_unavailable' });
        return;
    }
    if (record.partner_order_id && result.partner_order_id !== record.partner_order_id) {
        await releaseClaim(record, { state: 'manual_review', next_check_at: null, action_required: 'supplier_identity_mismatch' });
        return;
    }
    if (result.status === 'failed') {
        if (!result.partner_order_id) {
            await releaseClaim(record, { state: 'manual_review', next_check_at: null, action_required: 'supplier_identity_mismatch' });
            return;
        }
        let supplier;
        try {
            supplier = await ratehawk.checkBookingProcess(result.partner_order_id);
        } catch {
            await releaseClaim(record, { state: 'booking_pending', next_check_at: followUp(60000),
                action_required: 'verify_supplier_failure' });
            return;
        }
        if (supplier.status === 'confirmed') result = { ...result, status: 'confirmed' };
        else if (supplier.status !== 'failed') {
            await releaseClaim(record, { state: 'booking_pending', next_check_at: followUp(60000),
                action_required: 'verify_supplier_failure' });
            return;
        }
    }
    if (result.status === 'confirmed' && result.partner_order_id) {
        try {
            await bookingPersistence.persistConfirmedCheckout({ ...record, partner_order_id: result.partner_order_id });
        } catch {
            await releaseClaim(record, { state: 'booking_confirmed', partner_order_id: result.partner_order_id,
                notification_status: 'record_pending', action_required: 'persist_confirmed_booking', next_check_at: followUp(60000) });
            return;
        }
        let notification;
        try {
            notification = contactDetails(record);
        } catch {
            await releaseClaim(record, { state: 'booking_confirmed', partner_order_id: result.partner_order_id,
                notification_status: 'review', action_required: 'review_notification_details', next_check_at: null },
            { encrypted_details: '', redirect_url: '', error: '' });
            return;
        }
        await releaseClaim(record, { state: 'booking_confirmed', partner_order_id: result.partner_order_id,
            ...notification, notification_status: 'voucher_pending', next_check_at: followUp(0) },
        { encrypted_details: '', redirect_url: '', error: '', action_required: '' });
        return;
    }
    if (['failed', 'expired'].includes(result.status)) {
        let contact;
        try { contact = contactDetails(record); }
        catch { contact = { refund_notification_status: 'review', action_required: 'review_refund_notification_details' }; }
        await releaseClaim(record, { state: 'booking_failed', next_check_at: followUp(0),
            ...contact, error: 'supplier_booking_failed' }, { encrypted_details: '' });
        return;
    }
    if (result.status === 'cancelled') {
        await releaseClaim(record, { state: 'manual_review', next_check_at: null, action_required: 'review_supplier_cancellation' });
        return;
    }
    if (['finishing', 'processing', '3ds'].includes(result.status)) {
        await releaseClaim(record, { state: 'booking_pending', partner_order_id: result.partner_order_id,
            next_check_at: followUp(result.timed_out ? 60000 : 5000),
            ...(result.timed_out || result.status === '3ds' ? { action_required: 'review_supplier_pending' } : {}) });
        return;
    }
    if (result.status !== 'form_ready' && result.status !== 'card_ready') {
        await releaseClaim(record, { state: 'manual_review', next_check_at: null, action_required: 'review_supplier_status' });
        return;
    }
    if (!payment.isCheckoutReady()
        || Date.now() >= new Date(record.form_expires_at).getTime() - 60000
        || Date.now() >= new Date(record.payment_expires_at).getTime()) {
        let contact;
        try { contact = contactDetails(record); }
        catch { contact = { refund_notification_status: 'review', action_required: 'review_refund_notification_details' }; }
        await releaseClaim(record, { state: 'booking_failed', next_check_at: followUp(0),
            ...contact, error: 'supplier_form_unavailable' }, { encrypted_details: '' });
        return;
    }
    if (record.state === 'payment_verified') {
        await releaseClaim(record, { state: 'booking_pending', partner_order_id: result.partner_order_id,
            next_check_at: followUp(0) });
        return;
    }
    if (record.state !== 'booking_pending' || !result.partner_order_id || result.status !== 'form_ready') {
        await releaseClaim(record, { state: 'manual_review', next_check_at: null, action_required: 'review_supplier_form' });
        return;
    }
    let details;
    try {
        details = checkout.decryptDetails(record);
    } catch {
        await releaseClaim(record, { state: 'booking_failed', next_check_at: followUp(0),
            error: 'guest_details_unavailable' });
        return;
    }
    try {
        await booking.finishProcess(record.booking_process_id, {
            user: details.user, rooms: details.rooms, payment_type: record.supplier_payment
        });
    } catch {
        await releaseClaim(record, { state: 'manual_review', next_check_at: null,
            action_required: 'review_supplier_finish', error: 'supplier_finish_unknown' });
        return;
    }
    await releaseClaim(record, { next_check_at: followUp(5000) });
}

/*
 * Refund a captured Tabby payment: all of it when the hotel could not be booked, or the amount the
 * cancellation allows. Tabby records the refund at once; the same reference_id never refunds twice,
 * so an unknown outcome is settled by reading the payment and, if needed, asking again.
 */
async function reconcileTabbyRefund(record) {
    if (!record.payment_verified_at || !record.tabby_payment_id || !tabbyEnvironmentMatches(record)) {
        await releaseClaim(record, { state: 'refund_review', next_check_at: null, action_required: 'refund_configuration_unavailable' });
        return;
    }
    if (record.state === 'booking_failed' || record.state === 'booking_cancelled') {
        if (record.state === 'booking_cancelled') {
            const cancellation = await BookingCancellation.findById(record.partner_order_id).lean();
            if (!cancellation || cancellation.checkout_attempt_id !== record._id
                || cancellation.request_hash !== record.cancellation_request_hash
                || !Number.isSafeInteger(record.refund_amount_minor) || record.refund_amount_minor < 0
                || record.refund_amount_minor > record.amount_minor
                || cancellation.customer_refund_amount_minor !== record.refund_amount_minor) {
                await releaseClaim(record, { state: 'refund_review', next_check_at: null, action_required: 'refund_authorization_mismatch' });
                return;
            }
            if (cancellation.state !== 'cancelled') {
                await releaseClaim(record, { next_check_at: followUp(60000), action_required: 'verify_supplier_cancellation' });
                return;
            }
            if (record.refund_amount_minor === 0) {
                await releaseClaim(record, { refund_status: 'not_due', next_check_at: null });
                return;
            }
        }
        if (!tabby.isTabbyReady()) {
            await releaseClaim(record, { state: 'refund_review', next_check_at: null, action_required: 'refund_configuration_unavailable' });
            return;
        }
        const claimed = await updateClaim(record, { state: 'refund_creating', refund_id: crypto.randomUUID(),
            refund_amount_minor: record.state === 'booking_failed' ? record.amount_minor : record.refund_amount_minor,
            refund_status: 'pending', refund_sent_at: new Date(), next_check_at: followUp(15000) });
        await sendTabbyRefund(claimed);
        return;
    }
    let payment;
    try { payment = await readTabbyPayment(record); }
    catch (error) {
        await releaseClaim(record, error.code === 'invalid_tabby_payment'
            ? { state: 'refund_review', next_check_at: null, action_required: 'refund_identity_mismatch', error: 'refund_identity_mismatch' }
            : { state: 'refund_unknown', next_check_at: followUp(60000), action_required: 'reconcile_refund', error: 'refund_status_unavailable' });
        return;
    }
    const refund = tabby.findRefund(payment, record.refund_id);
    if (refund && tabby.amountMinor(refund.amount) === record.refund_amount_minor) await completeRefund(record);
    else if (refund) await releaseClaim(record, { state: 'refund_review', next_check_at: null, action_required: 'refund_identity_mismatch', error: 'refund_identity_mismatch' });
    else await sendTabbyRefund(record);
}

async function sendTabbyRefund(record) {
    try {
        const payment = tabby.validatePayment(await tabby.refundPayment({ id: record.tabby_payment_id, amount: record.refund_amount_minor,
            referenceId: record.refund_id, reason: record.state === 'booking_cancelled' || record.cancellation_request_hash ? 'Booking cancelled' : 'Hotel booking could not be confirmed' }),
        { id: record.tabby_payment_id, amount: record.amount_minor, test: record.tabby_test, reference: record.reference });
        const refund = tabby.findRefund(payment, record.refund_id);
        if (!refund || tabby.amountMinor(refund.amount) !== record.refund_amount_minor) throw new Error('refund_not_recorded');
        await releaseClaim(record, { state: 'refund_pending', refund_status: 'pending', next_check_at: followUp(0) }, { encrypted_details: '', error: '' });
    } catch (error) {
        // Tabby refused the refund itself (for example a disputed payment): a person takes over.
        const refused = [400, 409].includes(error?.httpStatus);
        await releaseClaim(record, refused
            ? { state: 'refund_review', refund_status: 'failed', next_check_at: null, action_required: 'refund_failed', error: 'refund_refused' }
            : { state: 'refund_unknown', next_check_at: followUp(30000), action_required: 'reconcile_refund', error: 'refund_outcome_unknown' });
    }
}

async function completeRefund(record) {
    const canNotify = Boolean(record.encrypted_notification);
    await releaseClaim(record, { state: 'refund_completed', refund_status: 'completed',
        refund_verified_at: new Date(), refund_notification_status: canNotify ? 'pending' : 'review',
        next_check_at: canNotify ? followUp(0) : null,
        ...(canNotify ? {} : { action_required: 'review_refund_notification_details' }) },
    { encrypted_details: '', error: '', ...(canNotify ? { action_required: '' } : {}) });
}

async function reconcileRefund(record) {
    if (record.payment_provider === 'tabby') return reconcileTabbyRefund(record);
    if (!record.payment_verified_at || !record.ziina_intent_id || typeof record.ziina_test !== 'boolean') {
        await releaseClaim(record, { state: 'manual_review', next_check_at: null, action_required: 'refund_identity_review' });
        return;
    }
    if (record.ziina_account_id !== process.env.ZIINA_ACCOUNT_ID
        || process.env.ZIINA_TEST_MODE !== String(record.ziina_test)) {
        await releaseClaim(record, { state: 'refund_review', next_check_at: null,
            action_required: 'refund_configuration_unavailable' });
        return;
    }
    if (record.state === 'booking_failed' || record.state === 'booking_cancelled') {
        if (record.state === 'booking_cancelled') {
            const cancellation = await BookingCancellation.findById(record.partner_order_id).lean();
            if (!cancellation || cancellation.checkout_attempt_id !== record._id
                || cancellation.request_hash !== record.cancellation_request_hash
                || !Number.isSafeInteger(record.refund_amount_minor) || record.refund_amount_minor < 0
                || record.refund_amount_minor > record.amount_minor
                || cancellation.customer_refund_amount_minor !== record.refund_amount_minor) {
                await releaseClaim(record, { state: 'refund_review', next_check_at: null,
                    action_required: 'refund_authorization_mismatch' });
                return;
            }
            if (cancellation.state !== 'cancelled') {
                await releaseClaim(record, { next_check_at: followUp(60000), action_required: 'verify_supplier_cancellation' });
                return;
            }
        }
        if (record.state === 'booking_cancelled' && record.refund_amount_minor === 0) {
            await releaseClaim(record, { refund_status: 'not_due', next_check_at: null });
            return;
        }
        if (!payment.isRefundReady() || record.ziina_account_id !== process.env.ZIINA_ACCOUNT_ID
            || process.env.ZIINA_TEST_MODE !== String(record.ziina_test)) {
            await releaseClaim(record, { state: 'refund_review', next_check_at: null, action_required: 'refund_configuration_unavailable' });
            return;
        }
        const claimed = await updateClaim(record, { state: 'refund_creating', refund_id: crypto.randomUUID(),
            refund_amount_minor: record.state === 'booking_failed' ? record.amount_minor : record.refund_amount_minor,
            refund_status: 'pending', refund_sent_at: new Date(), next_check_at: followUp(15000) });
        await sendZiinaRefund(claimed);
        return;
    }
    let refund;
    try {
        refund = await ziina.getRefund(record.refund_id);
        ziina.validateRefund(refund, { id: record.refund_id, intentId: record.ziina_intent_id,
            amount: record.refund_amount_minor || record.amount_minor, currency: record.currency });
    } catch (error) {
        if (error.code === 'invalid_ziina_refund') {
            await releaseClaim(record, { state: 'refund_review', next_check_at: null, action_required: 'refund_identity_mismatch', error: 'refund_identity_mismatch' });
            return;
        }
        // Ziina has no refund under our id: the original send never reached it. Once a send could no
        // longer be in flight, send it again with the same id (one refund id per checkout, never a new one).
        if (error.ziinaCode === 'REFUND_NOT_FOUND' && ['refund_unknown', 'refund_creating'].includes(record.state)
            && Date.now() - new Date(record.refund_sent_at || 0).getTime() > REFUND_RESEND_AFTER_MS
            && payment.isRefundReady()) {
            logger.warn('Ziina has no record of the refund; sending it again with the same id', { reference: record.reference });
            await sendZiinaRefund(record);
            return;
        }
        await releaseClaim(record, { state: 'refund_unknown', next_check_at: followUp(refundCheckDelay(record)),
            action_required: 'reconcile_refund', error: 'refund_status_unavailable' });
        return;
    }
    if (refund.status === 'completed') {
        const canNotify = Boolean(record.encrypted_notification);
        await releaseClaim(record, { state: 'refund_completed', refund_status: 'completed',
            refund_verified_at: new Date(), refund_notification_status: canNotify ? 'pending' : 'review',
            next_check_at: canNotify ? followUp(0) : null,
            ...(canNotify ? {} : { action_required: 'review_refund_notification_details' }) },
        { encrypted_details: '', error: '', ...(canNotify ? { action_required: '' } : {}) });
    } else if (refund.status === 'failed') {
        await releaseClaim(record, { state: 'refund_review', refund_status: 'failed',
            action_required: 'refund_failed', next_check_at: null });
    } else {
        await releaseClaim(record, { state: 'refund_pending', refund_status: 'pending', next_check_at: followUp(refundCheckDelay(record)) });
    }
}

async function reconcileRefundNotification(record) {
    if (record.refund_notification_status === 'sending') {
        await releaseClaim(record, { refund_notification_status: 'unknown', next_check_at: null,
            action_required: 'reconcile_refund_email' });
        return;
    }
    if (record.refund_notification_status !== 'pending' || !record.refund_verified_at || !record.encrypted_notification
        || !Number.isSafeInteger(record.refund_amount_minor) || record.refund_amount_minor <= 0) {
        await releaseClaim(record, { refund_notification_status: 'review', next_check_at: null,
            action_required: 'review_refund_notification_details' });
        return;
    }
    let contact;
    try { contact = checkout.decryptDetails({ encrypted_details: record.encrypted_notification }); }
    catch {
        await releaseClaim(record, { refund_notification_status: 'review', next_check_at: null,
            action_required: 'review_refund_notification_details' });
        return;
    }
    const claimed = await updateClaim(record, { refund_notification_status: 'sending',
        refund_notification_attempted_at: new Date(), next_check_at: followUp(120000) });
    try {
        await notification.sendRefundConfirmation({ ...contact, reference: claimed.reference,
            currency: claimed.currency, amountMinor: claimed.refund_amount_minor, sandbox: claimed.ziina_test === true });
        await releaseClaim(claimed, { refund_notification_status: 'sent', refund_notification_sent_at: new Date(),
            next_check_at: null }, { error: '', action_required: '' });
    } catch {
        await releaseClaim(claimed, { refund_notification_status: 'unknown', next_check_at: null,
            action_required: 'reconcile_refund_email', error: 'notification_outcome_unknown' });
    }
}

async function reconcileConfirmation(record) {
    if (record.cancellation_request_hash) {
        await releaseClaim(record, { next_check_at: null });
        return;
    }
    if (!require('./checkoutSuppliers').sameSupplierAccount(record)) {
        await releaseClaim(record, { notification_status: 'review', next_check_at: null,
            action_required: 'supplier_environment_mismatch' });
        return;
    }
    if (record.notification_status === 'sent') {
        await releaseClaim(record, { next_check_at: null });
        return;
    }
    if (record.notification_status === 'sending') {
        await releaseClaim(record, { notification_status: 'unknown', next_check_at: null,
            action_required: 'reconcile_confirmation_email' });
        return;
    }
    if (record.notification_status !== 'voucher_pending' || !record.partner_order_id || !record.encrypted_notification) {
        await releaseClaim(record, { notification_status: 'review', next_check_at: null,
            action_required: 'review_notification_details' });
        return;
    }
    let contact;
    try {
        contact = checkout.decryptDetails({ encrypted_details: record.encrypted_notification });
    } catch {
        await releaseClaim(record, { notification_status: 'review', next_check_at: null,
            action_required: 'review_notification_details' });
        return;
    }
    // HyperGuest has no supplier voucher: our own confirmation is the document.
    let pdfBuffer = null;
    if (record.supplier !== 'hyperguest') try {
        pdfBuffer = await ratehawk.retrieveVoucher({ partner_order_id: record.partner_order_id, language: 'en' });
    } catch (error) {
        // Codes only: no guest details reach the log.
        logger.warn('Checkout confirmation waiting for supplier voucher', { reference: record.reference, error: /^[a-z][a-z0-9_]{0,79}$/.test(error?.message || '') ? error.message : 'unexpected_error' });
        await releaseClaim(record, { next_check_at: followUp(60000),
            action_required: 'voucher_unavailable', error: 'voucher_unavailable' }, {},
        { cancellation_request_hash: { $exists: false } });
        return;
    }
    const claimed = await updateClaim(record, { notification_status: 'sending', notification_attempted_at: new Date(),
        next_check_at: followUp(120000) }, {}, { cancellation_request_hash: { $exists: false }, notification_status: 'voucher_pending' });
    try {
        await notification.sendVoucherConfirmation({ ...contact, reference: claimed.reference,
            ownerSubject: claimed.ownerSubject, realm: claimed.realm,
            provider: require('./checkoutSuppliers').supplierOf(claimed),
            ...(claimed.supplier === 'hyperguest' ? { remarks: claimed.hyperguest_booking?.remarks || [] } : {}),
            supplierReference: claimed.partner_order_id, sandbox: claimed.ziina_test,
            currency: claimed.currency, amountMinor: claimed.amount_minor, pdfBuffer });
        await releaseClaim(claimed, { notification_status: 'sent', notification_sent_at: new Date(),
            next_check_at: null },
        { error: '', action_required: '' });
        logger.info('Checkout confirmation email sent', { reference: claimed.reference });
    } catch (error) {
        logger.warn('Checkout confirmation email failed', { reference: claimed.reference, error: /^[a-z][a-z0-9_]{0,79}$/.test(error?.message || '') ? error.message : 'unexpected_error' });
        await releaseClaim(claimed, { notification_status: 'unknown', next_check_at: null,
            action_required: 'reconcile_confirmation_email', error: 'notification_outcome_unknown' });
    }
}

async function reconcileAttempt(id) {
    const record = await CheckoutAttempt.findById(id).lean();
    if (!record || !RECONCILE_STATES.includes(record.state)
        || !record.next_check_at || new Date(record.next_check_at).getTime() > Date.now()) {
        return record && checkout.publicView(record);
    }
    const now = new Date();
    const leaseId = crypto.randomUUID();
    const claimed = await CheckoutAttempt.findOneAndUpdate({
        _id: id, state: record.state, next_check_at: { $lte: now },
        $or: [{ lease_until: { $exists: false } }, { lease_until: { $lte: now } }]
    }, { $set: { lease_id: leaseId, lease_until: followUp(120000) } }, { new: true }).lean();
    if (!claimed) return checkout.publicView(await CheckoutAttempt.findById(id).lean());
    if (claimed.state === 'preparing' || claimed.state === 'intent_creating') {
        const longRunning = Date.now() - new Date(claimed.createdAt || now).getTime() > 15 * 60 * 1000;
        await releaseClaim(claimed, longRunning ? { state: claimed.state === 'preparing' ? 'preflight_failed' : 'intent_unknown',
            action_required: claimed.state === 'preparing' ? 'retry_with_new_offer' : 'reconcile_payment_intent', next_check_at: null }
            : { next_check_at: followUp(60000) });
    } else if (claimed.state === 'awaiting_payment') {
        await verifyPayment(claimed);
    } else if (['payment_verified', 'booking_pending'].includes(claimed.state)) {
        await reconcileBooking(claimed);
    } else if (claimed.state === 'booking_confirmed') {
        if (claimed.notification_status === 'record_pending') await reconcileBooking(claimed);
        else await reconcileConfirmation(claimed);
    } else if (claimed.state === 'refund_completed') {
        await reconcileRefundNotification(claimed);
    } else {
        await reconcileRefund(claimed);
    }
    return checkout.publicView(await CheckoutAttempt.findById(id).lean());
}

async function reconcilePendingCheckouts() {
    const records = await CheckoutAttempt.find({ state: { $in: RECONCILE_STATES }, next_check_at: { $lte: new Date() },
        $or: [{ lease_until: { $exists: false } }, { lease_until: { $lte: new Date() } }] })
        .select('_id').sort({ next_check_at: 1 }).limit(10).lean();
    const results = await Promise.allSettled(records.map(record => reconcileAttempt(record._id)));
    return { checked: records.length, failed: results.filter(result => result.status === 'rejected').length };
}

async function purgeExpiredNotificationContacts(now = new Date()) {
    return CheckoutAttempt.updateMany({ notification_delete_at: { $lte: now },
        encrypted_notification: { $exists: true },
        $or: [{ lease_until: { $exists: false } }, { lease_until: { $lte: now } }] },
    { $unset: { encrypted_notification: '' } });
}

function startCheckoutWorker() {
    let running = false;
    const tick = async () => {
        if (running || mongoose.connection.readyState !== 1) return;
        running = true;
        try {
            const result = await reconcilePendingCheckouts();
            if (result.failed) logger.warn('Checkout reconciliation needs retry', { failed: result.failed });
            await purgeExpiredNotificationContacts();
            await require('./cancellationReceiptService').processPendingReceipts();
            await require('./refundAlertService').alertStuckRefunds();
        } catch {
            logger.error('Checkout reconciliation unavailable');
        } finally {
            running = false;
        }
    };
    const timer = setInterval(tick, 5000);
    timer.unref();
    void tick();
    return () => clearInterval(timer);
}

module.exports = { reconcileAttempt, reconcilePendingCheckouts, purgeExpiredNotificationContacts, startCheckoutWorker };
