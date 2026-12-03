require('dotenv').config(); 
const express = require('express');
const cors = require('cors');
const nodemailer = require('nodemailer');
const bcrypt = require('bcryptjs');
const mongoose = require('mongoose');
const path = require('path');
const puppeteer = require('puppeteer'); 
const fs = require('fs'); 
const http = require('http'); 
const { Server } = require('socket.io'); 
const Hotel = require('./models/Hotel');
// HyperGuest hotels inside the existing search, hotel page and prebook endpoints (off unless HYPERGUEST_ENABLED=true).
const hyperguest = require('./services/hyperguestCustomerService').createHyperguestCustomerService({
    HotelModel: Hotel, RegionModel: require('./models/Region')
});
const AuthSession = require('./models/AuthSession');

// ==========================================
// 🧩 1. استدعاء خدمات المحرك الجديد
// ==========================================
const ratehawkService = require('./services/ratehawkService');
const dubailinkService = require('./services/dubailinkService'); 
const paymentService = require('./services/paymentService');
const { rateSearchResponse } = require('./services/rateSearchResponse');
const { getReleaseReadiness, releaseRevision } = require('./services/releaseReadiness');
const notificationService = require('./services/notificationService'); 
const webhookService = require('./services/webhookService'); 
const { createMidofficeWebhookRouter } = require('./services/midofficeWebhookService');
const logger = require('./services/loggerService'); 
const mappingService = require('./services/mappingService'); 
const securityService = require('./services/securityService'); 
const affiliateBookingService = require('./services/affiliateBookingService');
const createAffiliateBookingRouter = require('./services/affiliateBookingRoutes');
const hotelbedsMockCertificationService = require('./services/hotelbedsMockCertificationService');
const createHotelbedsMockCertificationRouter = require('./services/hotelbedsMockCertificationRoutes');
const { createHotelbedsAvailabilityService } = require('./services/hotelbedsAvailabilityService');
const createHotelbedsAvailabilityRouter = require('./services/hotelbedsAvailabilityRoutes');
const { createSearchOrchestrator } = require('./services/searchOrchestrator');
const createSearchController = require('./controllers/searchController');
const createSearchRouter = require('./services/searchRoutes');
const createAggregateSearchController = require('./controllers/aggregateSearchController');
const createAggregateSearchRouter = require('./services/aggregateSearchRoutes');
const createHotelbedsPilotListController = require('./controllers/hotelbedsPilotListController');
const createHotelbedsPilotListRouter = require('./services/hotelbedsPilotListRoutes');
const { createMockAggregateSearchService } = require('./services/mockAggregateSearchService');
const {
    createHotelbedsLiveAggregateSearchService,
    requiredGates: liveAggregateSearchGatesEnabled
} = require('./services/hotelbedsLiveAggregateSearchService');
const createBookingController = require('./controllers/bookingController');
const { normalizeSupplierImage, collectSupplierImages } = require('./services/supplierImages');
const createFrontendRouter = require('./services/frontendService');
const { createAuthSessionService } = require('./services/authSessionService');
const { createSessionAuthMiddleware } = require('./services/sessionAuthMiddleware');
const { registerChatSocketHandlers } = require('./services/chatSocketHandlers');
const { createInternalApiKeyMiddleware } = require('./services/internalApiKeyMiddleware');
const { createUserAuthRouter, createUserProfileRouter } = require('./services/userAuthRoutes');
const { createAccountDeletionService } = require('./services/accountDeletionService');
const { createAccountDeletionRouter, createAdminAccountDeletionRouter } = require('./services/accountDeletionRoutes');
const createAdminAuthRouter = require('./services/adminAuthRoutes');
const createDisplayCurrencyRouter = require('./services/displayCurrencyRoutes');
const { createDisplayCurrencyService } = require('./services/displayCurrencyService');
const corsPolicy = require('./services/corsPolicy');
const createBookingRouter = require('./services/bookingRoutes');
const { createOwnedBookingPdfRouter } = require('./services/ownedBookingPdfRoutes');
const { createOwnedBookingCancellationRouter } = require('./services/ownedBookingCancellationRoutes');
const { createAdminBookingRouter } = require('./services/adminBookingRoutes');
const createAdminHotelbedsSupplierTestController = require('./controllers/adminHotelbedsSupplierTestController');
const createAdminHotelbedsSupplierTestRouter = require('./services/adminHotelbedsSupplierTestRoutes');
const { createAdminHotelbedsSupplierTestService } = require('./services/adminHotelbedsSupplierTest');
const { createBookingRecordPersistence, createEncryptedBookingRecordPayloadSchema } = require('./services/bookingRecordPersistence');
const HotelbedsVerifiedHotelContent = require('./models/HotelbedsVerifiedHotelContent');
const hotelbedsMockDatabase = require('./services/hotelbedsMockDatabase');
const { createHotelbedsBookingService } = require('./services/hotelbedsBookingService');
const { createHotelbedsRateReviewService } = require('./services/hotelbedsRateReviewService');
const createHotelbedsRateReviewController = require('./controllers/hotelbedsRateReviewController');
const createHotelbedsRateReviewRouter = require('./services/hotelbedsRateReviewRoutes');
const createLegacyMixedSearchController = require('./controllers/legacyMixedSearchController');
const createHotelbedsReconciliationController = require('./controllers/hotelbedsReconciliationController');
const createHotelbedsReconciliationRouter = require('./services/hotelbedsReconciliationRoutes');
const { createHotelbedsBookingReconciliationService } = require('./services/hotelbedsBookingReconciliationService');
const { createHotelbedsBookingAttemptStore } = require('./services/hotelbedsBookingAttemptStore');
const hotelbedsClient = require('./services/hotelbedsClient');
const createCheckoutSessionController = require('./controllers/checkoutSessionController');
const createCheckoutSessionRouter = require('./services/checkoutSessionRoutes');
const { createHotelbedsMockCheckoutBookingService } = require('./services/hotelbedsMockCheckoutBookingService');
const { createSocketSessionAuth } = require('./services/socketSessionAuth');
const bookingProcessService = require('./services/bookingProcessService');
const checkoutProcessService = require('./services/checkoutProcessService');
const { createCheckoutRecoveryHandler, createPaymentAvailabilityHandler } = require('./services/checkoutRecoveryRoutes');
const checkoutReconciliationService = require('./services/checkoutReconciliationService');
const ziinaWebhookService = require('./services/ziinaWebhookService');
const checkoutSessionService = require('./services/checkoutSessionService');
const { createZiinaWebhookHandler } = require('./services/ziinaWebhookHandler');
const { createMockHotelCheckoutPaymentController } = require('./controllers/mockHotelCheckoutPaymentController');

const app = express();
const displayCurrencyService = createDisplayCurrencyService();
const checkoutSessionController = createCheckoutSessionController({ service: checkoutSessionService });
const checkoutSessionStatusController = createCheckoutSessionController.createStatusController({ service: checkoutSessionService });

const frontendContentSecurityPolicy = "default-src 'self'; frame-src 'self' blob:; script-src 'self' 'unsafe-inline' 'unsafe-eval' https://static.cloudflareinsights.com https://maps.googleapis.com https://cdn.tailwindcss.com https://cdn.jsdelivr.net https://cdnjs.cloudflare.com https://npmcdn.com; script-src-elem 'self' 'unsafe-inline' 'unsafe-eval' https://static.cloudflareinsights.com https://maps.googleapis.com https://cdn.tailwindcss.com https://cdn.jsdelivr.net https://cdnjs.cloudflare.com https://npmcdn.com; style-src 'self' 'unsafe-inline' https:; font-src 'self' data: https:; img-src 'self' data: blob: https:; connect-src 'self' https: wss: https://pay.google.com;";
app.use((req, res, next) => {
    res.setHeader('Content-Security-Policy', frontendContentSecurityPolicy);
    next();
});

// 🔴 السطر السحري لحل مشكلة الـ IP الوهمي على منصة Render (مهم جداً لجدار الحماية)
app.set('trust proxy', 1);

const server = http.createServer(app);
const io = new Server(server, {
    cors: { origin: corsPolicy.origin, credentials: true, methods: ['GET', 'POST'] },
    maxHttpBufferSize: 16 * 1024
});
const authSessionService = createAuthSessionService({ Model: AuthSession, database: mongoose.connection });
const sessionAuth = createSessionAuthMiddleware({ sessions: authSessionService });
io.use(createSocketSessionAuth({ sessions: authSessionService }));
const requireUser = sessionAuth.requireRole('user');
const requireAdmin = sessionAuth.requireRole('admin');
let membershipAccessGate;
app.use(cors(corsPolicy));
app.use((req,res,next)=>membershipAccessGate?membershipAccessGate(req,res,next):next());
const verifyInternalAPIKey = createInternalApiKeyMiddleware({ env: process.env, logger });
const internalSearchLimiter = (req, res, next) => {
    if (req.get('Origin')) return res.status(403).json({ success: false, error: 'server_to_server_only' });
    return securityService.searchLimiter(req, res, next);
};

