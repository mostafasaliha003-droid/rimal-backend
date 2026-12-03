import { useEffect, useRef, useState } from 'react';
import { ArrowRight, CalendarDays, CreditCard, Info, MapPin, ShieldCheck } from 'lucide-react';
import GuestForm from './components/GuestForm';
import LiveBookingStatus from './components/LiveBookingStatus';
import SupportContactLink from './components/SupportContactLink';
import BookingAPI from './services/bookingApi';
import { CancellationPolicy, SupplierRemarks } from './components/RoomCard';
import PriceDisplay from './components/PriceDisplay';
import { trackBookingEvent } from './services/analytics';
import { useLanguage } from './i18n';
import { clearUserSession, userAccessToken } from './services/authSession';
import { pendingPayment, settlePayment, paymentSettled, paymentRedirect } from './services/pendingPayment';
import { stayCharges, taxInclusion } from './services/stayCharges';
import { PAYMENT_CURRENCIES, preferredPaymentCurrency } from './services/paymentCurrency';

const initialGuest = { firstName: '', lastName: '', email: '', phone: '', specialRequests: '' };
function rememberPayment(result, key) {
    if (!result.reference || !result.access_token) throw new Error('checkout_reference_unavailable');
    const attempt = { reference: result.reference, accessToken: result.access_token, key };
    sessionStorage.setItem('remal_payment_attempt', JSON.stringify(attempt));
    return attempt;
}
const statusLink = reference => '/checkout?payment=pending&ref=' + encodeURIComponent(reference);
const pendingStatuses = new Set([
    'preparing',
    'intent_creating',
    'awaiting_payment',
    'payment_verified',
    'booking_pending',
    'booking_failed',
    'refund_creating',
    'refund_unknown',
    'refund_pending'
]);

function readStoredBooking(booking) {
    if (booking) return booking;
    try {
        const stored = sessionStorage.getItem('remal_checkout');
        return stored ? JSON.parse(stored) : null;
    } catch {
        return null;
    }
}

