const mongoose = require('mongoose');

// Who changed a checkout by hand in Desk, when, and what they recorded. Never edited or deleted.
const schema = new mongoose.Schema({
    reference: { type: String, required: true },
    checkout_id: String,
    action: { type: String, required: true, enum: ['manual_refund'] },
    actor: { type: String, required: true },
    role: String,
    at: { type: Date, default: Date.now },
    details: { type: mongoose.Schema.Types.Mixed, default: {} }
}, { versionKey: false });
schema.index({ reference: 1, at: -1 });

module.exports = mongoose.models.CheckoutAudit || mongoose.model('CheckoutAudit', schema);