app.use('/api/v1/documents', securityService.globalLimiter, createBookingRouter.createDocumentRouter());
app.use('/api/v1/order-groups', securityService.globalLimiter, createBookingRouter.createOrderGroupRouter());
app.use('/api/v1/profiles', securityService.globalLimiter, createBookingRouter.createProfileRouter());
app.use('/api/v1/webhooks/midoffice', createMidofficeWebhookRouter());
app.post('/api/payment/ziina/webhook', express.raw({ type: 'application/json', limit: '256kb' }), ziinaWebhookService.receiveZiinaWebhook);
if (process.env.HOTELBEDS_PREPAID_CHECKOUT_ENABLED === 'true'
    && process.env.HOTELBEDS_PREPAID_CHECKOUT_APPROVED === 'true'
    && process.env.HOTELBEDS_MOCK_DATABASE_ENABLED === 'true'
    && process.env.HOTELBEDS_PREPAID_MOCK_PAYMENT_ENABLED === 'true'
    && process.env.HOTELBEDS_PREPAID_MOCK_BOOKING_ENABLED === 'true'
    && process.env.HOTELBEDS_ENABLED === 'true'
    && String(process.env.HOTELBEDS_ENV || '').toLowerCase() === 'test') {
    const ziinaMockWebhookHandler = createZiinaWebhookHandler({
        hotelbedsBookingService: createHotelbedsMockCheckoutBookingService()
    });
    // Mock-only; registered before express.json so HMAC covers the original body bytes.
    app.post('/api/v1/webhooks/ziina-mock', express.raw({ type: 'application/json', limit: '64kb' }), ziinaMockWebhookHandler.receiveWebhook);
}
app.use(express.json());

// 🛡️ تطبيق جدار الحماية العام على كل السيرفر
app.use(securityService.globalLimiter);
app.get('/api/client-region', require('./services/clientRegion').clientRegion);

// ==========================================
// 🛡️ 2. إعدادات الحماية (CORS Policy)
// ==========================================
app.use('/api', createDisplayCurrencyRouter(displayCurrencyService));
app.use('/api/booking', createBookingRouter());
app.use('/api/v1/contracts', createBookingRouter.createContractRouter());
// ==========================================
// 🚀 3. إعدادات البريد وقاعدة البيانات
// ==========================================
const transporter = nodemailer.createTransport({
    service: 'gmail',
    auth: {
        user: process.env.SMTP_USER,
        pass: process.env.SMTP_PASSWORD
    }
});

const MONGO_URI = process.env.MONGO_URI;

const userSchema = new mongoose.Schema({
    name: { type: String, required: true },
    email: { type: String, required: true, unique: true, lowercase: true },
    password: { type: String, required: true, select: false },
    phone: String,
    nationality: String,
    birthYear: Number,
    points: { type: Number, default: 500 },
    savedCards: [{ cardHolder: String, maskedNumber: String, cardToken: String }],
    createdAt: { type: Date, default: Date.now }
});

const bookingSchema = new mongoose.Schema({
    bookingReference: { type: String, required: true, unique: true },
    ownerSubject: { type: String, immutable: true, index: true, default: undefined },
    realm: { type: String, immutable: true, index: true, default: undefined },
    ziinaPaymentId: { type: String, default: '' }, 
    supplierReference: { type: String, default: 'Pending' }, 
    hotelConfirmationNumber: { type: String, default: '' },
    supplierStatus: { type: String, default: 'Pending' }, 
    provider: { type: String, default: 'ratehawk' }, 
    // HyperGuest hotel remarks, shown to the guest before and after booking.
    supplierRemarks: { type: [String], default: undefined },
    email: { type: String, required: true, index: true },
    customerName: String, 
    phone: String, 
    hotelName: String, 
    roomType: String, 
    boardType: String, 
    price: Number, 
    priceCurrency: { type: String, default: 'AED', match: /^[A-Z]{3}$/ },
    paymentMethod: String,
    companions: String, 
    status: { type: String, default: 'active' },
    cancellationPolicy: { type: String, default: 'شروط المورد مطبقة' },
    supplierPaymentType: { type: String, default: 'unknown' },
    bookingClientReference: { type: String, default: undefined, select: false, maxlength: 100 },
    providerHotelCode: { type: String, default: undefined, select: false, match: /^\d{1,10}$/ },
    hotelbedsVoucherSnapshotEncrypted: {
        type: createEncryptedBookingRecordPayloadSchema(mongoose),
        default: undefined,
        select: false
    },
    hotelbedsVoucherSnapshotProcessed: { type: Boolean, default: false, select: false },
    checkInDate: { type: String, match: /^\d{4}-\d{2}-\d{2}$/ },
    checkOutDate: { type: String, match: /^\d{4}-\d{2}-\d{2}$/ },
    confirmedAt: Date,
    // When the hotel confirmed the guest's cancellation (first time only); drives the "cancelled" notice.
    cancelledAt: Date,
    freeCancelDeadline: { type: Date }, 
    refundType: { type: String, default: 'full_100' },
    createdAt: { type: Date, default: Date.now }
});

const reviewSchema = new mongoose.Schema({
    hotelName: { type: String, required: true }, customerName: { type: String, required: true },
    email: { type: String, required: true }, rating: { type: Number, required: true, min: 1, max: 5 },
    comment: { type: String, required: true }, createdAt: { type: Date, default: Date.now }
});

const User = mongoose.model('User', userSchema);
const membershipService = require('./services/membershipService').createMembershipService({ UserModel:User });
const membershipReviewWorker = require('./services/membershipReviewWorker').createMembershipReviewWorker({service:membershipService,UserModel:User});
membershipAccessGate = require('./services/membershipAccessGate').createMembershipAccessGate({ service:membershipService,sessions:authSessionService });
const membershipMailer = require('./services/membershipMail').createMembershipMailer({UserModel:User,
    transporter:nodemailer.createTransport({service:'gmail',auth:{user:process.env.SMTP_USER,pass:process.env.SMTP_PASSWORD},connectionTimeout:10000,greetingTimeout:10000,socketTimeout:20000})});
const membershipRouters = require('./services/membershipRoutes').createMembershipRouters({service:membershipService,sessions:authSessionService,auth:sessionAuth,UserModel:User});
app.use('/api/membership',membershipRouters.customer);
app.use('/api/v1/admin/membership',membershipRouters.staff);
const Booking = mongoose.model('Booking', bookingSchema);
const Review = mongoose.model('Review', reviewSchema);
const bookingRecordPersistence = createBookingRecordPersistence({
    BookingModel: Booking,
    realm: process.env.RIMAL_AUTH_REALM,
    env: process.env
});

const verificationCodes = new Map();
const passwordResetCodes = new Map();
const ADMIN_EMAIL = String(process.env.ADMIN_EMAIL || 'management@remaltourismllc.com').trim().toLowerCase();
const ADMIN_PASSWORD_HASH = process.env.ADMIN_PASSWORD_HASH || '';

// Public search keys are not authentication. Customer-facing routes are protected
// with IP limits; private operations use a separate server-only credential or role.
const publicSearchGuard = securityService.searchLimiter;

const adminAuthRouter = createAdminAuthRouter({
    sessions: authSessionService,
    auth: sessionAuth,
    adminEmail: ADMIN_EMAIL,
    adminPasswordHash: ADMIN_PASSWORD_HASH,
    comparePassword: (password, hash) => bcrypt.compare(password, hash),
    bookingLimiter: securityService.authLimiter
});