function BookingSummary({ booking, room, total, currency, displayCurrency, displayRates, canPay, isAffiliate = false }) {
    const { t, language } = useLanguage();
    const ar = language === 'ar';
    const localTaxes = (room.taxes || []).filter(tax => tax && taxInclusion(tax.included_by_supplier) === 'excluded');
    const charges = stayCharges(room, total, currency, isAffiliate);
    const show = rows => rows.map(({amount, currency}) => <bdi key={currency} className="me-3 inline-block">{amount} {currency}</bdi>);

    return (
        <aside aria-label={t('checkout.summary', 'ملخص الحجز والسعر')} className="order-1 h-fit lg:order-2 lg:sticky lg:top-28">
            <div className="overflow-hidden rounded-3xl border border-slate-200 bg-white shadow-[0_18px_42px_rgba(15,35,55,0.10)]">
                <div className="relative overflow-hidden bg-[var(--remal-navy)] p-6 text-white sm:p-7">
                    <div className="absolute inset-0 opacity-10 [background:radial-gradient(ellipse_at_top_right,_white,_transparent_65%)]" />
                    <div className="relative">
                        <p className="eyebrow text-cyan-200">{t('checkout.summary', 'ملخص الحجز')}</p>
                        <h2 className="mt-2 text-2xl font-black leading-tight">{booking.hotelName || 'Hotel'}</h2>
                        <p className="mt-3 flex min-w-0 flex-wrap items-center gap-2 break-words text-sm font-semibold text-slate-300"><MapPin size={16} className="shrink-0" />{room.name || 'Room'}</p>
                    </div>
                </div>

                <div className="space-y-6 p-6 sm:p-7">
                    <div className="grid grid-cols-2 gap-3">
                        <div className="rounded-2xl border border-slate-100 bg-slate-50 p-4">
                            <p className="text-[11px] font-black text-slate-500">{t('checkout.checkin', 'تسجيل الوصول')}</p>
                            <p className="mt-2 flex items-center gap-1.5 text-sm font-black text-slate-900"><CalendarDays size={16} className="text-[var(--remal-blue)]" />{booking.checkin || '-'}</p>
                        </div>
                        <div className="rounded-2xl border border-slate-100 bg-slate-50 p-4">
                            <p className="text-[11px] font-black text-slate-500">{t('checkout.checkout', 'تسجيل المغادرة')}</p>
                            <p className="mt-2 flex items-center gap-1.5 text-sm font-black text-slate-900"><CalendarDays size={16} className="text-[var(--remal-blue)]" />{booking.checkout || '-'}</p>
                        </div>
                    </div>

                    <div>
                        <div className="flex flex-wrap items-end justify-between gap-4 border-b border-slate-100 pb-5">
                            <div className="min-w-0">
                                <p className="text-sm font-black text-slate-900">{t('checkout.priceBreakdown', 'تفصيل السعر')}</p>
                                <p className="mt-1 text-xs font-medium text-slate-500">{isAffiliate ? t('checkout.originalCurrency', 'بالعملة الأصلية للعرض') : t('checkout.paymentCurrency')}</p>
                            </div>
                            {currency && Number.isFinite(total) ? <PriceDisplay amount={total} currency={currency} displayCurrency={displayCurrency} displayRates={displayRates} className="max-w-full text-3xl font-black tracking-tight text-[var(--remal-blue)]" /> : <span className="font-bold text-slate-400">غير متاح</span>}
                        </div>

                        {localTaxes.length > 0 && (
                            <div className="mt-4 space-y-2 rounded-2xl border border-orange-100 bg-orange-50 p-4">
                                <p className="border-b border-orange-200/70 pb-2 text-xs font-black text-orange-900">{t('checkout.localTaxes', 'رسوم محلية تُدفع في الفندق')}</p>
                                {localTaxes.map((tax, index) => <div key={index} className="flex flex-wrap justify-between gap-3 text-[11px] font-bold text-orange-800"><span className="min-w-0 break-words">{tax.name}</span><span dir="ltr" className="break-words">{tax.amount} {tax.currency_code}</span></div>)}
                            </div>
                        )}
                    </div>

                    <div className="rounded-2xl border border-cyan-100 bg-cyan-50 p-4" aria-live="polite" aria-atomic="true">
                        <p className="text-xs font-bold">{ar ? 'إجمالي الإقامة حسب المبالغ المعلنة' : 'Stay total from disclosed amounts'}</p>
                        <p className="mt-1 text-2xl font-bold">{charges.stay.length ? show(charges.stay) : '—'}</p>
                        <p className="mt-3 text-sm">{ar ? 'يُدفع في الفندق' : 'Due at the property'} · {charges.hotel.length ? show(charges.hotel) : charges.incomplete ? '—' : <bdi>0 {currency}</bdi>}</p>
                        {charges.incomplete && <p className="mt-2 text-xs">{ar ? 'بعض المبالغ أو الرسوم غير محددة في العرض.' : 'Some charges or amounts have not been specified.'}</p>}
                    </div>

                    <div className="space-y-3">
                        <p className="flex items-start gap-3 rounded-2xl border border-emerald-100 bg-emerald-50 p-4 text-xs font-bold leading-6 text-emerald-900"><ShieldCheck size={18} className="mt-0.5 shrink-0 text-emerald-700" />{isAffiliate
                            ? t('checkout.hotelPayment', 'تدفع في الفندق وفق شروط العرض')
                            : t('checkout.ziina', 'سيتم تحويلك إلى بوابة Ziina الآمنة بعد التحقق من السعر والتوفر.')}</p>
                        <p className="flex items-start gap-3 rounded-2xl border border-slate-100 bg-slate-50 p-4 text-xs font-bold leading-6 text-slate-700"><CreditCard size={18} className="mt-0.5 shrink-0 text-[var(--remal-blue)]" />{isAffiliate
                            ? canPay ? t('checkout.affiliateCurrency', `سعر الفندق بالعملة: ${currency}. لا يتم إرسال هذا الحجز إلى Ziina.`, { currency }) : t('checkout.affiliateUnavailable', 'حجز الدفع في الفندق غير متاح لهذا العرض حالياً.')
                            : canPay ? t('checkout.offerCurrency', `عملة العرض: ${currency}. سيتم خصم هذا المبلغ عبر Ziina، وتظهر الرسوم المحلية غير المشمولة أعلاه.`, { currency }) : t('checkout.noOnlinePayment', `عملة العرض: ${currency || 'غير محددة'}. الدفع الإلكتروني لهذا العرض غير متاح حالياً.`, { currency: currency || 'غير محددة' })}</p>
                    </div>

                    <CancellationPolicy cancellation={room.cancellation} currency={room.currency} />
                    <SupplierRemarks remarks={room.originalRate?.remarks} />
                </div>
            </div>
        </aside>
    );
}

