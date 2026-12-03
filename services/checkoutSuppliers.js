'use strict';

// Which supplier a checkout, booking or cancellation belongs to, and the identity
// of the supplier account it was made with. A record made with one account (for
// example HyperGuest's development token) is never booked, cancelled or refunded
// through another.

const crypto = require('node:crypto');
const payment = require('./paymentService');

const CHECKOUT_SUPPLIERS = Object.freeze(['ratehawk', 'hyperguest']);

const isCheckoutProvider = value => CHECKOUT_SUPPLIERS.includes(value);

function supplierOf(record) {
    return record?.supplier === 'hyperguest' ? 'hyperguest' : 'ratehawk';
}

function hyperguestIdentity(env = process.env) {
    const token = env.HYPERGUEST_API_TOKEN;
    if (typeof token !== 'string' || !token || token !== token.trim()) return null;
    const environment = String(env.HYPERGUEST_ENV || 'development').trim().toLowerCase();
    const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
    return crypto.createHash('sha256').update(JSON.stringify(['hyperguest', environment, tokenHash])).digest('hex');
}

function supplierIdentityFor(recordOrSupplier, env = process.env) {
    const supplier = typeof recordOrSupplier === 'string' ? recordOrSupplier : supplierOf(recordOrSupplier);
    return supplier === 'hyperguest' ? hyperguestIdentity(env) : payment.supplierIdentity(env);
}

function sameSupplierAccount(record, env = process.env) {
    const current = supplierIdentityFor(record, env);
    return Boolean(record?.supplier_identity && current && record.supplier_identity === current);
}

module.exports = { CHECKOUT_SUPPLIERS, isCheckoutProvider, supplierOf, hyperguestIdentity, supplierIdentityFor, sameSupplierAccount };