app.use('/api/v1/admin', adminAuthRouter);
app.get('/api/v1/admin/readiness', requireAdmin, (_req, res) => {
    res.set('Cache-Control', 'no-store');
    const report = getReleaseReadiness({ databaseState: mongoose.connection.readyState });
    res.status(report.configurationReady ? 200 : 503).json(report);
});
app.use('/api/v1/admin/data', createAdminBookingRouter({ BookingModel: Booking, requireAdmin }));
// E-mail a guest when the team replies in Mkhadda care (the app has no phone notifications yet).
async function notifySupportCustomer({ conversation, body }) {
    if (!process.env.SMTP_USER || !process.env.SMTP_PASSWORD) return;
    const user = await User.findById(conversation.ownerSubject).select('email name').lean();
    if (!user?.email) return;
    const mail = require('./services/supportReplyMail').renderSupportReply({ name: user.name || conversation.customerName,
        hotelName: conversation.hotelName, reference: conversation.reference, body });
    await require('./services/notificationService').sendSupportReply({ email: user.email, ...mail });
}
const supportRouters = require('./services/customerSupportRoutes').createCustomerSupportRouters({
    BookingModel: Booking, UserModel: User, requireUser: sessionAuth.requireRole('user'), requireAdmin, notifyCustomer: notifySupportCustomer
});
app.use('/api/support', supportRouters.customer);
app.use('/api/v1/admin/support', supportRouters.staff);
// Mkhadda Desk (staff console at /desk): finance for the administrator, care for agents too.
const requireStaff = sessionAuth.requireRole(['admin', 'agent']);
const deskSupport = require('./services/customerSupportRoutes').createCustomerSupportRouters({
    BookingModel: Booking, UserModel: User, requireUser: sessionAuth.requireRole('user'), requireAdmin: requireStaff, notifyCustomer: notifySupportCustomer
});
app.use('/api/v1/desk/care/support', deskSupport.staff);
// App crash reports (scrubbed, our own server) and their list in Desk for the administrator.
const appErrors = require('./services/appErrorRoutes').createAppErrorRouters({ requireAdmin });
app.use('/api/app', appErrors.app);
app.use('/api/v1/desk', appErrors.desk);
app.use('/api/v1/desk', require('./services/deskRoutes').createDeskRouter({
    sessions: authSessionService, auth: sessionAuth, adminEmail: ADMIN_EMAIL, adminPasswordHash: ADMIN_PASSWORD_HASH,
    comparePassword: (password, hash) => bcrypt.compare(password, hash), hashPassword: password => bcrypt.hash(password, 12),
    Staff: require('./models/StaffAccount'), Booking, Checkout: require('./models/CheckoutAttempt'),
    Cancellation: require('./models/BookingCancellation'), Conversation: require('./models/SupportConversation'),
    FinanceSetting: require('./models/FinanceSetting'), ratehawk: ratehawkService,
    enrichHotels: hotels => enrichRateHotels(hotels), customerPrice: paymentService.customerPrice,
    liveRates: () => require('./services/checkoutCurrencyService').paymentRates(),
    bookingInfo: id => require('./services/postBookingService').getBookingInfo(id),
    loginLimiter: securityService.authLimiter
}));
app.use('/api/v1/admin/hotelbeds', createAdminHotelbedsSupplierTestRouter({
    controller: createAdminHotelbedsSupplierTestController({
        service: createAdminHotelbedsSupplierTestService({
            availabilityService: createHotelbedsAvailabilityService(),
            env: process.env
        })
    }),
    requireAdmin,
    searchLimiter: securityService.searchLimiter
}));

// Read-only BookingList reconciliation for operators. It never mutates booking
// attempts, and it stays unmounted unless the explicit operational approval
// flag is set; resolution itself remains a separate human workflow.
if (process.env.HOTELBEDS_RECONCILIATION_OPERATOR_ENABLED === 'true') {
    app.use('/api/v1/admin/hotelbeds', createHotelbedsReconciliationRouter({
        controller: createHotelbedsReconciliationController({
            service: createHotelbedsBookingReconciliationService({
                client: hotelbedsClient,
                attemptStore: createHotelbedsBookingAttemptStore(),
                env: process.env
            })
        }),
        requireAdmin,
        searchLimiter: securityService.searchLimiter
    }));
}
app.use('/api/v1/admin', requireAdmin);
app.use('/api/auth', createUserAuthRouter({
    UserModel: User,
    BookingModel: Booking,
    sessions: authSessionService,
    auth: sessionAuth,
    verificationCodes,
    resetCodes: passwordResetCodes,
    sendVerificationEmail: (email, code) => membershipService.enabled() ? membershipMailer.verification(email,code) : sendProfessionalEmail(
        email,
        'رمز التحقق لتفعيل حسابك | مخدة',
        `<h2 dir="rtl">الكود: ${code}</h2>`
    ),
    sendPasswordResetEmail: (email, code) => membershipService.enabled() ? membershipMailer.passwordReset(email, code) : sendProfessionalEmail(
        email,
        'رمز إعادة تعيين كلمة المرور | مخدة',
        `<h2 dir="rtl">رمز إعادة تعيين كلمة المرور: ${code}</h2><p dir="rtl">ينتهي خلال 10 دقائق. إن لم تطلبه فتجاهل هذه الرسالة.</p>`
    ),
    hashPassword: password => bcrypt.hash(password, 12),
    comparePassword: (password, hash) => bcrypt.compare(password, hash),
    authLimiter: securityService.authLimiter
}));
app.use('/api/user', createUserProfileRouter({ UserModel: User, BookingModel: Booking, auth: sessionAuth }));
// Request intake only: accounts, sessions and bookings remain unchanged.
const accountDeletionService = createAccountDeletionService({ database: mongoose.connection });
app.use('/api/auth/account-deletion', createAccountDeletionRouter({
    UserModel: User, sessions: authSessionService, auth: sessionAuth,
    comparePassword: (password, hash) => bcrypt.compare(password, hash),
    service: accountDeletionService, authLimiter: securityService.authLimiter
}));
app.use('/api/admin/account-deletion-requests', createAdminAccountDeletionRouter({
    service: accountDeletionService, auth: sessionAuth
}));

const hotelbedsSearchController = createSearchController({
    orchestrator: createSearchOrchestrator()
});
const hotelbedsSearchRouter = createSearchRouter({
    controller: hotelbedsSearchController,
    searchLimiter: securityService.searchLimiter
});
const hotelbedsRateReviewService = createHotelbedsRateReviewService({ env: process.env });
app.use('/api/v1/hotels', createHotelbedsRateReviewRouter({
    controller: createHotelbedsRateReviewController({ service: hotelbedsRateReviewService }),
    requireUser,
    bookingLimiter: securityService.bookingLimiter
}));
const hotelbedsBookingController = createBookingController({
    hotelbedsBookingService: createHotelbedsBookingService({
        rateReviewService: hotelbedsRateReviewService,
        persistBooking: bookingRecordPersistence.persist
    })
});
app.use('/api/v1/hotels', createHotelbedsPilotListRouter({
    controller: createHotelbedsPilotListController(),
    searchLimiter: securityService.searchLimiter
}));
app.use('/api/v1/hotels', createCheckoutSessionRouter({
    controller: checkoutSessionController,
    statusController: checkoutSessionStatusController,
    mockPaymentController: createMockHotelCheckoutPaymentController({
        service: checkoutSessionService,
        webhookHandler: createZiinaWebhookHandler({
            hotelbedsBookingService: createHotelbedsMockCheckoutBookingService()
        })
    }),
    requireUser,
    bookingLimiter: securityService.bookingLimiter
}));

// Explicitly isolated, deterministic mock search. This adapter cannot call live
// Hotelbeds/RateHawk/FX services; production supplier search has a separate route
// and the orchestrator retains all supplier approval gates.
app.use('/api/v1/hotels', createAggregateSearchRouter({
    controller: createAggregateSearchController({
        service: createMockAggregateSearchService(),
        enabled: () => process.env.MULTI_SUPPLIER_MOCK_SEARCH_ENABLED === 'true'
    }),
    access: 'public',
    searchLimiter: securityService.searchLimiter
}));

// Isolated live Hotelbeds pilot. The route is mounted independently from the
// deterministic mock and legacy RateHawk routes, and stays unavailable unless
// every database, supplier, pricing, FX, content, and pilot approval gate is set.
app.use('/api/v1/hotels', createAggregateSearchRouter({
    routePath: '/search/aggregate/live',
    controller: createAggregateSearchController({
        service: createHotelbedsLiveAggregateSearchService(),
        enabled: () => liveAggregateSearchGatesEnabled(process.env),
        requiredSchemaVersion: 2
    }),
    access: 'internal',
    internalAuth: verifyInternalAPIKey,
    searchLimiter: securityService.searchLimiter
}));

app.use('/api/v1/admin', requireAdmin);
app.use('/api/affiliate', createAffiliateBookingRouter({
    service: affiliateBookingService,
    securityService,
    requireUser
}));

// This mock-only route never calls a supplier and remains independent from
// HOTELBEDS_ENABLED. Mount it only when explicitly requested for UI development.
if (process.env.HOTELBEDS_MOCK_CERTIFICATION_ENABLED === 'true') {
    app.use('/api/hotelbeds', createHotelbedsMockCertificationRouter({
        service: hotelbedsMockCertificationService,
        searchLimiter: securityService.searchLimiter
    }));
}

// Internal pilot endpoint only. It is not wired into customer SERP/checkout and
// remains unmounted unless explicitly enabled; the service validates all gates.
if (process.env.HOTELBEDS_AVAILABILITY_PILOT_ENABLED === 'true') {
    app.use('/api/hotelbeds', createHotelbedsAvailabilityRouter({
        service: createHotelbedsAvailabilityService(),
        verifyAPIKey: verifyInternalAPIKey,
        searchLimiter: securityService.searchLimiter
    }));
}

// ==========================================
// 🚀 5. دوال مساعدة القديمة
// ==========================================
async function sendProfessionalEmail(toEmail, subject, htmlContent, attachmentBuffer, attachmentFilename) {
    const mailOptions = { ...require('./services/documentBrand').customerMailHeaders(), to: toEmail, subject: subject, html: htmlContent };
    if (attachmentBuffer && attachmentFilename) {
        mailOptions.attachments = [{ filename: attachmentFilename, content: attachmentBuffer, contentType: 'application/pdf' }];
    }
    try {
        await transporter.sendMail(mailOptions);
        return true;
    } catch (error) {
        logger.error('Verification/notification email failed', { error: error.message, toEmail });
        return false;
    }
}

