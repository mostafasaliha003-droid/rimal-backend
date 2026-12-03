// services/notificationService.js

const puppeteer = require('puppeteer');
const fs = require('fs');
const path = require('path');
const nodemailer = require('nodemailer'); 
const logger = require('./loggerService'); 
const reservationConfirmation = require('./reservationConfirmationService');
const documentBrand = require('./documentBrand');

// 🌟 فلتر ذكي لتنظيف النصوص من الإيموجيز قبل حقنها في الـ PDF
const sanitizeText = (str) => {
    if (!str) return 'N/A';
    return str.replace(/[\u{1F300}-\u{1F6FF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}\u{1F900}-\u{1F9FF}]+/gu, '').trim();
};

// إعداد خادم الإيميل (يفضل إبقاء حساب Gmail الرسمي لضمان وصول الرسائل للـ Inbox)
const transporter = nodemailer.createTransport({
    service: 'gmail',
    auth: {
        user: process.env.SMTP_USER,
        pass: process.env.SMTP_PASSWORD
    }
});

function escapeHtml(value) {
    return String(value).replace(/[&<>"']/g, character => ({
        '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    })[character]);
}

async function sendVoucherConfirmation(input) {
    const { email, reference, pdfBuffer, ownerSubject, realm, supplierReference, sandbox } = input;
    // HyperGuest sends no supplier voucher; our confirmation PDF is the document.
    const provider = input.provider === 'hyperguest' ? 'hyperguest' : 'ratehawk';
    const supplierVoucherExpected = provider === 'ratehawk';
    if (!process.env.SMTP_USER || !process.env.SMTP_PASSWORD || (supplierVoucherExpected && (!Buffer.isBuffer(pdfBuffer)
        || pdfBuffer.subarray(0, 5).toString('ascii') !== '%PDF-'))) throw new Error('confirmation_email_unavailable');
    const Model = require('mongoose').models.Booking;
    if (!Model || !ownerSubject || !realm || !supplierReference || typeof sandbox !== 'boolean') {
        throw new Error('confirmed_reservation_details_unavailable');
    }
    let query = Model.findOne({ bookingReference: reference, ownerSubject, realm,
        supplierReference, provider, status: 'active', supplierStatus: 'CONFIRMED' });
    if (typeof query.select === 'function') query = query.select('+providerHotelCode');
    const booking = await query.lean();
    if (booking?.hotelName === 'Hotel' && /^\d+$/.test(booking.providerHotelCode || '')) {
        const cached = await require('../models/Hotel').findOne({ hid: booking.providerHotelCode }).lean();
        const hotel = cached && !cached.staticData?.deleted && !cached.staticData?.is_closed
            && { name: cached.name || cached.staticData?.name };
        if (!hotel) throw new Error('confirmed_reservation_hotel_unavailable');
        booking.hotelName = hotel.name;
    }
    const details = reservationConfirmation.confirmationDetails(booking, input);
    const supplierVoucherAttached = !supplierVoucherExpected || !reservationConfirmation.isKnownBlankSupplierVoucher(pdfBuffer);
    if (!sandbox && !supplierVoucherAttached) throw new Error('supplier_voucher_blank');
    const confirmationPdf = await reservationConfirmation.generateConfirmationPdf(details);
    const { subject, text, html } = reservationConfirmation.renderConfirmationEmail(details);
    const result = await transporter.sendMail({
        ...documentBrand.customerMailHeaders({ withAccountsCopy: true }), to: email, subject, text, html,
        attachments: [{ filename: documentBrand.documentFileName('Confirmation', reference),
            content: confirmationPdf, contentType: 'application/pdf' },
            documentBrand.emailSymbolAttachment()]
    });
    if (!result.messageId || !result.accepted?.includes(email)) throw new Error('confirmation_email_outcome_unknown');
    return { messageId: result.messageId };
}

async function sendRefundConfirmation({ email, guestName, reference, amountMinor, currency, sandbox = false }) {
    if (!process.env.SMTP_USER || !process.env.SMTP_PASSWORD || !Number.isSafeInteger(amountMinor)
        || amountMinor <= 0 || !/^[A-Z]{3}$/.test(currency)) throw new Error('refund_email_unavailable');
    const amount = require('./ziinaClient').formatAmountMinor(amountMinor, currency);
    const text = [
        ...(sandbox === true ? ['SANDBOX · مستند تجريبي · Test document', ''] : []),
        `تم تأكيد استرداد المبلغ لحجزك ${reference}. المبلغ المسترد: ${amount} ${currency}.`,
        'يُقدَّر ظهور المبلغ في بطاقتك خلال 5 إلى 14 يوم عمل بعد تأكيد بوابة الدفع معالجة الاسترداد، حسب البنك ودون احتساب عطلاته. إذا لم يظهر بعد هذه المدة، تواصل معنا بمرجع الطلب.',
        '',
        `Your refund has been confirmed for reservation ${reference}. Refunded amount: ${amount} ${currency}.`,
        'Estimated card-credit time: 5–14 business days after gateway confirmation, depending on your bank and excluding bank non-working days. Contact us with your reference if the credit has not appeared after this period.',
        '',
        documentBrand.BRAND.support,
        documentBrand.companyLegalLine(),
    ].join('\n');
    const html = `<p dir="rtl">تم تأكيد استرداد المبلغ لحجزك ${escapeHtml(reference)}. المبلغ المسترد: ${escapeHtml(amount)} ${escapeHtml(currency)}.</p>`
        + `<p>Dear ${escapeHtml(guestName)},</p><p>Your refund has been confirmed for reservation ${escapeHtml(reference)}.</p>`
        + `<p>Refunded amount: ${escapeHtml(amount)} ${escapeHtml(currency)}.</p>`
        + '<p dir="rtl">يُقدَّر ظهور المبلغ في بطاقتك خلال 5 إلى 14 يوم عمل بعد تأكيد بوابة الدفع معالجة الاسترداد، حسب البنك ودون احتساب عطلاته. إذا لم يظهر بعد هذه المدة، تواصل معنا بمرجع الطلب.</p>'
        + '<p>Estimated card-credit time: 5–14 business days after gateway confirmation, depending on your bank and excluding bank non-working days. Contact us with your reference if the credit has not appeared after this period.</p>'
        + documentBrand.footer({ legal: true });
    const result = await transporter.sendMail({
        ...documentBrand.customerMailHeaders({ withAccountsCopy: true }), to: email,
        subject: `${sandbox === true ? '[SANDBOX] ' : ''}${documentBrand.BRAND.sender} | تأكيد الاسترداد · Refund confirmed | ${reference}`, text, html
    });
    if (!result.messageId || !result.accepted?.includes(email)) throw new Error('refund_email_outcome_unknown');
    return { messageId: result.messageId };
}

// 1. توليد قسيمة الحجز الفاخرة باستخدام Puppeteer (في الذاكرة - Buffer)
async function generateVoucher(bookingDetails, hcn) {
    logger.info(`📄 Generating Luxury PDF Voucher via Puppeteer for HCN: ${hcn}...`);
    let browser;
    try {
        // استدعاء قالب الـ HTML الأساسي من المجلد الجذري
        const templatePath = path.join(__dirname, '../voucher-template.html');
        let voucherHtml = fs.readFileSync(templatePath, 'utf8');

        // تنظيف البيانات
        let cleanHotelName = sanitizeText(bookingDetails.hotelName);
        let cleanPolicyText = sanitizeText(bookingDetails.cancellationPolicy || bookingDetails.policyText);

        // حقن البيانات في القالب
        voucherHtml = voucherHtml
            .replace(/{{bookingReference}}/g, hcn)
            .replace(/{{hotelName}}/g, cleanHotelName)
            .replace(/{{encodedHotelName}}/g, encodeURIComponent(cleanHotelName)) 
            .replace('{{customerName}}', bookingDetails.guestName || bookingDetails.customerName || 'N/A')
            .replace('{{customerPhone}}', bookingDetails.phone || bookingDetails.holderPhone || 'N/A')
            .replace('{{customerEmail}}', bookingDetails.email || bookingDetails.holderEmail || 'N/A')
            .replace('{{roomBed}}', bookingDetails.roomName || 'سرير مزدوج / كينج')
            .replace('{{boardType}}', bookingDetails.board || 'شامل الوجبات')
            .replace('{{price}}', bookingDetails.price || 0)
            .replace('{{policyText}}', cleanPolicyText)
            .replace('/*{{brandFontFaces}}*/', documentBrand.pdfFontFaces());

        // تشغيل Puppeteer بإعدادات متوافقة مع Render
        browser = await puppeteer.launch({
            headless: true, 
            executablePath: process.env.PUPPETEER_EXECUTABLE_PATH || puppeteer.executablePath(),
            args: [
                '--no-sandbox',
                '--disable-setuid-sandbox',
                '--disable-dev-shm-usage',
                '--disable-gpu',
                '--no-first-run',
                '--no-zygote',
                '--single-process'
            ]
        });
        
        const page = await browser.newPage();
        await page.setContent(voucherHtml, { waitUntil: 'networkidle0' });

        // توليد الـ PDF في الذاكرة (Buffer) بدلاً من حفظه في القرص الصلب
        const pdfBuffer = await page.pdf({
            format: 'A4',
            printBackground: true,
            margin: { top: '0px', bottom: '0px', left: '0px', right: '0px' }
        });

        logger.info(`✅ PDF Buffer generated successfully for ${hcn}`);
        return pdfBuffer;

    } catch (error) {
        logger.error("❌ Error generating PDF with Puppeteer:", { error: error.message });
        throw error;
    } finally {
        if (browser) await browser.close();
    }
}

// 2. 🚀 إرسال الإيميل الرسمي مع المرفقات
async function sendEmailConfirmation(customerEmail, guestName, hcn, pdfBuffer) {
    logger.info(`📧 Attempting to send official confirmation email to ${customerEmail}...`);

    try {
        const templatePath = path.join(__dirname, '../email-template.html');
        let emailHtml = '';

        // استخدام القالب الفاخر إذا كان موجوداً، وإلا استخدام قالب نصي بديل
        if (fs.existsSync(templatePath)) {
            emailHtml = fs.readFileSync(templatePath, 'utf8');
            emailHtml = emailHtml
                .replace('{{customerName}}', (guestName || '').split(' ')[0] || 'ضيفنا الكريم')
                .replace('{{hotelName}}', 'فندقك المختار')
                .replace(/{{bookingReference}}/g, hcn)
                .replace('{{checkInDate}}', 'حسب الطلب')
                .replace('{{price}}', ''); // السعر مسجل في القسيمة المرفقة
        } else {
            emailHtml = `
                <div style="direction: rtl; font-family: Arial, sans-serif; padding: 20px; background: #f0f8ff; border: 2px solid #0077b6; border-radius: 10px;">
                    <h2 style="color: #0077b6;">مرحباً ${guestName}،</h2>
                    <p>نشكرك على اختيار <b>مخدة | Pillow Stays</b> لحجز إقامتك.</p>
                    <p>تم تأكيد حجزك بنجاح. يرجى إبراز رقم التأكيد التالي عند الوصول لمكتب الاستقبال في الفندق:</p>
                    <h3 style="color: #d90429; background: #ffffff; padding: 10px; border-radius: 8px; width: fit-content;">رقم التأكيد (HCN): ${hcn}</h3>
                    <p>لقد أرفقنا قسيمة الحجز المعتمدة (Voucher) كملف PDF مع هذه الرسالة. يرجى تحميله والاحتفاظ به.</p>
                    <br>
                    <p>نتمنى لك إقامة سعيدة!</p>
                    <p><strong>فريق مخدة | Pillow Stays</strong></p>
                </div>
            `;
        }

        let info = await transporter.sendMail({
            ...documentBrand.customerMailHeaders(),
            to: customerEmail,
            subject: `${documentBrand.BRAND.sender} | تأكيد حجزك · Reservation confirmed | ${hcn}`,
            html: emailHtml,
            attachments: [
                {
                    filename: documentBrand.documentFileName('Voucher', hcn),
                    content: pdfBuffer, // تمرير الـ Buffer المولد من Puppeteer مباشرة
                    contentType: 'application/pdf'
                }
            ]
        });

        logger.info(`✅ Email sent successfully. Message ID: ${info.messageId}`);
        return true;
    } catch (error) {
        logger.error("❌ Email Dispatch Error", { error: error.message });
        return false;
    }
}

module.exports = {
    // Internal alerts for the team (not customers): from operations@, plain text.
    async sendStaffAlert({ to, subject, text }) {
        if (!process.env.SMTP_USER || !process.env.SMTP_PASSWORD) throw new Error('staff_alert_unavailable');
        const result = await transporter.sendMail({ from: { name: 'Pillow Stays alerts', address: 'operations@pillowstays.app' },
            to, subject, text });
        if (!result.messageId || !result.accepted?.includes(to)) throw new Error('staff_alert_outcome_unknown');
        return { messageId: result.messageId };
    },
    async sendSupportReply({ email, subject, text, html }) {
        const result = await transporter.sendMail({ ...documentBrand.customerMailHeaders(),
            to: email, subject, text, html, attachments: [documentBrand.emailSymbolAttachment()] });
        if (!result.messageId || !result.accepted?.includes(email)) throw new Error('support_reply_email_outcome_unknown');
        return { messageId: result.messageId };
    },
    async sendCancellationReceipt({ details, buffer }) {
        const result = await transporter.sendMail({ ...documentBrand.customerMailHeaders({ withAccountsCopy: true }),
            to: details.email,
            subject: `${details.sandbox === true ? '[SANDBOX] ' : ''}${documentBrand.BRAND.sender} | تأكيد الإلغاء وطلب الاسترداد | ${details.reference}`,
            text: require('./cancellationReceiptService').renderReceiptText(details),
            html: require('./cancellationReceiptService').renderReceipt(details),
            attachments: [{ filename: documentBrand.documentFileName('CancellationReceipt', details.reference, details.issuedAt || new Date()),
                content: buffer, contentType: 'application/pdf' },
                documentBrand.emailSymbolAttachment()] });
        if (!result.messageId || !result.accepted?.includes(details.email)) throw new Error('cancellation_email_outcome_unknown');
        return { messageId: result.messageId };
    },
    generateVoucher,
    sendEmailConfirmation,
    sendVoucherConfirmation,
    sendRefundConfirmation
};