export default function Checkout({ booking, onBack, displayCurrency, displayRates }) {
    const { t, direction, language } = useLanguage();
    const [selectedBooking] = useState(() => readStoredBooking(booking));
    const [paymentCurrency, setPaymentCurrency] = useState(() => preferredPaymentCurrency(readStoredBooking(booking)?.residency || 'ae'));
    const [paymentQuote, setPaymentQuote] = useState(null);
    const [quoteError, setQuoteError] = useState('');
    const [quoteRefresh, setQuoteRefresh] = useState(0);
    const [statusConnection, setStatusConnection] = useState('loading');
    const [statusUpdatedAt, setStatusUpdatedAt] = useState(null);
    const sessionToken = userAccessToken();
    const query = new URLSearchParams(window.location.search);
    const paymentReturn = query.get('payment');
    const affiliateReturn = query.get('affiliate');
    const paymentReference = query.get('ref');
    const [guest, setGuest] = useState(() => {
        try {
            const draft = JSON.parse(sessionStorage.getItem('remal_guest_draft') || 'null');
            const room = selectedBooking?.room;
            const draftKey = `${room?.contract_source || 'b2b'}:${room?.book_hash || ''}`;
            if (draft?.key === draftKey || (!draft?.key && room?.contract_source !== 'affiliate' && draft?.hash === room?.book_hash)) return draft.guest;
        } catch { /* Continue with a fresh draft. */ }
        return {
            ...initialGuest,
            rooms: (selectedBooking?.guests || [{ adults: 2, children: [] }]).map(room => ({
                guests: [
                    ...Array.from({ length: room.adults }, () => ({ firstName: '', lastName: '', is_child: false })),
                    ...room.children.map(age => ({ firstName: '', lastName: '', is_child: true, age }))
                ]
            }))
        };
    });
    const [paymentAvailable, setPaymentAvailable] = useState(false);
    const [affiliateAvailable, setAffiliateAvailable] = useState(false);
    const [status, setStatus] = useState('idle');
    const [error, setError] = useState('');
    const [requiresLogin, setRequiresLogin] = useState(false);
    const [checkoutStatus, setCheckoutStatus] = useState(null);
    const [affiliateStatus, setAffiliateStatus] = useState(null);
    const paymentFailureTracked = useRef(false);
    const [restoreState, setRestoreState] = useState('checking');
    const [restoreVersion, setRestoreVersion] = useState(0);
    const [keyAllocated, setKeyAllocated] = useState(false);
    const submitLock = useRef(false);

    useEffect(() => {
        if (paymentReturn || affiliateReturn || !sessionToken) return undefined;
        let active = true;
        setRestoreState('checking');
        (async () => {
            const key = await pendingPayment();
            if (key) {
                const result = await BookingAPI.recoverZiinaIntent(key);
                if (!active) return;
                if (typeof result?.found !== 'boolean') throw new Error('invalid_recovery');
                if (result.found) {
                    const attempt = rememberPayment(result, key);
                    window.location.replace(statusLink(attempt.reference));
                    return;
                }
            }
            if (!active) return;
            const affiliate = JSON.parse(sessionStorage.getItem('remal_affiliate_attempt') || 'null');
            if (!affiliate?.settled && affiliate?.processId && affiliate.accessToken) {
                window.location.replace('/checkout?affiliate=pending&ref=' + encodeURIComponent(affiliate.processId));
                return;
            }
            setRestoreState('ready');
        })().catch(() => { if (active) setRestoreState('unavailable'); });
        return () => { active = false; };
    }, [paymentReturn, affiliateReturn, sessionToken, restoreVersion]);

    useEffect(() => {
        if (paymentReturn || affiliateReturn || !selectedBooking || selectedBooking.room?.contract_source === 'affiliate' || !sessionToken) return undefined;
        let active = true;
        const room = selectedBooking.room;
        const source = { hid: selectedBooking.hid, book_hash: room.book_hash, roomName: room.name,
            prebook_context: room.prebook_context, offer_context: room.offer_context,
            checkin: selectedBooking.checkin, checkout: selectedBooking.checkout, guests: selectedBooking.guests,
            currency: room.currency, total: Number(room.price), payment_currency: paymentCurrency };
        const cacheKey = JSON.stringify(source);
        setPaymentQuote(null); setQuoteError('');
        try {
            const saved = JSON.parse(sessionStorage.getItem('remal_checkout_payment_quote') || 'null');
            if (saved?.key === cacheKey && saved.quote?.expires_at > Date.now()) {
                setPaymentQuote(saved.quote); return undefined;
            }
        } catch { /* Obtain a new authenticated quote. */ }
        BookingAPI.createPaymentQuote(source).then(quote => {
            if (!active) return;
            if (!quote.token || quote.currency !== paymentCurrency || !Number.isFinite(quote.amount) || quote.amount <= 0
                || quote.expires_at <= Date.now()) throw new Error('invalid_quote');
            sessionStorage.setItem('remal_checkout_payment_quote', JSON.stringify({ key: cacheKey, quote }));
            setPaymentQuote(quote);
        }).catch(error => {
            if (!active) return;
            if (error.response?.status === 401) {
                clearUserSession(); setRequiresLogin(true); setError(t('checkout.signInRequired'));
            } else setQuoteError(t('checkout.quoteUnavailable'));
        });
        return () => { active = false; };
    }, [selectedBooking, paymentCurrency, paymentReturn, affiliateReturn, sessionToken, quoteRefresh]);

    useEffect(() => {
        let active = true;
        if (!paymentReturn && !affiliateReturn && selectedBooking) trackBookingEvent('checkout_started');
        const isAffiliateSelection = selectedBooking?.room?.contract_source === 'affiliate';
        const availabilityRequests = isAffiliateSelection
            ? [Promise.resolve(null), BookingAPI.affiliateAvailability()]
            : [BookingAPI.paymentAvailability()];
        Promise.allSettled(availabilityRequests).then(results => {
            if (!active) return;
            const payment = results[0];
            const affiliate = isAffiliateSelection ? results[1] : null;
            setPaymentAvailable(!isAffiliateSelection && payment.status === 'fulfilled' && payment.value.enabled === true);
            setAffiliateAvailable(isAffiliateSelection && affiliate.status === 'fulfilled' && affiliate.value.booking === true);
        });
        return () => { active = false; };
    }, [paymentReturn, affiliateReturn, selectedBooking]);

    useEffect(() => {
        if (!selectedBooking) return;
        try {
            const room = selectedBooking.room || {};
            const key = `${room.contract_source || 'b2b'}:${room.book_hash || ''}`;
            sessionStorage.setItem('remal_guest_draft', JSON.stringify({ key, hash: room.book_hash, guest }));
        } catch { /* Draft persistence is best effort. */ }
    }, [guest, selectedBooking]);

    useEffect(() => {
        if (!paymentReturn || !paymentReference) return undefined;
        let active = true;
        let timer;
        const read = async () => {
            let credentials;
            try { credentials = JSON.parse(sessionStorage.getItem('remal_payment_attempt') || 'null'); } catch { credentials = null; }
            try {
                if (credentials?.reference !== paymentReference || !credentials?.accessToken) {
                    const key = await pendingPayment();
                    const recovered = key && sessionToken && await BookingAPI.recoverZiinaIntent(key);
                    if (!active) return;
                    if (!recovered?.found || recovered.reference !== paymentReference) throw new Error('checkout_reference_unavailable');
                    credentials = rememberPayment(recovered, key);
                }
                const current = await BookingAPI.getCheckoutStatus(credentials.reference, credentials.accessToken);
                if (!active) return;
                setCheckoutStatus(current);
                setStatusConnection('connected');
                setStatusUpdatedAt(Date.now());
                if (credentials.key && paymentSettled(current.status)) {
                    await settlePayment(credentials.key);
                }
                if (current.status === 'payment_failed' && !paymentFailureTracked.current) {
                    paymentFailureTracked.current = true;
                    trackBookingEvent('payment_failed');
                }
                if (pendingStatuses.has(current.status)
                    || current.status === 'booking_confirmed' && current.voucher_delivery === 'pending') timer = window.setTimeout(read, 7000);
            } catch {
                if (!active) return;
                setCheckoutStatus(current => current?.status && current.status !== 'unavailable' ? current : { status: 'unavailable' });
                setStatusConnection('reconnecting');
                timer = window.setTimeout(read, 15000);
            }
        };
        void read();
        return () => { active = false; window.clearTimeout(timer); };
    }, [paymentReturn, paymentReference, sessionToken]);

    useEffect(() => {
        if (affiliateReturn !== 'pending' || !paymentReference) return undefined;
        let active = true;
        let timer;
        const read = async () => {
            let attempt;
            try { attempt = JSON.parse(sessionStorage.getItem('remal_affiliate_attempt') || 'null'); } catch { attempt = null; }
            if (attempt?.processId !== paymentReference || !attempt?.accessToken) {
                if (active) setAffiliateStatus({ status: 'unavailable' });
                return;
            }
            try {
                const current = await BookingAPI.getAffiliateBookingStatus(attempt.processId, attempt.accessToken);
                if (!active) return;
                setAffiliateStatus(current);
                if (['confirmed', 'failed', 'expired', 'price_changed', 'cancelled'].includes(current.status)) {
                    sessionStorage.removeItem('remal_affiliate_booking_idempotency_key');
                    // Keep the capability so the same return URL can still be refreshed.
                    sessionStorage.setItem('remal_affiliate_attempt', JSON.stringify({ ...attempt, settled: true }));
                }
                if (['creating', 'finishing', 'processing'].includes(current.status)) timer = window.setTimeout(read, 6000);
            } catch {
                if (!active) return;
                setAffiliateStatus({ status: 'unavailable' });
                timer = window.setTimeout(read, 15000);
            }
        };
        void read();
        return () => { active = false; window.clearTimeout(timer); };
    }, [affiliateReturn, paymentReference]);

    if (paymentReturn || affiliateReturn === 'pending') {
        const isAffiliateReturn = affiliateReturn === 'pending';
        const returnStatus = isAffiliateReturn ? affiliateStatus : checkoutStatus;
        const state = returnStatus?.status;
        const confirmed = ['booking_confirmed', 'confirmed'].includes(state);
        const preflightFailed = !isAffiliateReturn && state === 'preflight_failed';
        const statusUnavailable = !isAffiliateReturn && (!paymentReference || state === 'unavailable');
        const verificationPending = !isAffiliateReturn && !statusUnavailable
            && (!state || ['preparing', 'intent_creating', 'awaiting_payment', 'payment_verified', 'booking_pending'].includes(state));
        if (!isAffiliateReturn && (verificationPending || confirmed)) {
            return <LiveBookingStatus status={returnStatus} reference={paymentReference}
                connection={statusConnection} updatedAt={statusUpdatedAt} />;
        }
        const affiliateFailed = isAffiliateReturn && ['failed', 'expired', 'price_changed'].includes(state);
        const title = statusUnavailable ? t('checkout.statusUnavailable') : verificationPending ? t('checkout.verifying') : preflightFailed ? t('checkout.offerUnavailable') : confirmed ? t('checkout.confirmed', 'تم تأكيد الحجز لدى المورد')
            : state === 'action_required' ? t('checkout.affiliateActionRequired', 'يتطلب الحجز متابعة من فريقنا')
                : state === 'payment_failed' ? t('checkout.paymentFailed', 'لم يكتمل الدفع')
                    : affiliateFailed ? t('checkout.affiliateFailed', 'تعذر تأكيد الحجز')
                        : state === 'refund_completed' ? t('checkout.refundCompleted', 'تم تأكيد الاسترداد')
                            : ['refund_review', 'manual_review', 'intent_unknown'].includes(state) ? t('checkout.review', 'تحتاج العملية إلى مراجعة')
                                : t('checkout.pending', 'بانتظار التحقق من الدفع والحجز...');
        const details = statusUnavailable ? t('checkout.statusUnavailableBody') : verificationPending ? t('checkout.verifyingBody') : preflightFailed ? t('checkout.offerUnavailableBody') : confirmed
            ? t('checkout.supplierReference', `مرجع المورد: ${returnStatus.supplier_reference}`, { reference: returnStatus.supplier_reference })
            : state === 'action_required' ? t('checkout.affiliateActionBody', 'لم نعرض هذه العملية كحجز مؤكد. يرجى التواصل مع الدعم لمراجعة حالة المورد.')
                : affiliateFailed ? t('checkout.affiliateFailedBody', 'لم يؤكد المورد الحجز. يرجى مراجعة الدعم قبل إعادة الطلب.')
                    : state === 'refund_completed' ? t('checkout.refundMessage', 'أكدت بوابة الدفع اكتمال الاسترداد.')
                        : isAffiliateReturn ? t('checkout.affiliatePendingBody', 'يجري التحقق من حالة حجز الدفع في الفندق. لا ترسل طلب حجز آخر قبل ظهور النتيجة.')
                            : t('checkout.returnDisclaimer', 'العودة من بوابة الدفع ليست تأكيداً نهائياً للدفع أو الحجز. يرجى الانتظار ولا تعاود الدفع قبل التحقق من حالة العملية مع فريقنا.');
        const iconColor = state === 'booking_confirmed' || state === 'confirmed' ? 'text-emerald-500 bg-emerald-50'
            : state === 'payment_failed' ? 'text-red-500 bg-red-50'
                : 'text-amber-500 bg-amber-50';

        if (statusUnavailable) {
            return (
                <main dir={direction} className="flex min-h-screen items-center justify-center bg-[#F8FAFC] px-4 py-16 sm:px-6">
                    <section aria-labelledby="payment-status-title" className="w-full max-w-lg overflow-hidden rounded-3xl border border-slate-100 bg-white shadow-sm">
                        <div className="h-1.5 bg-[var(--remal-blue)]" />
                        <div className="px-6 py-9 text-center sm:px-10 sm:py-10">
                            <p className="mb-7 text-sm font-bold tracking-wide text-[var(--remal-blue)]">Pillow Stays · مخدة</p>
                            <div className="mx-auto mb-5 grid h-16 w-16 place-items-center rounded-2xl bg-cyan-50 text-[var(--remal-blue)]"><Info size={30} aria-hidden="true" /></div>
                            <h1 id="payment-status-title" className="text-2xl font-extrabold leading-normal text-slate-900 sm:text-3xl">{title}</h1>
                            <p className="mx-auto mt-4 max-w-sm text-sm leading-7 text-slate-600">{details}</p>
                            {statusUnavailable && <p className="mt-6 rounded-xl bg-slate-50 px-4 py-3 text-xs leading-6 text-slate-600">{t('checkout.paymentCheckNote')}</p>}
                            {paymentReference && <div className="mt-7 rounded-xl bg-slate-50 px-4 py-3"><p className="text-xs font-medium text-slate-500">{t('checkout.requestReference')}</p><p dir="ltr" className="mt-2 select-all break-all font-mono text-xs leading-5 text-slate-700">{paymentReference}</p></div>}
                            <div className="mt-7 flex flex-wrap items-center justify-center gap-x-6 gap-y-3 border-t border-slate-100 pt-6 text-sm">
                                <SupportContactLink reference={paymentReference} className="font-semibold text-[var(--remal-blue)] underline-offset-4 hover:underline" />
                                <a href="/" className="text-slate-500 underline-offset-4 hover:underline">{t('checkout.home', 'العودة للرئيسية')}</a>
                            </div>
                        </div>
                    </section>
                </main>
            );
        }

        return (
            <main dir={direction} className="mx-auto flex min-h-screen max-w-2xl items-center justify-center bg-[#F8FAFC] px-5 py-24">
                <div className="w-full rounded-3xl border border-slate-100 bg-white p-8 text-center shadow-xl sm:p-10">
                    <div className={`mx-auto mb-6 grid h-20 w-20 place-items-center rounded-full ${iconColor}`}><Info size={40} /></div>
                    <h1 className="text-3xl font-black text-slate-900">{title}</h1>
                    <p className="mx-auto mt-4 max-w-md text-sm font-medium leading-7 text-slate-600">{details}</p>
                    {paymentReference && <div className="mt-8 rounded-2xl border border-slate-100 bg-slate-50 p-4"><p className="text-xs font-bold text-slate-400">{t('checkout.followupReference', 'مرجع المتابعة')}</p><p className="mt-1 font-mono text-sm font-bold text-slate-700">{paymentReference}</p></div>}
                    <div className="mt-10 flex flex-col items-center justify-center gap-4 sm:flex-row">
                        <SupportContactLink reference={paymentReference} className="inline-flex min-h-12 w-full items-center justify-center rounded-xl bg-slate-900 px-6 py-3 text-sm font-bold text-white transition hover:bg-slate-800 sm:w-auto">{t('checkout.support', 'التواصل مع الدعم')}</SupportContactLink>
                        <a href="/" className="inline-flex min-h-12 w-full items-center justify-center rounded-xl border border-slate-200 bg-white px-6 py-3 text-sm font-bold text-slate-700 transition hover:bg-slate-50 hover:text-[var(--remal-blue)] sm:w-auto">{t('checkout.home', 'العودة للرئيسية')}</a>
                    </div>
                </div>
            </main>
        );
    }

    if (sessionToken && restoreState !== 'ready') {
        const checking = restoreState === 'checking';
        return <main dir={direction} className="mx-auto max-w-xl p-8">
            <h1 className="text-xl font-bold" role="status">{checking
                ? (language === 'ar' ? 'نتحقق من محاولة الدفع السابقة…' : 'Checking your previous payment…')
                : (language === 'ar' ? 'تعذّر التحقق من محاولة الدفع السابقة' : 'We couldn’t check your previous payment')}</h1>
            {!checking && <button className="mt-4 rounded-xl bg-[var(--remal-blue)] px-5 py-3 text-white" onClick={() => setRestoreVersion(value => value + 1)}>
                {language === 'ar' ? 'إعادة التحقق' : 'Check again'}</button>}
        </main>;
    }
    if (!selectedBooking) {
        return (
            <main dir={direction} className="flex min-h-screen items-center justify-center bg-[#F8FAFC] px-5 py-12 lg:px-10">
                <div className="w-full max-w-md rounded-3xl border border-slate-100 bg-white p-10 text-center shadow-sm">
                    <div className="mx-auto mb-6 grid h-16 w-16 place-items-center rounded-full bg-slate-50 text-slate-400"><Info size={32} /></div>
                    <p className="text-xl font-black text-slate-900">{t('checkout.noRoom', 'لم يتم اختيار غرفة بعد')}</p>
                    <p className="mt-2 text-sm font-medium text-slate-500">{t('checkout.noRoomBody', 'الرجاء العودة وتحديد عرض إقامة للمتابعة.')}</p>
                    <button type="button" onClick={onBack} className="mt-8 inline-flex min-h-12 w-full items-center justify-center gap-2 rounded-xl bg-[var(--remal-blue)] px-5 py-3.5 text-sm font-black text-white shadow-lg shadow-cyan-700/20 transition hover:bg-[var(--remal-navy)]"><ArrowRight size={18} />{t('checkout.backSearch', 'العودة للبحث')}</button>
                </div>
            </main>
        );
    }

    const room = selectedBooking.room || {};
    const total = Number(room.price);
    const currency = room.currency || '';
    const isAffiliate = room.contract_source === 'affiliate';
    const offerPayable = !isAffiliate && paymentAvailable && ['AED', 'USD', 'SAR', 'EUR'].includes(currency)
        && room.paymentType === 'deposit' && room.book_hash && Number.isFinite(total) && total > 0;
    const canPay = offerPayable && (!sessionToken || paymentQuote?.currency === paymentCurrency && paymentQuote.expires_at > Date.now());
    const chargeTotal = isAffiliate ? total : paymentQuote?.currency === paymentCurrency ? paymentQuote.amount : NaN;
    const chargeCurrency = isAffiliate ? currency : paymentCurrency;
    const canBookAffiliate = isAffiliate && affiliateAvailable && Boolean(room.affiliate_offer_token)
        && ['AED', 'USD', 'SAR', 'EUR'].includes(currency) && Number.isFinite(total) && total > 0;
    const isSubmitting = status === 'loading' || status === 'success';

    const requireSignIn = () => {
        clearUserSession();
        setRequiresLogin(true);
        setStatus('error');
        setError(t('checkout.signInRequired', 'سجّل الدخول أو أعد تسجيل الدخول للمتابعة إلى الدفع. احتفظنا ببيانات حجزك، ولم تُنشأ عملية دفع بهذا الطلب.'));
    };

    const submitPayment = async event => {
        event.preventDefault();
        if (isAffiliate) return;
        if (!canPay || isSubmitting || submitLock.current) return;
        if (!userAccessToken()) { requireSignIn(); return; }
        trackBookingEvent('payment_started');
        setStatus('loading');
        submitLock.current = true;
        setError('');
        try {
            const idempotencyKey = await pendingPayment(true);
            setKeyAllocated(true);
            const existing = await BookingAPI.recoverZiinaIntent(idempotencyKey);
            if (typeof existing?.found !== 'boolean') throw new Error('invalid_recovery');
            if (existing.found) {
                rememberPayment(existing, idempotencyKey);
                window.location.replace(statusLink(existing.reference));
                return;
            }
            const response = await BookingAPI.createZiinaIntent({
                total,
                currency,
                payment_quote: paymentQuote?.token,
                hid: selectedBooking.hid,
                book_hash: room.book_hash,
                prebook_context: room.prebook_context,
                offer_context: room.offer_context,
                hotelName: selectedBooking.hotelName,
                roomName: room.name,
                checkin: selectedBooking.checkin,
                checkout: selectedBooking.checkout,
                guests: selectedBooking.guests,
                guest,
                rooms: guest.rooms.map((roomGroup, index) => ({ guests: roomGroup.guests.map((traveler, position) => index === 0 && position === 0 ? { ...traveler, firstName: guest.firstName, lastName: guest.lastName } : traveler) }))
            }, idempotencyKey);
            if (!response.reference || !response.access_token) throw new Error('Missing checkout reference');
            rememberPayment(response, idempotencyKey);
            const redirect = paymentRedirect(response.payment_url);
            if (!redirect) {
                window.location.assign(statusLink(response.reference));
                return;
            }
            setStatus('success');
            window.location.assign(redirect);
        } catch (requestError) {
            trackBookingEvent('payment_failed');
            if (requestError.response?.status === 401) { requireSignIn(); return; }
            setStatus('error');
            if (['rate_changed', 'supplier_preflight_failed', 'offer_identity_mismatch', 'booking_form_expired', 'booking_form_unavailable', 'unsupported_supplier_payment'].includes(requestError.response?.data?.error)) {
                setError(t('checkout.offerUnavailableBody'));
                return;
            }
            setError(language === 'ar' ? 'تعذّر التحقق من الدفع. عند المتابعة سنراجع المحاولة نفسها.' : 'Payment could not be verified. Continuing will check the same attempt.');
        } finally { submitLock.current = false; }
    };

    const submitAffiliateBooking = async event => {
        event.preventDefault();
        if (!isAffiliate || !canBookAffiliate || isSubmitting) return;
        if (!userAccessToken()) { requireSignIn(); return; }
        setStatus('loading');
        setError('');
        try {
            let idempotencyKey = sessionStorage.getItem('remal_affiliate_booking_idempotency_key');
            if (!idempotencyKey) {
                idempotencyKey = window.crypto.randomUUID();
                sessionStorage.setItem('remal_affiliate_booking_idempotency_key', idempotencyKey);
            }
            const rooms = (guest.rooms || []).map((roomGroup, index) => ({ guests: roomGroup.guests.map((traveler, position) => (
                index === 0 && position === 0 ? { ...traveler, firstName: guest.firstName, lastName: guest.lastName } : traveler
            )) }));
            const process = await BookingAPI.createAffiliateBooking({
                contract_source: 'affiliate',
                affiliate_offer_token: room.affiliate_offer_token,
                hid: selectedBooking.hid,
                book_hash: room.book_hash,
                roomName: room.name,
                meal: room.meal || '',
                hotelName: selectedBooking.hotelName,
                checkin: selectedBooking.checkin,
                checkout: selectedBooking.checkout,
                guests: selectedBooking.guests,
                expected_price: String(room.price),
                expected_currency: currency,
                language: selectedBooking.language || 'en',
                user: { email: guest.email, phone: guest.phone, ...(guest.specialRequests ? { comment: guest.specialRequests } : {}) },
                rooms
            }, idempotencyKey);
            if (!process.process_id || !process.access_token) throw new Error('Missing affiliate booking reference');
            const attempt = { processId: process.process_id, accessToken: process.access_token };
            sessionStorage.setItem('remal_affiliate_attempt', JSON.stringify(attempt));
            // The API route owns the one-shot finish transition. If its response
            // was lost, this idempotent replay returns the saved process state.
            window.location.assign(`/checkout?affiliate=pending&ref=${encodeURIComponent(process.process_id)}`);
        } catch (requestError) {
            if (requestError.response?.status === 401) { requireSignIn(); return; }
            setStatus('error');
            setError(requestError.response?.data?.error || requestError.message || 'تعذر إنشاء الحجز، يرجى المحاولة مرة أخرى');
        }
    };

    return (
        <main dir={direction} className="min-h-screen bg-[#F8FAFC] px-5 py-8 pb-32 lg:px-10 lg:pb-16">
            <div className="mx-auto max-w-7xl">
                <button type="button" onClick={onBack} className="group mb-8 inline-flex min-h-12 items-center gap-2 text-sm font-bold text-slate-500 transition-colors hover:text-[var(--remal-blue)]"><ArrowRight size={18} className="transition-transform group-hover:-translate-x-1" />{t('checkout.backRoom', 'العودة لاختيار الغرفة')}</button>

                <header className="mb-10 max-w-3xl">
                    <div className="mb-3 flex items-center gap-2 text-[var(--remal-blue)]"><ShieldCheck size={20} /><span className="eyebrow">{t('checkout.secure', 'إتمام الحجز بأمان')}</span></div>
                    <h1 className="text-3xl font-black tracking-tight text-slate-900 sm:text-4xl lg:text-5xl">{t('checkout.title', 'بيانات الضيف والدفع')}</h1>
                    <p className="mt-3 text-base font-medium leading-7 text-slate-500">{isAffiliate
                        ? t('checkout.affiliateSubtitle', 'أدخل بيانات الضيوف لإرسال طلب الحجز بخيار الدفع في الفندق. لا يتم إنشاء دفعة عبر Ziina لهذا العرض.')
                        : t('checkout.subtitle', 'خطوتان واضحتان لتأكيد إقامتك: أدخل بيانات الضيوف، ثم راجع السعر وانتقل إلى بوابة الدفع الآمنة.')}</p>
                </header>

                {isAffiliate && !canBookAffiliate && <div role="status" className="mb-8 flex items-start gap-3 rounded-2xl border border-amber-200 bg-amber-50 p-5 text-amber-800 shadow-sm"><Info size={24} className="mt-0.5 shrink-0 text-amber-500" /><div><p className="font-bold text-amber-900">{t('checkout.affiliateUnavailable', 'الحجز بالدفع في الفندق غير متاح لهذا العرض حالياً.')}</p><p className="mt-1 text-sm font-medium leading-6">{t('checkout.noPaymentBody', 'لم يتم إنشاء عملية دفع. يرجى اختيار عرض آخر أو التواصل مع فريق الحجوزات.')}</p></div></div>}
                {!isAffiliate && !offerPayable && <div role="status" className="mb-8 flex items-start gap-3 rounded-2xl border border-amber-200 bg-amber-50 p-5 text-amber-800 shadow-sm"><Info size={24} className="mt-0.5 shrink-0 text-amber-500" /><div><p className="font-bold text-amber-900">{t('checkout.noPaymentTitle', 'الدفع الإلكتروني غير متاح لهذا العرض حالياً.')}</p><p className="mt-1 text-sm font-medium leading-6">{t('checkout.noPaymentBody', 'لم يتم إنشاء عملية دفع. يرجى اختيار عرض آخر أو التواصل مع فريق الحجوزات.')}</p></div></div>}

                <div className="grid min-w-0 gap-8 lg:grid-cols-[minmax(0,1fr)_minmax(16rem,24rem)]">
                    <div className="order-2 min-w-0 lg:order-1">
                        {!isAffiliate && <section className="mb-6 rounded-2xl border border-slate-200 bg-white p-5">
                            <label htmlFor="payment-currency" className="block text-sm font-bold">{t('checkout.paymentCurrency')}</label>
                            <select id="payment-currency" data-payment-currency value={paymentCurrency} disabled={isSubmitting || keyAllocated}
                                onChange={event => { setPaymentQuote(null); setPaymentCurrency(event.target.value); }} className="mt-3 min-h-12 w-full rounded-xl border border-slate-300 bg-white px-3">
                                {PAYMENT_CURRENCIES.map(code => <option key={code} value={code}>{code} — {new Intl.DisplayNames([language], { type: 'currency' }).of(code)}</option>)}
                            </select>
                            <p className="mt-3 text-sm leading-7 text-slate-600">{t('checkout.paymentCurrencyNotice')}</p>
                            {!sessionToken && <a href="/account?returnTo=%2Fcheckout" className="mt-2 inline-block text-sm font-bold underline">{t('checkout.signInToQuote')}</a>}
                            {sessionToken && !paymentQuote && !quoteError && <p role="status" className="mt-2 text-sm">{t('checkout.quoteLoading')}</p>}
                            {quoteError && <p role="alert" className="mt-2 text-sm text-red-700">{quoteError} <button type="button" disabled={isSubmitting} onClick={() => { sessionStorage.removeItem('remal_checkout_payment_quote'); setQuoteRefresh(value => value + 1); }} className="underline">{t('checkout.refreshQuote')}</button></p>}
                        </section>}
                        {error && <div role="alert" aria-live="assertive" className="mb-6 flex items-start gap-3 rounded-2xl border border-red-200 bg-red-50 p-5 text-red-800"><Info size={20} className="mt-0.5 shrink-0" /><div><p className="text-sm font-bold leading-6">{error}</p>{requiresLogin && <a data-checkout-sign-in href="/account?returnTo=%2Fcheckout" className="mt-3 inline-flex min-h-11 items-center rounded-xl bg-white px-4 py-2 text-sm font-bold underline">{t('checkout.signInReturn', 'تسجيل الدخول والعودة للحجز')}</a>}</div></div>}
                        <GuestForm
                            guestDetails={guest}
                            onGuestDetailsChange={setGuest}
                            onSubmit={isAffiliate ? submitAffiliateBooking : submitPayment}
                            isSubmitting={isSubmitting}
                            paymentAvailable={isAffiliate ? canBookAffiliate : canPay}
                            paymentMode={isAffiliate ? 'affiliate' : 'ziina'}
                            total={chargeTotal}
                            currency={chargeCurrency}
                            displayCurrency={isAffiliate ? displayCurrency : chargeCurrency}
                            displayRates={displayRates}
                            onValidationError={setError}
                        />
                    </div>
                    <BookingSummary booking={selectedBooking} room={room} total={chargeTotal} currency={chargeCurrency} displayCurrency={isAffiliate ? displayCurrency : chargeCurrency} displayRates={displayRates} canPay={isAffiliate ? canBookAffiliate : canPay} isAffiliate={isAffiliate} />
                </div>
            </div>
        </main>
    );
}