async function sendWhatsAppNotification(toPhone, messageText) {
    try { console.log(`📱 [WhatsApp API Mock]: رسالة لـ ${toPhone}: \n${messageText}`); return true; } catch (error) { return false; }
}

const fetchWithTimeout = async (url, options, timeout = 65000) => {
    const controller = new AbortController();
    const id = setTimeout(() => controller.abort(), timeout);
    const response = await fetch(url, { ...options, signal: controller.signal });
    clearTimeout(id);
    return response;
};

const sanitizeText = (str) => {
    if (!str) return 'N/A';
    return str.replace(/[\u{1F300}-\u{1F6FF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}\u{1F900}-\u{1F9FF}]+/gu, '').trim();
};

// ==========================================
// 💬 6. نظام الدردشة الفورية (Live Chat Socket.io)
// ==========================================
registerChatSocketHandlers(io, { BookingModel: Booking, sendEmail: sendProfessionalEmail, adminEmail: ADMIN_EMAIL });

app.get('/.well-known/apple-developer-merchantid-domain-association', (req, res) => {
    res.type('text/plain'); res.send('7b2276657273696f6e223a312c227073704964223a2230363037433038433936323146303343413343384645434133434536373733323032343633453942384639453632433843453634413741433834423943344341222c22637265617465644f6e223a313735383739313636383133377d');
});

// ==========================================
// 🔔 7. مسار الاستماع (Webhooks) لـ RateHawk
// ==========================================
app.post('/api/v1/webhooks/ratehawk', webhookService.receiveRateHawkWebhook);

// ==========================================
// 🚀 8. مسارات التوثيق (Auth) والمستخدمين
// ==========================================
app.get('/api/v1/health-check', async (req, res) => {
    res.json({ success: true, cloudServer: 'Render Backend Active with Live Chat & Multi-Supplier Engine 🚀', timestamp: new Date() });
});

// 🩺 Health/monitoring endpoint (uptime + MongoDB connection state).
app.get('/api/v1/health', (req, res) => {
    const DB_STATES = { 0: 'disconnected', 1: 'connected', 2: 'connecting', 3: 'disconnecting', 99: 'uninitialized' };
    const readyState = mongoose.connection.readyState;
    res.status(200).json({
        status: 'ok',
        uptime: process.uptime(),
        timestamp: new Date().toISOString(),
        database: DB_STATES[readyState] || 'unknown',
        databaseState: readyState,
        revision: releaseRevision()
    });
});

app.get('/api/v1/ready', (_req, res) => {
    const ready = mongoose.connection.readyState === 1;
    res.set('Cache-Control', 'no-store').status(ready ? 200 : 503).json({ ready, revision: releaseRevision() });
});

// 🌍 قائمة الوجهات لقائمة البحث المنسدلة (كانت مفقودة وتُرجع 404)
app.get('/api/v1/hotels/destinations', (req, res) => {
    res.json({
        success: true,
        destinations: [
            { code: 'DXB', name: { content: 'دبي — Dubai' } }
        ]
    });
});

app.get('/api/v1/hotels/filters', publicSearchGuard, async (req, res) => {
    try {
        const result = await ratehawkService.getFilterValues();
        return res.status(200).json({
            success: true,
            filters: result.filters,
            language: result.filters.language || [],
            country: result.filters.country || [],
            serp_filter: result.filters.serp_filter || [],
            star_rating: result.filters.star_rating || [],
            kind: result.filters.kind || [],
            cachedAt: result.fetchedAt,
            source: result.source,
            stale: result.stale
        });
    } catch (error) {
        logger.error('Hotel filter values endpoint failed', { error: error.message });
        return res.status(502).json({
            success: false,
            error: 'FILTERS_UNAVAILABLE',
            message: 'Hotel filter values are temporarily unavailable.'
        });
    }
});

app.use('/api/v1/hotels', require('./services/googleHotelReviewRoutes')({
    reviews: require('./services/googleHotelReviews').createGoogleHotelReviews({ HotelModel: Hotel,
        PlaceModel: require('./models/GoogleHotelPlace'), UsageModel: require('./models/GooglePlacesUsage') }),
    limiter: require('express-rate-limit').rateLimit({ windowMs: 60000, limit: 8,
        standardHeaders: true, legacyHeaders: false,
        handler: (_req, res) => res.set({ 'Cache-Control': 'no-store', 'Retry-After': '60' }).status(429).json({ status: 'limited' }) })
}));

app.use('/api/v1/hotels', require('./services/ratehawkHotelReviewRoutes')({
    reviews: require('./services/ratehawkHotelReviews').createRatehawkHotelReviews({ HotelModel: Hotel,
        CacheModel: require('./models/RatehawkReviewCache') }), limiter: publicSearchGuard
}));

app.get('/api/v1/hotels/:hid', publicSearchGuard, async (req, res) => {
    const hid = String(req.params.hid || '').trim();
    const language = req.query.language || 'en';
    if (!['ar', 'en', 'es'].includes(language)) return res.status(400).json({ success: false, error: 'INVALID_LANGUAGE' });
    if (!/^\d+$/.test(hid)) {
        return res.status(404).json({ success: false, message: 'Hotel is no longer available.' });
    }
    if (hyperguest.isHyperguestHid(hid)) {
        try {
            const hotel = await hyperguest.hotelContent(hid);
            if (!hotel) return res.status(404).json({ success: false, message: 'Hotel is no longer available.' });
            return res.status(200).json({ success: true, hotel });
        } catch (error) {
            logger.error('HyperGuest hotel content lookup failed', { hid, error: error.code || error.message });
            return res.status(502).json({ success: false, error: 'HOTEL_INFO_UNAVAILABLE' });
        }
    }

    try {
        let hotel = await Hotel.findOne({ provider: 'ratehawk', hid }).lean();
        if (require('./services/hotelContentCacheService').hotelContentNeedsRefresh(hotel)) {
            const hydrated = await require('./services/hotelContentCacheService').hydrateHotelContent([hid]);
            const refreshed = hydrated.find(item => String(item.hid) === String(hid));
            if (refreshed) hotel = { ...hotel, ...refreshed };
        }
        if (!hotel) {
            return res.status(404).json({ success: false, message: 'Hotel is no longer available.' });
        }

        const staticData = hotel.staticData && typeof hotel.staticData === 'object'
            ? hotel.staticData
            : hotel;
        const translations = hotel.translations instanceof Map
            ? Object.fromEntries(hotel.translations)
            : hotel.translations || {};
        const translation = translations[language];
        const approvedTranslation = translation?.reviewStatus === 'approved' ? translation : null;
        if (hotel.is_closed === true || hotel.deleted === true
            || staticData.is_closed === true || staticData.deleted === true) {
            return res.status(404).json({ success: false, message: 'Hotel is no longer available.' });
        }

        return res.status(200).json({
            success: true,
            hotel: {
                ...staticData,
                name: require('./services/hotelPresentationService').resolveHotelName(approvedTranslation?.name, staticData.name, hotel.name, staticData.hotel_name),
                description: approvedTranslation?.description || staticData.description || '',
                city: approvedTranslation?.city || staticData.city || hotel.city || '',
                address: approvedTranslation?.address || staticData.address || hotel.address || '',
                hid: hotel.hid || staticData.hid || hid,
                hotelId: hotel.hotelId || staticData.hotelId,
                requestedLanguage: language,
                resolvedLanguage: approvedTranslation?.name ? language : 'en',
                availableLanguages: ['en', ...['ar', 'es'].filter(code => Boolean(
                    translations[code]?.reviewStatus === 'approved' && translations[code]?.name
                ))],
                image: formatHotelImage(hotel.image || staticData.image) || '',
                images: hotelImageStrings(hotel.images, hotel.images_ext, staticData.images, staticData.images_ext, hotel.image, staticData.image),
                reviews: hotel.reviews || staticData.reviews || [],
                detailed_ratings: hotel.detailed_ratings || staticData.detailed_ratings || {}
            }
        });
    } catch (error) {
        logger.error('Hotel static detail lookup failed', { hid, error: error.message });
        return res.status(500).json({ success: false, error: 'HOTEL_LOOKUP_FAILED' });
    }
});

app.get('/api/hotels/:hid/live', publicSearchGuard, async (req, res) => {
    try {
        const hotel = await ratehawkService.getSingleHotelInfo(req.params.hid);
        return res.status(200).json({ success: true, hotel });
    } catch (error) {
        if (error.ratehawkError === 'hotel_not_found') {
            return res.status(404).json({ success: false, error: 'hotel_not_found' });
        }
        logger.error('Live hotel info lookup failed', {
            hid: req.params.hid,
            error: error.message
        });
        return res.status(502).json({ success: false, error: 'HOTEL_INFO_UNAVAILABLE' });
    }
});

