# HyperGuest integration

HyperGuest is a hotel supplier next to RateHawk and Hotelbeds. Contact: Reshma Pillai, Technical Account Manager (ticket #2168722).

## Status (3 Dec 2026, updated after the certification run)

| Part | State |
|---|---|
| API client (`services/hyperguestClient.js`) | Done. Search 2.0, pre-book 2.1, booking create, cancel (reason and simulation), booking list (filters), static content. |
| Offers (`services/hyperguestOffers.js`) | Done. Board, taxes and fees (included or payable at the hotel), remarks, cancellation schedule, BAR floor, searched-currency amounts. |
| Booking (`services/hyperguestBookingService.js`) | Done. Pre-book, then book at the pre-book price, then settle through the booking list on a timeout. Pays with our VCC, `charge: false`. |
| Hotels in our catalogue (`services/hyperguestCatalog.js`) | Done. Property content is stored as RateHawk-shaped hotel content: photos, facilities, times, descriptions, room photos. |
| Rates in the customer endpoints (`services/hyperguestRates.js`, `services/hyperguestCustomerService.js`) | Done. Hotel page, search by hotel IDs, destination search, name suggestions, prebook. |
| Checkout, booking after payment, confirmation email | Done (`checkoutProcessService`, `hyperguestCheckoutBooking`, `checkoutReconciliationService`). |
| Guest cancellation and refund | Done (`postBookingService`, owned cancellation routes). |
| Website and app | Done. Hotel remarks are shown in the room terms, at checkout and in the trip details. The app accepts HyperGuest's photo host. |
| Certification bookings | All 12 pass on the development API (3 Dec 2026), paid with the public Visa test number and `charge: false`. HyperGuest fixed BN.506 after registering us as a CUG. |

## Settings

| Variable | Meaning |
|---|---|
| `HYPERGUEST_API_TOKEN` | Required. Never log or commit it. |
| `HYPERGUEST_ENABLED` | `true` shows HyperGuest hotels and rates to signed-in members. Off by default. Also needs `PRIVATE_MEMBERSHIP_ENABLED=true`: every search, hotel page and prebook endpoint is behind the membership sign-in gate, and HyperGuest stays off without it, so no HyperGuest price can be fetched signed out (CUG). |
| `HYPERGUEST_BOOKING_ENABLED` | `true` lets guests pay for and cancel HyperGuest rooms. Off by default. |
| `HYPERGUEST_ENV` | `development` (default) or `live`. In development, pre-book and booking only work for the certification property. |
| `HYPERGUEST_CERTIFICATION_PROPERTY_IDS` | Default `19912`. In development these are also the hotels kept in our catalogue. |
| `HYPERGUEST_PROPERTY_IDS` | Live only: the hotels to keep in our catalogue until the full `hotels.json` import exists. |
| `HYPERGUEST_ENFORCE_BAR` | `true` makes BAR the lowest price a guest can pay. Off by default, because we are registered with HyperGuest as a CUG (closed user group) and members may get prices below BAR. |
| `HYPERGUEST_PAYMENT_MODE` | `credit_card` (default; our VCC with `charge: false`) or `external`. |
| `HYPERGUEST_VCC_NUMBER`, `_CVV`, `_EXPIRY_MONTH`, `_EXPIRY_YEAR`, `_HOLDER_FIRST`, `_HOLDER_LAST` | Our virtual card. Masked in every log. The development API accepted the public Visa test number 4111 1111 1111 1111. |

Checkout also needs the existing payment settings (`PAYMENT_BOOKING_ENCRYPTION_KEY`, Ziina or Tabby), exactly as for RateHawk.

## How a guest books a HyperGuest room

1. **Finding the hotel.** HyperGuest hotels get their own hotel IDs: 9 000 000 000 plus the HyperGuest property ID, so 19912 becomes 9000019912. This range never collides with RateHawk hotel IDs. A guest finds a HyperGuest hotel by typing its name, which comes up through the local hotel suggestions. It also appears in a destination search when it lies within 40 km of that RateHawk city region.
2. **Hotel page.** HyperGuest's content is shown through the same screens as RateHawk's. Each room comes back as a rate in the RateHawk shape, with its book hash starting `h-hg1-`, and carries:
   - the price in the guest's currency, using HyperGuest's own conversion;
   - the meal;
   - taxes and fees, marked as included or payable at the hotel;
   - the cancellation schedule, converted from hotel local time to UTC;
   - the hotel's remarks;
   - room photos.

   The rooms, rate plans, HyperGuest prices and guests HyperGuest needs travel in a signed `offer_context`. That context is valid for 15 minutes and tied to the HyperGuest token, so the browser can't change it.
3. **Price.** The guest pays our usual markup on HyperGuest's net price. As a CUG member we may sell below BAR, so BAR is a floor only when `HYPERGUEST_ENFORCE_BAR=true` (`customer_price_floor`, applied in `paymentService.customerPrice`).
4. **Prebook.** We prebook again at HyperGuest with pre-book 2.1. If the room is no longer available, the guest sees "rate no longer available". A `priceChange` object is honoured if one comes, but the development API never sent one (see the API facts below); create does the strict price check.
5. **Checkout.** Checkout reads the signed context and checks it against the room, dates and guests the guest chose. It then stores what booking needs, including our agency reference `PS-HG-YYYYMMDD-XXXXXXXX`. The guest pays with Ziina or Tabby, as for RateHawk.
6. **Booking after payment.** The booking step prebooks and creates the booking in the background, under a 10-minute lock, so a slow create doesn't hold up other checkouts.
   - **Confirmed:** we store a Booking record with the supplier reference `HG-<bookingId>` and send our confirmation email, including the hotel remarks.
   - **Price check at create:** if HyperGuest answers BN.402 with a lower real rate, we book once more at that rate and the guest keeps the price they paid. A higher real rate is a definite failure.
   - **Definitely failed** (prebook refused, a higher rate, or another 4xx from create): the guest is refunded in full.
   - **Unknown** (timeout, 5xx or a crash): the booking stays pending and we look it up in HyperGuest's booking list by our agency reference. If it still isn't there after 30 minutes, staff are asked to check. It's never refunded automatically, so a room is never confirmed at HyperGuest but failed here.
7. **Cancellation.** The guest sees the penalty from the policy snapshot taken at booking, on a net basis exactly as for RateHawk. When the guest confirms:
   - we ask HyperGuest for a cancel simulation first, and stop if HyperGuest would charge more than the guest accepted;
   - we then cancel with a reason;
   - if the answer is lost, the cancellation stays pending and is settled from the booking list;
   - the refund follows the existing Ziina or Tabby refund flow.

HyperGuest has no modification call, so a change is a cancellation plus a new booking. The app's change flow already works that way.

## Reviewer sign-in (staging)

Staging provisions approved reviewer accounts at start-up from `REVIEW_ACCOUNT_EMAIL` / `_PASSWORD_HASH` (bcrypt) / `_NAME`, and numbered slots `REVIEW_ACCOUNT_2_*` to `REVIEW_ACCOUNT_5_*`, only while Ziina is in test mode (`services/reviewAccount.js`). Slot 1 is Tabby's; HyperGuest's reviewer is slot 2.

## Run the certification tests

```
HYPERGUEST_API_TOKEN=... npm run certify:hyperguest
HYPERGUEST_API_TOKEN=... npm run certify:hyperguest -- --only 1,2
```

The logs go to `hyperguest-certification-logs/`, which git ignores: one JSON file per test and a `REPORT.md` summary. Booking tests need the VCC variables, or the test card once HyperGuest sends it.

## Run the unit tests

```
npm run test:hyperguest
```

## API facts confirmed against the development API and the Hub documentation

- **Authentication:** `Authorization: Bearer <token>`, and every request sends `Accept-Encoding: gzip, deflate`.
- **Search:** `GET https://search-api.hyperguest.io/2.0/?checkIn&nights&guests&hotelIds&customerNationality&currency`.
  - `guests` separates rooms with `.`. Each room is `adults-childAge,childAge`.
  - Prices are in the hotel's currency, which is what HyperGuest bills us. Each amount also comes with `searchCurrency`, the same amount converted into the searched currency.
  - Fees sit beside the taxes, in `prices.fees`.
- **Pre-book 2.1:** `POST /2.1/booking/pre-book` with `{ search: { dates, propertyId, nationality, currency }, rooms: [{ roomId, ratePlanId, pax: { adults, children }, expectedPrice }] }`. Version 2.1 rejects `search.pax`.
- **Pre-book in practice (development API, 3 Dec 2026):** pre-book succeeded whatever `expectedPrice` we sent, echoed it in `payment.chargeAmount` and `paymentOptions`, and never returned `priceChange`. `rooms[].prices.net.price` is not binding either: a package rate pre-booked at 79.20 was created at the searched 75.24. Pre-book does use `search.nationality` (a Japan search pre-booked at the Japan price).
- **Create:** `POST /2.0/booking/create` with `{ dates, propertyId, leadGuest, reference: { agency }, rooms: [{ roomId, ratePlanId, expectedPrice, guests, specialRequests }], paymentDetails: { type: "credit_card", details: { number, cvv, expiry: { month, year }, name: { first, last } }, charge: false } }`.
  - **Nationality comes from `leadGuest.contact.country`.** No nationality field changes the price (tried top-level `nationality`, `customerNationality`, `leadGuest.nationality`, guest `nationality`, `contact.nationality` and a `search` object). With country AE a Japan rate is booked at the AE price. So we send the searched nationality as the contact country and keep our office as the street address.
  - **Price check:** a wrong `expectedPrice` is refused with `BN.402`, and `errorDetails` is one sentence naming the real rate: `Expected price sent on booking request (92.94 USD) does not match booking rate: 114.94 USD [Room: 31447, RatePlan: 865906]`.
  - The answer has `content.status` (`Confirmed`), `bookingId`, `reference.agency` and `payment.chargeAmount`.
  - There is no create 2.1 (`BN.404`).
- **Cancel:** `POST /2.0/booking/cancel` with `{ bookingId, reason, simulation }`. The reason is required and limited to 256 characters; send "N/A" if there is none.
  - The penalty is `content.payment.chargeAmount { price, currency }`: what HyperGuest charges us after the cancellation, 0 inside free cancellation (71.82 on a non-refundable booking).
  - A simulation answers `status: "Cancelled"` with `cancelSimulation: true` and the same `payment.chargeAmount`; the booking stays confirmed. We trust a simulation only when that flag is there.
  - The development API accepted the cancellation of a non-refundable booking and charged the full penalty.
- **Booking list:** `POST /2.0/booking/list` with `{ agencyReference, clientEmail, dates: { startDate, endDate, createdFrom, createdTo }, page, limit }`. At most 100 bookings come back per page, in `content.bookings[]`, each with `bookingId`, `status` (`Confirmed` or `Cancelled` seen so far) and `reference.agency`.
- **Cancellation policies:** `daysBefore`, a penalty (`percent`, `nights` or `currency`) and a deadline hour in hotel local time. `daysBefore: 999` means non-refundable.
- **Meta:** if `meta` is sent in search, the same keys and values must be sent in pre-book and book. We don't send `meta`.

## Open questions for HyperGuest

1. **Test card:** the development API accepted the public Visa test number. Is that acceptable for the certification bookings, or should we rerun with a card from HyperGuest?
2. **Pre-book price behaviour:** the Hub says a higher price fails the pre-book and a lower one returns `priceChange`. On the development API pre-book accepted any `expectedPrice` and never returned `priceChange`. Is that the development property only, and which field is the binding price?
3. **Nationality:** create prices by `leadGuest.contact.country`. Is there a field for the guest's nationality, so the contact address can be our office with country AE?
4. **Lead guest:** we send the guest's name, email and phone, with our Dubai office as the street address and the guest's nationality as the country. Adult birth dates are placeholders. Is that acceptable?
5. **Booking statuses:** only `Confirmed` and `Cancelled` seen. What other values can the list return (pending, on request, failed)?
6. **CUG:** what HyperGuest requires of a CUG (for example, below-BAR prices shown only to signed-in members).
7. **Static content:** how often to refresh `hotels.json` for the live token. The full catalogue import is not built yet.
