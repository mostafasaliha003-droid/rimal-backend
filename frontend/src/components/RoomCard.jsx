import { useEffect, useId, useRef, useState } from 'react';
import { ArrowLeft, Check, Wifi, Info, Coffee, Ban, AlertCircle, ChevronLeft, ChevronRight, ImageOff } from 'lucide-react';
import { BedIcon, UsersIcon } from './Icons';
import PriceDisplay from './PriceDisplay';
import BookingAPI from '../services/bookingApi'; // تأكد من مسار API الخاص بك
import { responsiveImageSources, roomCardImages } from '../services/hotelImages.js';
import { paymentFor, rateAmount, rateCurrency } from '../services/offers';
import { taxInclusion } from '../services/stayCharges';
import { useLanguage } from '../i18n';
import { formatRatehawkDateTime } from '../services/ratehawkDateTime.js';

export function CancellationPolicy({ cancellation, currency }) {
    const { t, language } = useLanguage();
    const deadline = formatRatehawkDateTime(cancellation?.free_cancellation_before, language);
    return (
        <div className="text-sm">
            {deadline ? (
                <div className="inline-flex max-w-full items-center gap-2 rounded-xl bg-emerald-50 border border-emerald-100 px-3 py-2 text-xs font-bold text-emerald-800">
                    <Check size={16} className="text-emerald-500 shrink-0" aria-hidden="true" />
                    <span className="min-w-0 break-words leading-tight">
                        {t('room.freeCancellationUntil', 'إلغاء مجاني حتى')} <span className="font-black text-emerald-900">{deadline}</span>
                    </span>
                </div>
            ) : (
                <div className="inline-flex max-w-full items-center gap-2 rounded-xl bg-slate-50 border border-slate-200 px-3 py-2 text-xs font-bold text-slate-600">
                    <AlertCircle size={16} className="text-slate-400 shrink-0" aria-hidden="true" />
                        <span className="min-w-0 break-words leading-tight">{t('room.noFreeCancellation', 'لا يوجد إلغاء مجاني مؤكد لهذا العرض')}</span>
                </div>
            )}
            
            {cancellation?.policies?.length > 0 && (
                <details className="mt-3 group">
                    <summary className="cursor-pointer text-xs font-bold text-blue-600 hover:text-blue-700 transition-colors outline-none flex items-center gap-1">
                        {t('room.cancellationFees', 'رسوم الإلغاء')}
                    </summary>
                    <ul className="mt-2 space-y-1.5 rounded-xl bg-slate-50 p-3 text-xs font-medium text-slate-600 border border-slate-100 shadow-sm">
                        {cancellation.policies.map((policy, index) => (
                            <li key={index} className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 border-b border-slate-200/50 pb-1.5 last:border-0 last:pb-0">
                                <span className="min-w-0 break-words">
                                    {policy.start_at ? `${t('room.from', 'من')} ${formatRatehawkDateTime(policy.start_at, language) || t('nextgen.timeUnknown', 'Time unavailable')}` : t('room.beforeNextDeadline', 'قبل الموعد التالي')}
                                    {policy.end_at ? ` ${t('room.until', 'حتى')} ${formatRatehawkDateTime(policy.end_at, language) || t('nextgen.timeUnknown', 'Time unavailable')}` : ''}
                                </span>
                                <span className="shrink-0 break-words font-bold text-left text-slate-800" dir="ltr">
                                    {policy.amount ?? policy.amount_show ?? policy.amount_charge} {policy.currency_code || currency}
                                </span>
                            </li>
                        ))}
                    </ul>
                </details>
            )}
        </div>
    );
}

// The hotel's own remarks (HyperGuest rates). HyperGuest asks that they are shown
// before and after booking: here and at checkout, then in the confirmation.
export function SupplierRemarks({ remarks }) {
    const { t } = useLanguage();
    const items = (Array.isArray(remarks) ? remarks : []).map(text => String(text || '').trim()).filter(Boolean);
    if (!items.length) return null;
    return (
        <div data-supplier-remarks className="mt-3 rounded-xl border border-slate-200 bg-white p-3 text-xs text-slate-700">
            <p className="mb-1.5 flex items-center gap-1.5 font-black text-slate-800"><Info size={14} aria-hidden="true" /> {t('room.hotelRemarks', 'ملاحظات الفندق')}</p>
            <ul className="list-disc space-y-1 ps-4 leading-5">
                {items.map((text, index) => <li key={index} dir="auto" className="whitespace-pre-line break-words">{text}</li>)}
            </ul>
        </div>
    );
}