// ==========================================
// 🌟 9. المحرك الجديد الشامل (RateHawk + Dubai Link) مع دمج صور متعددة الخصائص
// ==========================================
app.post('/api/search/rates', publicSearchGuard, async (req, res) => {
    const body = req.body || {};
    const { checkin, checkout, hids, guests } = body;
    const displayLanguage = body.display_language || body.language || 'en';
    if (!['ar', 'en', 'es'].includes(displayLanguage)) return res.status(400).json({ success: false, error: 'INVALID_LANGUAGE' });
    if (!Array.isArray(hids) || guests === undefined || guests === null) {
        return res.status(400).json({
            success: false,
            error: 'INVALID_SEARCH_CRITERIA',
            message: 'hids must be an array and guests are required.'
        });
    }

    try {
        const ratehawkHids = hids.filter(hid => !hyperguest.isHyperguestHid(hid));
        const hyperguestHotels = hyperguest.hotelsForHids(hids, body);
        const result = ratehawkHids.length || !hyperguest.enabled() ? await ratehawkService.searchLiveRates({
            checkin,
            checkout,
            hids: ratehawkHids,
            residency: body.residency,
            language: body.language || 'en',
            currency: body.currency || 'USD',
            guests
        }) : [];
        const hotels = Array.isArray(result)
            ? result
            : (result?.hotels || result?.data?.hotels || result?.data?.data?.hotels || []);
        const enrichedHotels = await enrichRateHotels(hotels.map(hotel => ({
            ...hotel, displayLanguage, supplierLanguage: body.language || 'en'
        })));
        return res.status(200).json(rateSearchResponse([...enrichedHotels, ...await hyperguestHotels], body, result));
    } catch (error) {
        if (error.ratehawkError === 'invalid_params') {
            return res.status(400).json({ success: false, error: 'INVALID_SEARCH_CRITERIA', message: error.message });
        }
        if (error.ratehawkError === 'core_search_error') {
            return res.status(502).json({ success: false, error: 'CORE_SEARCH_ERROR', message: error.message });
        }
        logger.error('Live hotel ID search failed', { error: error.message });
        return res.status(502).json({ success: false, error: 'SEARCH_UNAVAILABLE' });
    }
});

app.post('/api/search/rates/geo', publicSearchGuard, async (req, res) => {
    const body = req.body || {};
    const { checkin, checkout, latitude, longitude, guests } = body;
    if (latitude === undefined || latitude === null || longitude === undefined || longitude === null
        || guests === undefined || guests === null) {
        return res.status(400).json({
            success: false,
            error: 'INVALID_SEARCH_CRITERIA',
            message: 'latitude, longitude, and guests are required.'
        });
    }

    try {
        const result = await ratehawkService.searchLiveRatesByGeo({
            checkin,
            checkout,
            latitude: Number(latitude),
            longitude: Number(longitude),
            radius: body.radius === undefined || body.radius === null ? 10000 : Number(body.radius),
            residency: body.residency,
            language: body.language || 'en',
            currency: body.currency || 'USD',
            guests
        });
        const resultHotels = Array.isArray(result) ? result : (result?.hotels || result?.data?.hotels || []);
        return res.status(200).json({ success: true, ...(Array.isArray(result) ? {} : result),
            hotels: paymentService.decorateHotels(resultHotels) });
    } catch (error) {
        if (error.ratehawkError === 'invalid_params') {
            return res.status(400).json({ success: false, error: 'INVALID_SEARCH_CRITERIA', message: error.message });
        }
        if (error.ratehawkError === 'core_search_error') {
            return res.status(502).json({ success: false, error: 'CORE_SEARCH_ERROR', message: error.message });
        }
        logger.error('Live geo hotel search failed', { error: error.message });
        return res.status(502).json({ success: false, error: 'SEARCH_UNAVAILABLE' });
    }
});

function formatHotelImage(value) {
    return normalizeSupplierImage(value);
}

function firstHotelString(...values) {
    return values.find(value => typeof value === 'string' && value.trim())?.trim() || '';
}

function hotelImageStrings(...values) {
    return collectSupplierImages(...values);
}

async function enrichRateHotels(hotels) {
    if (!Array.isArray(hotels) || !hotels.length) return [];

    const ids = hotels.map(hotel => hotel?.id || hotel?.hotel_id).filter(Boolean).map(String);
    const hids = hotels.map(hotel => hotel?.hid || hotel?.hotel_id || hotel?.id).filter(Boolean).map(String);
    let staticById = new Map();

    try {
        const staticHotels = await Hotel.find({
            $or: [
                ...(hids.length ? [{ hid: { $in: hids } }] : []),
                ...(ids.length ? [{ hotelId: { $in: ids } }] : [])
            ]
        }).lean();
        staticHotels.forEach(hotel => {
            [hotel.hid, hotel.hotelId].filter(Boolean).forEach(id => staticById.set(String(id), hotel));
        });
    } catch (error) {
        logger.warn('Static hotel enrichment skipped', { error: error.message });
    }

    const missingContent = hotels.filter(hotel => {
        const id = String(hotel?.hid || hotel?.hotel_id || hotel?.id);
        return /^\d{1,10}$/.test(id) && require('./services/hotelContentCacheService')
            .hotelContentNeedsRefresh(staticById.get(id), hotel);
    }).map(hotel => String(hotel.hid || hotel.hotel_id || hotel.id));
    if (missingContent.length) {
        const hydrated = await require('./services/hotelContentCacheService').hydrateHotelContent(missingContent);
        hydrated.forEach(hotel => [hotel.hid, hotel.hotelId].filter(Boolean).forEach(id => {
            staticById.set(String(id), { ...staticById.get(String(id)), ...hotel });
        }));
    }
    return hotels.filter(hotel => {
        const staticHotel = staticById.get(String(hotel?.hid || hotel?.hotel_id || hotel?.id));
        return !ratehawkService.isDeletedHotel(staticHotel);
    }).map(hotel => {
        const hid = hotel?.hid || hotel?.hotel_id || hotel?.id;
        const staticHotel = staticById.get(String(hid)) || {};
        const staticData = staticHotel.staticData && typeof staticHotel.staticData === 'object'
            ? staticHotel.staticData
            : {};
        const language = hotel.displayLanguage || 'en';
        const translations = staticHotel.translations instanceof Map
            ? Object.fromEntries(staticHotel.translations)
            : staticHotel.translations || {};
        const translation = translations[language];
        const approvedTranslation = translation?.reviewStatus === 'approved' ? translation : null;
        const images = hotelImageStrings(
            hotel?.images,
            hotel?.images_ext,
            hotel?.image,
            staticHotel.images,
            staticHotel.images_ext,
            staticHotel.image,
            staticData.images,
            staticData.images_ext,
            staticData.image
        );

        return {
            ...hotel,
            hid,
            name: require('./services/hotelPresentationService').resolveHotelName(approvedTranslation?.name, hotel?.name, staticHotel.name, staticData.name, staticData.hotel_name) || 'Hotel',
            description: firstHotelString(approvedTranslation?.description, hotel?.description, staticHotel.description, staticData.description),
            city: firstHotelString(approvedTranslation?.city, hotel?.city, staticHotel.city, staticData.city),
            address: firstHotelString(approvedTranslation?.address, hotel?.address, staticHotel.address, staticData.address),
            requestedLanguage: language,
            resolvedLanguage: approvedTranslation?.name ? language : hotel.supplierLanguage || 'en',
            images,
            image: images[0] || '',
            stars: firstHotelString(hotel?.stars, hotel?.star_rating, staticHotel.stars, staticData.stars, staticData.star_rating)
        };
    });
}

app.post('/api/search/rates/region', publicSearchGuard, async (req, res) => {
    const body = req.body || {};
    const { checkin, checkout, region_id: regionId, guests } = body;
    const displayLanguage = body.display_language || body.language || 'en';
    if (!['ar', 'en', 'es'].includes(displayLanguage)) return res.status(400).json({ success: false, error: 'INVALID_LANGUAGE' });
    const numericRegionId = Number(regionId);
    if (regionId === undefined || regionId === null || !Number.isInteger(numericRegionId)
        || guests === undefined || guests === null) {
        return res.status(400).json({
            success: false,
            error: 'INVALID_SEARCH_CRITERIA',
            message: 'region_id and guests are required.'
        });
    }

    try {
        const hyperguestHotels = hyperguest.hotelsForRegion(numericRegionId, body);
        const result = await ratehawkService.searchLiveRatesByRegion({
            checkin,
            checkout,
            region_id: numericRegionId,
            residency: body.residency,
            language: body.language || 'en',
            currency: body.currency || 'USD',
            guests
        });
        const hotels = Array.isArray(result)
            ? result
            : (result?.hotels || result?.data?.hotels || result?.data?.data?.hotels || []);
        const enrichedHotels = await enrichRateHotels(hotels.map(hotel => ({
            ...hotel, displayLanguage, supplierLanguage: body.language || 'en'
        })));
        return res.status(200).json(rateSearchResponse([...enrichedHotels, ...await hyperguestHotels], body));
    } catch (error) {
        if (error.ratehawkError === 'invalid_params') {
            return res.status(400).json({ success: false, error: 'INVALID_SEARCH_CRITERIA', message: error.message });
        }
        if (error.ratehawkError === 'hotels_not_found') {
            return res.status(404).json({ success: false, error: 'HOTELS_NOT_FOUND', message: error.message });
        }
        if (error.ratehawkError === 'core_search_error') {
            return res.status(502).json({ success: false, error: 'CORE_SEARCH_ERROR', message: error.message });
        }
        logger.error('Live region hotel search failed', {
            error: error.message,
            stack: error.stack,
            regionId: numericRegionId,
            checkin,
            checkout
        });
        return res.status(502).json({ success: false, error: 'SEARCH_UNAVAILABLE' });
    }
});

