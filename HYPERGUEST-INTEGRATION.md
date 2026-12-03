# HyperGuest integration

HyperGuest is a hotel supplier next to RateHawk and Hotelbeds. Contact: Reshma Pillai, Technical Account Manager (ticket #2168722).

## Status (3 Dec 2026)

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
| Certification bookings | Blocked by HyperGuest. Pre-book returns `BN.506 Invalid organization setup, missing platform agreement`. |

## Settings

| Variable | Meaning |
|---|---|
| `HYPERGUEST_API_TOKEN` | Required. Never log or commit it. |
| `HYPERGUEST_ENABLED` | `true` shows HyperGuest hotels and rates to guests. Off by default. |
| `HYPERGUEST_BOOKING_ENABLED` | `true` lets guests pay for and cancel HyperGuest rooms. Off by default. |
| `HYPERGUEST_ENV` | `development` (default) or `live`. In development, pre-book and booking only work for the certification property. |
| `HYPERGUEST_CERTIFICATION_PROPERTY_IDS` | Default `19912`. In development these are also the hotels kept in our catalogue. |
| `HYPERGUEST_PROPERTY_IDS` | Live only: the hotels to keep in our catalogue until the full `hotels.json` import exists. |
| `HYPERGUEST_PAYMENT_MODE` | `credit_card` (default; our VCC with `charge: false`) or `external`. |
| `HYPERGUEST_VCC_NUMBER`, `_CVV`, `_EXPIRY_MONTH`, `_EXPIRY_YEAR`, `_HOLDER_FIRST`, `_HOLDER_LAST` | Our virtual card. Masked in every log. Waiting for HyperGuest's test card. |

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
3. **Price.** The guest pays our usual markup on HyperGuest's net price, and never less than BAR (`customer_price_floor`, applied in `paymentService.customerPrice`).
4. **Prebook.** We prebook again at HyperGuest with pre-book 2.1. If the price comes back lower, the guest still pays the price they were shown and we book at the lower price. If it comes back higher, or the room is no longer available, the guest sees "rate no longer available".
5. **Checkout.** Checkout reads the signed context and checks it against the room, dates and guests the guest chose. It then stores what booking needs, including our agency reference `PS-HG-YYYYMMDD-XXXXXXXX`. The guest pays with Ziina or Tabby, as for RateHawk.
6. **Booking after payment.** The booking step prebooks and creates the booking in the background, under a 10-minute lock, so a slow create doesn't hold up other checkouts.
   - **Confirmed:** we store a Booking record with the supplier reference `HG-<bookingId>` and send our confirmation email, including the hotel remarks.
   - **Definitely failed** (prebook refused, or create returned a 4xx): the guest is refunded in full.
   - **Unknown** (timeout, 5xx or a crash): the booking stays pending and we look it up in HyperGuest's booking list by our agency reference. If it still isn't there after 30 minutes, staff are asked to check. It's never refunded automatically, so a room is never confirmed at HyperGuest but failed here.
7. **Cancellation.** The guest sees the penalty from the policy snapshot taken at booking, on a net basis exactly as for RateHawk. When the guest confirms:
   - we ask HyperGuest for a cancel simulation first, and stop if HyperGuest would charge more than the guest accepted;
   - we then cancel with a reason;
   - if the answer is lost, the cancellation stays pending and is settled from the booking list;
   - the refund follows the existing Ziina or Tabby refund flow.

HyperGuest has no modification call, so a change is a cancellation plus a new booking. The app's change flow already works that way.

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
- **Create:** `POST /2.0/booking/create` with `{ dates, propertyId, leadGuest, reference: { agency }, rooms: [{ roomId, ratePlanId, expectedPrice, guests, specialRequests }], paymentDetails: { type: "credit_card", details: { number, cvv, expiry: { month, year }, name: { first, last } }, charge: false } }`.
- **Cancel:** `POST /2.0/booking/cancel` with `{ bookingId, reason, simulation }`. The reason is required and limited to 256 characters; send "N/A" if there is none.
- **Booking list:** `POST /2.0/booking/list` with `{ agencyReference, clientEmail, dates: { startDate, endDate, createdFrom, createdTo }, page, limit }`. At most 100 bookings come back per page.
- **Cancellation policies:** `daysBefore`, a penalty (`percent`, `nights` or `currency`) and a deadline hour in hotel local time. `daysBefore: 999` means non-refundable.
- **Meta:** if `meta` is sent in search, the same keys and values must be sent in pre-book and book. We don't send `meta`.

## Open questions for HyperGuest

1. **Organisation setup:** fix `BN.506 missing platform agreement` on our organisation. The owner asked on 3 Dec.
2. **Test card:** a test card for property 19912. The owner asked on 3 Dec.
3. **Fields not yet seen in a real answer:** these are coded defensively and will be confirmed on the first successful run:
   - the `priceChange` object;
   - the penalty field in a cancel simulation;
   - booking status values in the list;
   - whether pre-book uses `search.nationality` and `search.currency`. Unknown fields pass validation, so the API can't tell us.
4. **Lead guest:** we send the guest's name, email and phone, with our Dubai office as the postal address, because we don't collect a home address. Adult birth dates are placeholders. Is that acceptable?
5. **Static content:** how often to refresh `hotels.json` for the live token. The full catalogue import is not built yet.