export default function RoomCard({ room = {}, onBook, displayCurrency = 'USD', displayRates = null, headingLevel = 'h3' }) {
    const { t, language } = useLanguage();
    const [status, setStatus] = useState('idle');
    const [errorMsg, setErrorMsg] = useState('');
    const [prebookResult, setPrebookResult] = useState(null);
    const [selectedImageIndex, setActiveImageIndex] = useState(0);
    const [failedPhotos, setFailedPhotos] = useState({ key: '', urls: [] });
    const headingId = `room-${useId()}`;
    const Heading = headingLevel;
    const touchStartX = useRef(null);

    const name = room.name || t('room.defaultName', 'غرفة فندقية');
    const roomImages = Array.isArray(room.images) ? room.images : [];
    const photoKey = JSON.stringify([room.contract_source, room.book_hash, roomImages]);
    const allImages = roomCardImages(roomImages).filter(item => failedPhotos.key !== photoKey || !failedPhotos.urls.includes(item.url));
    const activeImageIndex = Math.min(selectedImageIndex, Math.max(0, allImages.length - 1));
    useEffect(() => { setActiveImageIndex(0); }, [photoKey]);
    const activeImage = allImages[activeImageIndex];
    const image = activeImage?.url;
    const imageSource = responsiveImageSources(image, 'room');
    const currentRoom = status === 'success' && prebookResult ? prebookResult : room;
    const price = currentRoom.price ?? '-';
    const priceChanged = status === 'success' && (currentRoom.currency !== room.currency || Number(currentRoom.price) !== Number(room.price));
    const amenities = room.amenities || [];

    const affiliateOffer = room.contract_source === 'affiliate';
    const payable = affiliateOffer
        ? room.affiliateBookingAvailable === true && Boolean(room.affiliate_offer_token)
            && ['AED', 'USD', 'SAR', 'EUR'].includes(room.currency) && Number.isFinite(room.price) && room.price > 0
            && room.paymentType === 'hotel'
        : ['AED', 'USD', 'SAR', 'EUR'].includes(room.currency) && room.paymentType === 'deposit'
        && Number.isFinite(room.price) && room.price > 0 && room.book_hash;
    const additionalTaxes = (currentRoom.taxes || []).filter(tax => tax && taxInclusion(tax.included_by_supplier) === 'excluded');
    const termsChanged = status === 'success' && (JSON.stringify(currentRoom.cancellation) !== JSON.stringify(room.cancellation)
        || JSON.stringify(currentRoom.taxes) !== JSON.stringify(room.taxes) || currentRoom.taxesDisclosed !== room.taxesDisclosed || currentRoom.paymentType !== room.paymentType);

    const handleBook = async () => {
        if (affiliateOffer) {
            if (payable) onBook?.(room);
            return;
        }
        if (status === 'success') {
            onBook?.(prebookResult);
            return;
        }
        setStatus('loading');
        setErrorMsg('');
        try {
            const result = await BookingAPI.prebook(room.book_hash || room.roomId, undefined, room.offer_context);
            const validatedRate = result?.rate || result?.hotels?.[0]?.rates?.[0];
            const validatedHash = result?.bookHash || validatedRate?.book_hash;
            const payment = paymentFor(validatedRate);
            if (!validatedRate || !validatedHash || !result.prebook_context || payment?.type !== 'deposit' ||
                !Number.isFinite(rateAmount(validatedRate)) || !['AED','USD','SAR','EUR'].includes(rateCurrency(validatedRate))) {
                setStatus('error');
                setErrorMsg(t('room.rateChanged', 'تغيّر السعر أو التوفر. ارجع إلى الغرف لاختيار عرض متاح.'));
                return;
            }
            const validatedRoom = {
                ...room,
                ...result,
                book_hash: validatedHash,
                prebook_context: result?.prebook_context,
                price: rateAmount(validatedRate),
                currency: rateCurrency(validatedRate),
                paymentType: payment.type,
                cancellation: payment.cancellation_penalties,
                taxes: payment.tax_data?.taxes || [],
                taxesDisclosed: Array.isArray(payment.tax_data?.taxes),
                originalRate: validatedRate,
                prebookResult: result
            };
            setPrebookResult(validatedRoom);
            setStatus('success');
        } catch (requestError) {
            setStatus('error');
            const errorCode = requestError.response?.data?.error;
            setErrorMsg(requestError.response?.status === 409 || errorCode === 'RATE_NOT_FOUND' || errorCode === 'rate_not_found'
                ? t('room.rateChanged', 'عذراً، لقد تغير السعر أو التوفر، يرجى تحديث الصفحة')
                : errorCode === 'PREBOOK_TIMEOUT'
                    ? t('room.timeout', 'استغرق التحقق من السعر وقتاً أطول من المتوقع. يرجى المحاولة مرة أخرى.')
                    : t('room.prebookFailed', 'تعذر تثبيت السعر، يرجى المحاولة مرة أخرى'));
        }
    };

    const handleImageTouchStart = (event) => {
        touchStartX.current = event.touches[0]?.clientX ?? null;
    };

    const handleImageTouchEnd = (event) => {
        if (touchStartX.current === null || allImages.length < 2) return;
        const delta = event.changedTouches[0]?.clientX - touchStartX.current;
        touchStartX.current = null;
        if (Math.abs(delta) < 36) return;
        setActiveImageIndex(delta < 0
            ? (activeImageIndex === allImages.length - 1 ? 0 : activeImageIndex + 1)
            : (activeImageIndex === 0 ? allImages.length - 1 : activeImageIndex - 1));
    };

    return (
        <article
            aria-labelledby={headingId}
            data-contract-source={room.contract_source || 'b2b'}
            className="room-card surface-card group relative mb-6 overflow-hidden rounded-3xl transition-[transform,box-shadow,border-color] duration-[350ms] ease-out motion-reduce:transition-none motion-safe:[@media(hover:hover)_and_(pointer:fine)]:hover:-translate-y-0.5 motion-safe:[@media(hover:hover)_and_(pointer:fine)]:hover:border-remal-blue/30 motion-safe:[@media(hover:hover)_and_(pointer:fine)]:hover:shadow-[0_1rem_2.5rem_rgba(16,42,67,0.10)]"
        >
            <div className="flex flex-col lg:flex-row h-full">
                
                {/* Only photographs tied to this supplier room type belong here. */}
                <div onTouchStart={handleImageTouchStart} onTouchEnd={handleImageTouchEnd} className="relative w-full touch-pan-y lg:w-1/4 lg:min-w-0 shrink-0 overflow-hidden bg-slate-100 h-48 lg:h-auto">
                    {image ? (
                        <picture className="block h-full w-full">
                            {imageSource?.sources?.map(source => <source key={source.type} type={source.type} srcSet={source.srcSet} />)}
                            <img
                                key={image}
                                data-room-photo
                                src={imageSource?.src || image}
                                srcSet={imageSource?.srcSet}
                                sizes={imageSource?.sizes}
                                width={imageSource?.width}
                                height={imageSource?.height}
                                alt={name}
                                loading="lazy"
                                decoding="async"
                                className="h-full w-full object-cover transition-transform duration-500 ease-out motion-reduce:transition-none motion-safe:[@media(hover:hover)_and_(pointer:fine)]:group-hover:scale-[1.03]"
                                onError={() => setFailedPhotos(previous => ({ key: photoKey, urls: [...new Set([
                                    ...(previous.key === photoKey ? previous.urls : []), image
                                ])] }))}
                            />
                        </picture>
                    ) : (
                        <div className="flex h-full flex-col items-center justify-center gap-2 text-slate-400">
                            <ImageOff size={30} />
                            <span className="px-4 text-center text-xs font-bold">{t('room.photoUnavailable', 'لا توجد صورة حقيقية متاحة لهذه الغرفة')}</span>
                        </div>
                    )}
                    {allImages.length > 1 && image && (
                        <>
                            <button type="button" onClick={() => setActiveImageIndex(activeImageIndex === 0 ? allImages.length - 1 : activeImageIndex - 1)} className="flex min-h-10 min-w-10 items-center justify-center absolute left-2 top-1/2 rounded-full bg-black/45 text-white" aria-label={t('room.previousPhoto', 'الصورة السابقة')}><ChevronLeft size={16} /></button>
                            <button type="button" onClick={() => setActiveImageIndex(activeImageIndex === allImages.length - 1 ? 0 : activeImageIndex + 1)} className="flex min-h-10 min-w-10 items-center justify-center absolute right-2 top-1/2 rounded-full bg-black/45 text-white" aria-label={t('room.nextPhoto', 'الصورة التالية')}><ChevronRight size={16} /></button>
                            <div className="absolute bottom-3 left-0 right-0 flex justify-center gap-1">
                                {allImages.slice(0, 5).map((roomImage, index) => <span key={roomImage.url} className={`h-1.5 rounded-full ${index === activeImageIndex ? 'w-4 bg-white' : 'w-1.5 bg-white/60'}`} />)}
                            </div>
                        </>
                    )}
                </div>

                {/* Right Side: Room Details */}
                <div className="flex-1 p-5 sm:p-6 lg:p-7 min-w-0 flex flex-col justify-between">
                    <div>
                        
                        <Heading id={headingId} className="mb-4 text-2xl font-black leading-snug text-slate-900 transition-colors motion-safe:[@media(hover:hover)_and_(pointer:fine)]:group-hover:text-blue-700">
                            {name}
                        </Heading>
                        
                        {/* Masterstroke Badges for Amenities */}
                        <div className="flex flex-wrap gap-2 text-xs font-bold text-slate-700">
                            {room.bed && (
                                <span className="inline-flex items-center gap-1.5 rounded-lg bg-slate-50 border border-slate-100 px-3 py-2">
                                    <BedIcon size={16} className="text-slate-400" />
                                    {room.bed}
                                </span>
                            )}
                            
                            {room.guests && (
                                <span className="inline-flex items-center gap-1.5 rounded-lg bg-slate-50 border border-slate-100 px-3 py-2">
                                    <UsersIcon size={16} className="text-slate-400" />
                                    {language === 'ar' ? 'ضيوف البحث' : language === 'es' ? 'Huéspedes en tu búsqueda' : 'Guests in your search'} · {room.guests.reduce((total, group) => total + group.adults + group.children.length, 0)}
                                </span>
                            )}
                            
                            {room.meal && (
                                <span className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-2 border ${room.meal === 'nomeal' ? 'bg-slate-50 border-slate-100 text-slate-600' : 'bg-orange-50 border-orange-100 text-orange-800'}`}>
                                    {room.meal === 'nomeal' ? <Ban size={15} className="text-slate-400" /> : <Coffee size={15} className="text-orange-500" />}
                                    {room.meal === 'nomeal' ? t('results.noMeal', 'بدون وجبات') : room.meal === 'breakfast' ? t('results.breakfast', 'الإفطار مشمول') : room.meal}
                                </span>
                            )}

                            {amenities.slice(0, 2).map((amenity) => (
                                <span key={String(amenity)} className="inline-flex items-center gap-1.5 rounded-lg bg-blue-50/50 border border-blue-100 px-3 py-2 text-blue-800">
                                    <Wifi size={15} className="text-blue-600" />
                                    <span className="max-w-full break-words">{amenity}</span>
                                </span>
                            ))}
                        </div>
                        
                        <div className="mt-5">
                            <CancellationPolicy cancellation={currentRoom.cancellation} currency={currentRoom.currency} />
                            <SupplierRemarks remarks={currentRoom.originalRate?.remarks} />
                        </div>
                    </div>
                </div>

                {/* Left Side: Pricing & CTA (Glassmorphism highlight box) */}
                <div className="min-w-0 bg-slate-50 border-t lg:w-1/4 lg:border-t-0 lg:border-r border-slate-100 p-5 sm:p-7 flex flex-col justify-center relative overflow-hidden">
                    {/* Decorative background element */}
                    <div className="absolute top-0 left-0 w-32 h-32 bg-blue-600/5 rounded-full blur-3xl -translate-x-10 -translate-y-10" />
                    
                    <div aria-live="polite" aria-atomic="true" className="relative z-10 text-right mb-5 lg:mb-6">
                        <div className="mb-3 inline-flex rounded-full bg-cyan-50 border border-cyan-100 px-3 py-1 text-[10px] font-black text-[var(--remal-blue)] w-fit">
                            {language === 'ar' ? 'تحقق من السعر والتوفر قبل الدفع' : 'Check price and availability before paying'}
                        </div>
                            <span className="text-[11px] font-bold uppercase tracking-wider text-slate-500 mb-1">{affiliateOffer ? t('room.payAtHotel', 'الدفع في الفندق') : t('room.payNow', 'ادفع الآن بأمان عبر Ziina')}</span>
                        
                        <div className="flex items-baseline justify-end gap-1.5">
                            {price !== '-' ? (
                                <PriceDisplay amount={price} currency={currentRoom.currency || 'AED'} displayCurrency={displayCurrency} displayRates={displayRates} className="text-3xl font-black tracking-tight text-slate-900 sm:text-4xl" />
                            ) : (
                                <span className="text-3xl font-black tracking-tight text-slate-900">-</span>
                            )}
                        </div>
                        {priceChanged && <p data-updated-room-price role="status" className="mt-2 text-xs font-bold leading-6 text-amber-800">{t('room.priceUpdated', 'تم تحديث السعر. راجع السعر الجديد قبل المتابعة.')}</p>}
                        <p className="mt-1 text-xs font-semibold text-slate-500 flex items-center justify-end gap-1">
                            <Info size={12} /> {termsChanged ? (language === 'ar' ? 'تغيّرت شروط العرض. راجع الرسوم والإلغاء قبل المتابعة.' : 'Offer terms changed. Review fees and cancellation before continuing.') :
                                (language === 'ar' ? 'سعر الإقامة وفق شروط العرض' : 'Stay price under this rate’s terms')}
                        </p>

                        {additionalTaxes.length > 0 && (
                            <div className="mt-3 space-y-1 rounded-lg bg-orange-50/50 p-2.5 border border-orange-100/50 text-right">
                                {additionalTaxes.map((tax, index) => (
                                    <p key={index} className="flex flex-wrap items-center justify-between gap-2 text-[11px] font-bold text-orange-800">
                                        <span className="min-w-0 break-words">{tax.name || t('room.localFees', 'رسوم غير مشمولة')}{' '}</span>
                                        <span dir="ltr" className="shrink-0 break-words rounded bg-white px-1.5 py-0.5 shadow-sm">{tax.amount} {tax.currency_code}</span>
                                    </p>
                                ))}
                            </div>
                        )}
                    </div>

                    <div className="relative z-10 flex flex-col gap-2">
                        {errorMsg && <p role="alert" className="text-xs font-bold text-red-600 bg-red-50 p-2 rounded-lg text-center border border-red-100 mb-2">{errorMsg}</p>}
                        
                        <button
                            data-select-room
                            type="button"
                            onClick={handleBook} 
                            disabled={status === 'loading' || (!payable && status !== 'success')} 
                            className={`group/btn relative inline-flex min-h-[56px] w-full items-center justify-center gap-2 overflow-hidden rounded-xl px-6 py-3.5 text-sm font-black text-white disabled:cursor-not-allowed disabled:shadow-none disabled:hover:translate-y-0 ${status === 'success' ? 'bg-emerald-600 shadow-[0_8px_18px_rgba(16,185,129,0.2)] transition-colors hover:bg-emerald-700' : payable ? 'cta-red' : 'bg-slate-300 text-slate-600'}`}
                        >
                            <span className="relative z-10 flex flex-wrap items-center justify-center gap-2 text-center">
                                {affiliateOffer ? t('room.payAtHotelAction', 'اختر الدفع في الفندق') : status === 'loading' ? t('room.verifying', 'جارٍ التحقق...') : status === 'success' ? priceChanged ? t('room.continueAtUpdatedPrice', 'المتابعة بالسعر المحدّث') : t('room.fixed', 'تم تثبيت السعر') : t('room.payNowAction', 'تحقق وانتقل إلى الدفع')}
                                {status === 'success' ? <Check size={18} className="motion-safe:animate-[success-pop_300ms_ease-out] motion-reduce:animate-none" /> : status === 'loading' ? <span className="h-4 w-4 rounded-full border-2 border-white border-t-transparent motion-safe:animate-spin motion-reduce:animate-none"></span> : <ArrowLeft size={18} className="transition-transform duration-300 motion-safe:[@media(hover:hover)_and_(pointer:fine)]:group-hover/btn:-translate-x-1" />}
                            </span>
                        </button>

                        {!payable && status !== 'success' && (
                            <div className="mt-2 flex items-start gap-1.5 text-xs font-bold text-red-600 bg-red-50 p-2 rounded-lg">
                                <Info size={14} className="shrink-0 mt-0.5" />
                                <p>{affiliateOffer
                                    ? t('room.affiliateUnavailable', 'الحجز بالدفع في الفندق غير متاح مؤقتاً لهذا العرض.')
                                    : t('room.paymentUnavailable', 'عذراً، هذا العرض غير متاح للدفع الإلكتروني حالياً.')}</p>
                            </div>
                        )}
                    </div>
                </div>

            </div>
        </article>
    );
}