app.get('/api/search/sort/:region_id', publicSearchGuard, async (req, res) => {
    const parsedLimit = parseInt(req.query.limit, 10);
    const limit = Number.isInteger(parsedLimit) ? Math.min(250, Math.max(1, parsedLimit)) : 250;
    try {
        const result = await ratehawkService.getRegionHotelSort(req.params.region_id, limit);
        return res.status(200).json({ success: true, hotels: result });
    } catch (error) {
        if (error.ratehawkError === 'hotels_not_found') {
            return res.status(404).json({ success: false, error: 'HOTELS_NOT_FOUND', message: error.message });
        }
        if (error.ratehawkError === 'invalid_params' || error instanceof TypeError) {
            return res.status(400).json({ success: false, error: 'INVALID_SORT_CRITERIA', message: error.message });
        }
        logger.error('Hotel region sort failed', {
            regionId: req.params.region_id,
            error: error.message
        });
        return res.status(502).json({ success: false, error: 'SORT_UNAVAILABLE' });
    }
});

app.get('/api/search/suggest', publicSearchGuard, async (req, res) => {
    const query = req.query.query;
    const language = req.query.language || 'en';
    const displayLanguage = req.query.display_language || language;
    if (typeof query !== 'string' || !query.trim() || query.trim().length > 160) {
        return res.status(400).json({
            success: false,
            error: 'INVALID_QUERY',
            message: 'query is required and must be a string.'
        });
    }

    try {
        const result = await ratehawkService.getAutocompleteSuggestions(query, language, displayLanguage);
        return res.status(200).json({ success: true, suggestions: result });
    } catch (error) {
        if (error.ratehawkError === 'invalid_params') {
            return res.status(400).json({ success: false, error: 'INVALID_QUERY', message: error.message });
        }
        if (error.ratehawkError === 'core_search_error') {
            return res.status(502).json({ success: false, error: 'CORE_SEARCH_ERROR', message: error.message });
        }
        if (error.httpStatus === 400) return res.status(400).json({ success: false, error: 'INVALID_LANGUAGE' });
        logger.error('Hotel autocomplete failed', { error: error.message });
        return res.status(502).json({ success: false, error: 'SUGGESTIONS_UNAVAILABLE' });
    }
});

app.post('/api/search/hotelpage', publicSearchGuard, async (req, res) => {
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate');
    const body = req.body || {};
    const { checkin, checkout, hid, guests } = body;
    const numericHid = Number(hid);
    if (hid === undefined || hid === null || !Number.isSafeInteger(numericHid) || numericHid < 0 || numericHid > 9999999999
        || guests === undefined || guests === null) {
        return res.status(400).json({
            success: false,
            error: 'INVALID_HOTELPAGE_CRITERIA',
            message: 'hid and guests are required.'
        });
    }

    if (hyperguest.isHyperguestHid(numericHid)) {
        try {
            return res.status(200).json(await hyperguest.hotelPage(numericHid, body));
        } catch (error) {
            if (['invalid_dates', 'invalid_occupancy', 'invalid_residency', 'hyperguest_search_invalid'].includes(error.code)) {
                return res.status(400).json({ success: false, error: 'INVALID_HOTELPAGE_CRITERIA' });
            }
            logger.error('HyperGuest hotelpage rates lookup failed', { hid: numericHid, error: error.code || error.message });
            return res.status(502).json({ success: false, error: 'HOTELPAGE_UNAVAILABLE' });
        }
    }

    try {
        const result = await ratehawkService.getHotelPageRates({
            checkin,
            checkout,
            hid: numericHid,
            residency: body.residency,
            language: body.language || 'en',
            currency: body.currency || 'USD',
            guests
        });
        const hotels = paymentService.decorateHotels(Array.isArray(result)
            ? result
            : (result?.hotels || result?.data?.hotels || []));
        return res.status(200).json({
            success: true,
            hotels,
            hotel: hotels[0] || null,
            rates: hotels[0]?.rates || []
        });
    } catch (error) {
        if (error.ratehawkError === 'invalid_params') {
            return res.status(400).json({ success: false, error: 'INVALID_HOTELPAGE_CRITERIA', message: error.message });
        }
        if (error.ratehawkError === 'core_search_error') {
            return res.status(502).json({ success: false, error: 'CORE_SEARCH_ERROR', message: error.message });
        }
        logger.error('Hotelpage rates lookup failed', { hid, error: error.message });
        return res.status(502).json({ success: false, error: 'HOTELPAGE_UNAVAILABLE' });
    }
});

app.post('/api/booking/prebook', publicSearchGuard, async (req, res) => {
    const body = req.body || {};
    const hash = body.hash;
    if (typeof hash !== 'string' || !hash.trim()) {
        return res.status(400).json({
            success: false,
            error: 'INVALID_PREBOOK_CRITERIA',
            message: 'hash is required.'
        });
    }

    if (hyperguest.isHyperguestHash(hash)) {
        try {
            return res.status(200).json({ success: true, ...await hyperguest.prebook(hash, body.offer_context) });
        } catch (error) {
            if (error.httpStatus === 409 && ['offer_context_expired_or_changed', 'invalid_offer_context'].includes(error.code)) {
                return res.status(409).json({ success: false, error: error.code, message: 'Please refresh the selected room and check the current price.' });
            }
            if (['rate_not_found', 'rate_changed'].includes(error.code)) {
                return res.status(409).json({ success: false, error: 'RATE_NOT_FOUND', message: 'The selected rate has expired or is no longer available.' });
            }
            logger.warn('HyperGuest prebook unavailable', { error: error.code || 'unexpected_error', supplier: error.supplier?.code || null });
            return res.status(502).json({ success: false, error: 'PREBOOK_UNAVAILABLE' });
        }
    }

    try {
        const result = await ratehawkService.validatePrebookRate(
            hash,
            ratehawkService.prebookPriceIncreasePercent(),
            body.offer_context
        );
        return res.status(200).json({ success: true, ...paymentService.decoratePrebook(result) });
    } catch (error) {
        if (error.httpStatus === 409 && ['offer_context_expired_or_changed', 'invalid_offer_context', 'offer_identity_mismatch'].includes(error.code)) {
            return res.status(409).json({ success: false, error: error.code, message: 'Please refresh the selected room and check the current price.' });
        }
        if (['ECONNABORTED', 'ETIMEDOUT', 'ECONNRESET'].includes(error.code)) {
            logger.warn('RateHawk hotel prebook timed out', { code: error.code });
            return res.status(504).json({
                success: false,
                error: 'PREBOOK_TIMEOUT',
                message: 'تعذر التحقق من السعر في الوقت المحدد. يرجى المحاولة مرة أخرى.'
            });
        }
        if (error.ratehawkError === 'rate_not_found') {
            return res.status(409).json({
                success: false,
                error: 'RATE_NOT_FOUND',
                message: 'The selected rate has expired or is no longer available.'
            });
        }
        if (error.ratehawkError === 'invalid_params') {
            return res.status(400).json({ success: false, error: 'INVALID_PREBOOK_CRITERIA', message: error.message });
        }
        if (error.ratehawkError === 'prebook_disabled') {
            return res.status(502).json({ success: false, error: 'PREBOOK_DISABLED', message: error.message });
        }
        logger.error('Hotel rate prebook failed', { error: error.message });
        return res.status(502).json({ success: false, error: 'PREBOOK_UNAVAILABLE' });
    }
});

app.post('/api/booking/prebook-serp', publicSearchGuard, async (req, res) => {
    const body = req.body || {};
    const hash = body.hash;
    if (typeof hash !== 'string' || !hash.trim()) {
        return res.status(400).json({
            success: false,
            error: 'INVALID_PREBOOK_CRITERIA',
            message: 'hash is required.'
        });
    }

    try {
        const result = await ratehawkService.validateSerpPrebookRate(
            hash,
            ratehawkService.prebookPriceIncreasePercent()
        );
        return res.status(200).json({ success: true, ...result,
            ...(result?.rate ? { rate: paymentService.decorateRate(result.rate) } : {}) });
    } catch (error) {
        if (['ECONNABORTED', 'ETIMEDOUT', 'ECONNRESET'].includes(error.code)) {
            logger.warn('RateHawk SERP prebook timed out', { code: error.code });
            return res.status(504).json({
                success: false,
                error: 'PREBOOK_TIMEOUT',
                message: 'تعذر التحقق من السعر في الوقت المحدد. يرجى المحاولة مرة أخرى.'
            });
        }
        if (error.ratehawkError === 'rate_not_found') {
            return res.status(409).json({
                success: false,
                error: 'RATE_NOT_FOUND',
                message: 'The selected rate has expired or is no longer available.'
            });
        }
        if (error.ratehawkError === 'invalid_params') {
            return res.status(400).json({ success: false, error: 'INVALID_PREBOOK_CRITERIA', message: error.message });
        }
        if (error.ratehawkError === 'prebook_from_serp_disabled') {
            return res.status(502).json({ success: false, error: 'PREBOOK_FROM_SERP_DISABLED', message: error.message });
        }
        logger.error('SERP hotel rate prebook failed', { error: error.message });
        return res.status(502).json({ success: false, error: 'PREBOOK_UNAVAILABLE' });
    }
});

