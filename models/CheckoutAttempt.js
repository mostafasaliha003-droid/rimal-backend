const mongoose = require('mongoose');

const checkoutAttemptSchema = new mongoose.Schema({
    _id: String,
    reference: { type: String, required: true, unique: true },
    request_hash: { type: String, required: true, unique: true },
    ownerSubject: { type: String, immutable: true, index: true },
    realm: { type: String, immutable: true, index: true },
    state: {
        type: String, required: true,
        enum: ['preparing', 'preflight_failed', 'intent_creating', 'intent_unknown', 'awaiting_payment',
            'payment_failed', 'payment_verified', 'booking_pending', 'booking_confirmed', 'booking_cancelled', 'booking_failed',
            'refund_creating', 'refund_unknown', 'refund_pending', 'refund_completed', 'refund_review', 'manual_review']
    },
    amount_minor: Number,
    currency: String,
    payment_quote: mongoose.Schema.Types.Mixed,
    ziina_test: Boolean,
    // Which provider takes the payment. Absent on older attempts, which are all Ziina.
    payment_provider: { type: String, enum: ['ziina', 'tabby'] },
    tabby_test: Boolean,
    tabby_session_id: String,
    tabby_payment_id: { type: String, unique: true, sparse: true },
    tabby_capture_requested_at: Date,
    ziina_intent_id: { type: String, unique: true, sparse: true },
    ziina_account_id: String,
    ziina_operation_id: String,
    payment_verified_at: Date,
    redirect_url: String,
    app_return: { type: String, enum: ['mkhadda', 'mkhadda-preview'] },
    partner_order_id: String,
    // Which supplier books the stay. Absent on older attempts, which are all RateHawk.
    supplier: { type: String, enum: ['ratehawk', 'hyperguest'] },
    // HyperGuest: property, dates, rooms with the prebooked room/rate/price, our
    // agency reference and the remarks shown to the guest. No card data.
    hyperguest_booking: mongoose.Schema.Types.Mixed,
    hyperguest_create_started_at: Date,
    supplier_identity: String,
    cancellation_request_hash: String,
    booking_process_id: String,
    supplier_payment: mongoose.Schema.Types.Mixed,
    prebook_snapshot: mongoose.Schema.Types.Mixed,
    form_expires_at: Date,
    payment_expires_at: Date,
    encrypted_details: { iv: String, tag: String, ciphertext: String },
    encrypted_notification: { iv: String, tag: String, ciphertext: String },
    notification_status: String,
    notification_attempted_at: Date,
    notification_sent_at: Date,
    notification_delete_at: Date,
    refund_id: { type: String, unique: true, sparse: true },
    refund_amount_minor: Number,
    refund_status: String,
    refund_sent_at: Date,
    refund_verified_at: Date,
    refund_notification_status: String,
    refund_notification_attempted_at: Date,
    refund_notification_sent_at: Date,
    refund_alert_sent_at: Date,
    // A refund made outside the automatic flow (e.g. in the Ziina dashboard) and recorded in Desk.
    refund_manual: { provider_reference: String, note: String, by: String, at: Date },
    next_check_at: Date,
    lease_id: String,
    lease_until: Date,
    error: String,
    action_required: String
}, { timestamps: true, bufferCommands: false });

checkoutAttemptSchema.index({ state: 1, next_check_at: 1 });

module.exports = mongoose.models.CheckoutAttempt || mongoose.model('CheckoutAttempt', checkoutAttemptSchema);