app.get('/api/payment/availability', createPaymentAvailabilityHandler({ payment: paymentService, database: mongoose.connection }));
// Rates for displaying prices in the guest's payment currency. The signed checkout
// quote converts with this same table and rounding, so shown and charged amounts agree.
app.get('/api/payment/rates', async (_req, res) => {
    try {
        const rates = await require('./services/checkoutCurrencyService').paymentRates();
        res.set('Cache-Control', 'public, max-age=120, stale-while-revalidate=180');
        return res.json({ success: true, ...rates });
    } catch {
        res.set('Cache-Control', 'no-store');
        return res.status(503).json({ success: false, error: 'payment_rates_unavailable' });
    }
});

// Newest Android build for the in-app update prompt (configured with APP_ANDROID_* variables).
app.get('/api/app/version', require('./services/appVersion').appVersionHandler());
// Ziina sends app-started payments here; the page hands the guest back to the app.
app.get('/api/payment/app-return', (req, res) => {
    const page = require('./services/appPaymentReturn').renderReturnPage(req.query);
    if (!page) return res.status(404).set('Cache-Control', 'no-store').json({ success: false, error: 'not_found' });
    return res.status(200).set(page.headers).send(page.html);
});
app.post('/api/payment/tabby/webhook', express.json({ limit: '64kb' }), require('./services/tabbyRoutes').receiveTabbyWebhook);
app.post('/api/payment/tabby/eligibility', requireUser, securityService.searchLimiter, require('./services/tabbyRoutes').tabbyEligibility);
app.post('/api/payment/ziina/recover', requireUser, securityService.searchLimiter,
    createCheckoutRecoveryHandler({ service: checkoutProcessService }));

app.post('/api/payment/quote', requireUser, securityService.searchLimiter, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
        if (!paymentService.isCheckoutReady() || mongoose.connection.readyState !== 1) return res.status(503).json({ error: 'checkout_quote_unavailable' });
        const quote = await require('./services/checkoutCurrencyService').createQuote(req.body || {}, req.auth);
        return res.json(quote);
    } catch (error) {
        const code = /^[a-z][a-z0-9_]{0,79}$/.test(error.code || '') ? error.code : 'checkout_quote_unavailable';
        return res.status(error.httpStatus === 409 ? 409 : 503).json({ success: false, error: code });
    }
});
app.post('/api/payment/ziina/intent', requireUser, securityService.bookingLimiter, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
        const result = await checkoutProcessService.createCheckout(
            req.body || {}, req.get('Idempotency-Key'), req.ip, req.auth
        );
        return res.status(200).json(result);
    } catch (error) {
        const knownCode = typeof error.code === 'string' && /^[a-z][a-z0-9_]{0,79}$/.test(error.code);
        const allowedStatuses = new Set([400, 404, 409, 429, 502, 503]);
        const status = allowedStatuses.has(error.httpStatus) ? error.httpStatus : 503;
        if (status === 429 && Number.isFinite(error.retry_after_ms)) {
            res.set('Retry-After', String(Math.max(1, Math.ceil(error.retry_after_ms / 1000))));
        }
        logger.warn('RateHawk checkout preflight unavailable', {
            error: knownCode ? error.code : 'checkout_unavailable'
        });
        return res.status(status).json({
            success: false,
            error: knownCode ? error.code : 'checkout_unavailable'
        });
    }
});
app.get('/api/payment/ziina/:reference/status', (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.set('Vary', 'Authorization');
    const token = /^Bearer ([a-f\d]{64})$/i.exec(req.get('Authorization') || '')?.[1];
    checkoutProcessService.getCheckout(req.params.reference, token).then(result => res.json(result)).catch(error => {
        const status = error.httpStatus === 503 ? 503 : 404;
        res.status(status).json({ success: false, error: status === 503 ? 'checkout_unavailable' : 'checkout_not_found' });
    });
});

app.get('/api/search/rate/:book_hash', publicSearchGuard, async (req, res) => {
    const bookHash = String(req.params.book_hash || '').trim();
    const language = req.query.language || 'en';
    if (!bookHash) {
        return res.status(400).json({ success: false, error: 'INVALID_RATE_HASH', message: 'book_hash is required.' });
    }

    try {
        const result = await ratehawkService.getRateDetailsByHash(bookHash, language);
        return res.status(200).json({ success: true, rate: result });
    } catch (error) {
        if (error.ratehawkError === 'rate_not_found') {
            return res.status(404).json({ success: false, error: 'RATE_NOT_FOUND', message: error.message });
        }
        if (error.ratehawkError === 'invalid_params') {
            return res.status(400).json({ success: false, error: 'INVALID_RATE_HASH', message: error.message });
        }
        if (error.ratehawkError === 'contract_mismatch') {
            return res.status(502).json({ success: false, error: 'CONTRACT_MISMATCH', message: error.message });
        }
        if (error.ratehawkError === 'core_search_error') {
            return res.status(502).json({ success: false, error: 'CORE_SEARCH_ERROR', message: error.message });
        }
        logger.error('Rate lookup failed', { bookHash, error: error.message });
        return res.status(502).json({ success: false, error: 'RATE_LOOKUP_UNAVAILABLE' });
    }
});

app.use('/api/v1/hotels', hotelbedsSearchRouter);

app.post('/api/v1/hotels/search', publicSearchGuard, createLegacyMixedSearchController({
    ratehawkService,
    dubailinkService,
    Hotel,
    mappingService,
    formatHotelImage,
    logger
}));

// 🏨 HP-on-selection: full rooms/rates (bookable book_hash) for a single hotel the
// user opened. SERP powers the listing; this powers the hotel details page.
app.post('/api/v1/hotels/:hotelId/rates', publicSearchGuard, async (req, res) => {
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate');
    try {
        const { hotelId } = req.params;
        const result = await ratehawkService.getHotelPricing(hotelId, req.body || {});
        if (!result.success) {
            return res.status(404).json({ success: false, error: result.error || 'not_found', message: 'تعذّر جلب أسعار الغرف لهذا الفندق.' });
        }
        return res.status(200).json({
            success: true,
            hotel: {
                hotelId: result.hotelId, hid: result.hid, name: result.name,
                image: result.image, stars: result.stars,
                latitude: result.latitude, longitude: result.longitude,
                metapolicy: result.metapolicy || [],
                metapolicy_struct: result.metapolicy_struct,
                metapolicy_extra_info: result.metapolicy_extra_info,
                room_groups: result.room_groups || [],
                staticData: result.staticData || {}
            },
            rooms: result.rooms
        });
    } catch (error) {
        if (error.ratehawkError === 'invalid_params') {
            return res.status(400).json({ success: false, error: 'INVALID_HOTELPAGE_CRITERIA', message: error.message });
        }
        logger.error('Hotel rates (HP-on-selection) failed', { error: error.message });
        return res.status(500).json({ success: false, error: 'rates_error', message: 'حدث خطأ أثناء جلب أسعار الغرف.' });
    }
});

app.post('/api/v1/hotels/recheck-and-pay', (_req, res) => {
    return res.status(410).json({ success: false, error: 'LEGACY_CHECKOUT_DISABLED', message: 'يرجى استخدام تجربة الحجز الجديدة.' });
    /*
    const { hotelId, oldPriceAED, provider, roomId } = req.body; 
    try {
        let finalValidatedPrice = oldPriceAED;
        let validatedBookHash = null;

        if (provider === 'dubailink') {
            const dlResponse = await dubailinkService.checkHotelRate(roomId); 
            if (dlResponse.response === 'EXPIRED_OR_INVALID_GROUP_ID') return res.status(400).json({ success: false, error: 'الغرفة لم تعد متاحة.' });
            if (dlResponse.response === 'RATE_CHANGED' && dlResponse.group_rooms.length > 0) {
                finalValidatedPrice = mappingService.convertToAED(dlResponse.group_rooms[0].groupPrice.amount, dlResponse.group_rooms[0].groupPrice.currency);
            }
        } else if (provider === 'ratehawk') {
            // 🔵 خطوة الـ Prebook: التحقق الحي من التوافر والسعر قبل توليد رابط الدفع
            const recheckResult = await ratehawkService.recheckHotel(req.body);
            if (!recheckResult.success) {
                // الغرفة لم تعد متاحة (sold out / rate expired)
                return res.status(400).json({ success: false, error: 'SOLD_OUT', message: 'عذراً، لم تعد هذه الغرفة متاحة. يرجى إعادة البحث واختيار غرفة أخرى.' });
            }
            finalValidatedPrice = recheckResult.finalPrice;
            validatedBookHash = recheckResult.book_hash;
        }
        
        // 🛡️ بوابة الـ 2%: ترفض أي زيادة سعر تتجاوز 2% (paymentService.validatePrice)
        const validation = await paymentService.validatePrice(oldPriceAED, finalValidatedPrice);
        if (!validation.success) return res.status(400).json(validation);

        const paymentUrl = await paymentService.createZiinaCheckout(req.body, validation.finalPrice);
        return res.status(200).json({ success: true, payment_url: paymentUrl, book_hash: validatedBookHash, validatedPriceAED: validation.finalPrice });
    } catch (error) { 
        logger.error("Recheck/Prebook failed", { error: error.message });
        res.status(500).json({ success: false, error: "فشل التحقق" }); 
    }
    */
});

app.post('/api/v1/hotels/book', requireUser, securityService.bookingLimiter, hotelbedsBookingController);

app.use('/api/owned', createOwnedBookingCancellationRouter({ BookingModel: Booking, requireUser }));
app.get('/api/owned/notifications', requireUser, require('./services/ownedNotifications').createOwnedNotificationsHandler({
    Booking, Notice: require('./models/MembershipNotice'), Checkout: require('./models/CheckoutAttempt'),
    Conversation: require('./models/SupportConversation')
}));
app.use('/api/owned', createOwnedBookingPdfRouter({
    BookingModel: Booking,
    HotelbedsContentModel: HotelbedsVerifiedHotelContent,
    hotelbedsDatabase: hotelbedsMockDatabase,
    env: process.env,
    puppeteer,
    templatePath: path.join(__dirname, 'voucher-template.html'),
    hotelbedsTemplatePath: path.join(__dirname, 'hotelbeds-voucher-template.html'),
    requireUser,
    requireAdmin,
    sanitizeText
}));

// The public legacy lookup and PDF were removed; vouchers now require a live
// user session and an owner+realm match (or an administrator session).
app.post('/api/bookings/lookup', requireUser, (_req, res) =>
    res.status(410).json({ success: false, error: 'legacy_booking_lookup_disabled' }));

app.post('/api/v1/reviews/create', requireUser, async (req, res) => {
    try {
        const { hotelName, rating, comment } = req.body || {};
        const user = await User.findById(req.auth.subject).lean();
        if (!user) return res.status(401).json({ success: false, error: 'unauthorized' });
        const newReview = new Review({ hotelName, customerName: user.name, email: user.email,
            rating: Number(rating), comment });
        await newReview.save();
        res.status(201).json({ success: true, message: 'تم الإضافة بنجاح!' });
    } catch (error) { res.status(500).json({ success: false }); }
});

// 📊 مراقبة حدود RateHawk API الحية (Rate Limits) — لفريق العمليات
app.get('/api/v1/admin/ratehawk-limits', requireAdmin, async (req, res) => {
    try {
        // Array of { endpoint, is_active, is_limited, requests_number, seconds_number }
        const limits = await ratehawkService.getApiOverview();
        return res.json({ success: true, count: limits.length, limits });
    } catch (error) {
        logger.error('RateHawk overview (rate limits) failed', { error: error.message });
        return res.status(502).json({ success: false, error: 'overview_failed', message: error.message });
    }
});

app.get('/api/v1/admin/logs/:partnerOrderId', requireAdmin, (req, res) => {
    const partnerOrderId = String(req.params.partnerOrderId || '').trim();
    if (!partnerOrderId || partnerOrderId.length > 200) {
        return res.status(400).json({ success: false, error: 'invalid_partner_order_id' });
    }

    const logs = logger.readEtgLogsForPartnerOrderId(partnerOrderId);
    return res.json({ success: true, partnerOrderId, count: logs.length, logs });
});

// ==========================================
// 🛑 مسار إلغاء الحجز (RateHawk order/cancel + تحديث قاعدة البيانات)
// ==========================================
app.use('/api/v1/bookings', createBookingRouter.createPostBookingRouter());

app.get(['/admin', '/admin.html'], (req, res) => { res.sendFile(path.join(__dirname, 'admin.html')); });
app.get('/style.css', (req, res) => { res.sendFile(path.join(__dirname, 'style.css')); });
app.get('/logo.jpg', (req, res) => { res.sendFile(path.join(__dirname, 'logo.jpg')); });
// The frontend router resolves frontend/dist/index.html and frontend/dist/assets
// from this absolute project root, falling back to the committed root site when
// a Render deployment has not produced a local frontend build.
app.use(createFrontendRouter(path.resolve(__dirname), { Hotel, privateMembership:membershipService.enabled() }));

// ==========================================
// 🚀 11. تشغيل السيرفر المدمج
// ==========================================
const PORT = process.env.PORT || 10000;

// 🚀 ابدأ سيرفر HTTP فورًا حتى لا يسقط الموقع بالكامل إذا تأخّر اتصال قاعدة البيانات.
// (سابقًا كان server.listen داخل mongoose.connect().then فيؤدي فشل الاتصال إلى توقّف الموقع كليًا.)
server.listen(PORT, '0.0.0.0', () => {
    console.log(`========================================`);
    console.log(`🚀 السيرفر المدمج يعمل على المنفذ ${PORT} مع دعم Live Chat`);
    console.log(`🌐 Multi-Supplier Engine (RateHawk + Dubai Link) is Active`);
    console.log(`🛡️  API Security Guard & Rate Limiters are Armed`);
});

// 🔗 الاتصال بقاعدة البيانات في الخلفية مع إعادة محاولة تلقائية (لا يمنع تشغيل السيرفر).
async function connectMongoWithRetry(attempt = 1) {
    try {
        await mongoose.connect(MONGO_URI);
        console.log(`✅ MongoDB Database Connected Successfully!`);
    } catch (error) {
        const delay = Math.min(30000, 2000 * attempt);
        console.error(`❌ MongoDB connection failed (attempt ${attempt}): ${error.message}. Retrying in ${delay / 1000}s...`);
        setTimeout(() => connectMongoWithRetry(attempt + 1), delay);
    }
}
mongoose.connection.on('disconnected', () => console.warn('⚠️ MongoDB disconnected.'));
mongoose.connection.on('reconnected', () => console.log('✅ MongoDB reconnected.'));
let stopBookingStatusWorker = () => {};
let stopCheckoutWorker = () => {};
let stopAffiliateBookingStatusWorker = () => {};
let stopMembershipMailer = () => {};
let stopMembershipReviewWorker = () => {};
let stopHotelSoundKeyBackfill = () => {};
mongoose.connection.once('connected', () => {
    stopBookingStatusWorker = bookingProcessService.startBookingStatusWorker();
    stopCheckoutWorker = checkoutReconciliationService.startCheckoutWorker();
    stopAffiliateBookingStatusWorker = affiliateBookingService.startStatusWorker();
    if(membershipService.enabled()){stopMembershipMailer=membershipMailer.start();stopMembershipReviewWorker=membershipReviewWorker.start();}
    if (process.env.HOTEL_SOUND_KEY_BACKFILL !== 'off') {
        stopHotelSoundKeyBackfill = require('./services/hotelSoundKeyBackfill').startHotelSoundKeyBackfill({ model: Hotel, logger });
    }
    hyperguest.syncConfiguredProperties()
        .then(result => { if (result.synced) logger.info('HyperGuest properties synced', result); })
        .catch(error => logger.warn('HyperGuest property sync failed', { error: error.code || error.message }));
    // Staging-only reviewer sign-in (see services/reviewAccount.js); does nothing unless configured.
    require('./services/reviewAccount').provisionReviewAccounts({ UserModel: User })
        .catch(error => logger.warn('Review account provisioning failed', { error: error.message }));
    if (process.env.CHECKOUT_DIAGNOSTICS !== 'off') {
        setTimeout(() => {
            require('./services/checkoutDiagnostics').reportRecentCheckouts()
                .catch(error => logger.warn('Checkout diagnostics failed', { error: error.message }));
        }, 15000).unref();
    }
    // Researched Arabic hotel names (data/hotel-arabic-names.json), then the hotels still without one.
    setTimeout(async () => {
        const names = require('./services/hotelArabicNames');
        try {
            await names.applyArabicNameCatalog({ model: Hotel, entries: require('./data/hotel-arabic-names.json'), logger });
            if (process.env.HOTEL_ARABIC_NAME_REPORT !== 'off') {
                await names.reportHotelsWithoutArabicNames({ model: Hotel });
                await names.reportHotelsWithoutArabicAddresses({ model: Hotel });
            }
        } catch (error) {
            logger.warn('Arabic hotel name catalog failed', { error: error.message });
        }
    }, 20000).unref();
});
server.once('close', () => { stopBookingStatusWorker(); stopCheckoutWorker(); stopAffiliateBookingStatusWorker(); stopMembershipMailer(); void stopMembershipReviewWorker(); stopHotelSoundKeyBackfill(); });
connectMongoWithRetry();
