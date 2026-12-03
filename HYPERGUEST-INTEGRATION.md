# HyperGuest integration

HyperGuest is a hotel supplier next to RateHawk and Hotelbeds. Contact: Reshma Pillai, Technical Account Manager (ticket #2168722).

## Status (3 Dec 2026)

| Part | State |
|---|---|
| API client (`services/hyperguestClient.js`) | Done. Search, static content, prebook, create, cancel and booking list. |
| Offers (`services/hyperguestOffers.js`) | Done. Board, taxes (included or payable at hotel), remarks, cancellation schedule, BAR price floor. |
| Booking (`services/hyperguestBookingService.js`) | Done. Prebook, then book with the prebook price, then settle through the booking list on a timeout. |
| Certification runner (`scripts/hyperguest-certification.js`) | Done. Runs the 12 tests and writes one masked log file per test. |
| Customer search, checkout and cancellation in the app and website | Not started. |
| Certification bookings | Blocked by HyperGuest. Prebook returns `BN.506 Invalid organization setup, missing platform agreement`. |

## Settings

| Variable | Meaning |
|---|---|
| `HYPERGUEST_API_TOKEN` | Required. Never log or commit it. |
| `HYPERGUEST_ENV` | `development` (default) or `live`. In development, prebook and booking only work for the certification property. |
| `HYPERGUEST_CERTIFICATION_PROPERTY_IDS` | Default `19912`. |
| `HYPERGUEST_PAYMENT_MODE` | `external` (default) or `credit_card`. Use `credit_card` once HyperGuest confirms the card format. |
| `HYPERGUEST_VCC_NUMBER`, `_CVV`, `_EXPIRY_MONTH`, `_EXPIRY_YEAR`, `_HOLDER_FIRST`, `_HOLDER_LAST` | Our virtual card, sent with `charge: false`. Masked in every log. |

## Run the certification tests

```
HYPERGUEST_API_TOKEN=... npm run certify:hyperguest
HYPERGUEST_API_TOKEN=... npm run certify:hyperguest -- --only 1,2
```

The logs go to `hyperguest-certification-logs/`, which git ignores: one JSON file per test and a `REPORT.md` summary. Each test uses its own dates, starting 30 days from today. Test 7 uses today's date in the hotel's time zone.

## API facts confirmed against the development API

The Hub documentation needs a browser login. These facts come from real requests and from validation errors on empty requests.

- **Authentication:** `Authorization: Bearer <token>`, and every request sends `Accept-Encoding: gzip, deflate`.
- **Search:** `GET https://search-api.hyperguest.io/2.0/?checkIn=YYYY-MM-DD&nights=N&guests=…&hotelIds=19912&customerNationality=AE&currency=USD`.
  - `guests` separates rooms with `.`. Each room is `adults-childAge,childAge`. For example, `1-8.2-1` is one room with 1 adult and a child of 8, and a second room with 2 adults and an infant of 1.
  - Each room in the result carries `searchedPax`, which says which requested room it belongs to.
- **Prebook:** `POST /2.0/booking/pre-book` with `{ search: { dates: { from, to }, pax: [{ adults, children: [ages] }], propertyId }, rooms: [{ roomId, ratePlanId, expectedPrice: { amount, currency } }] }`.
- **Create:**
  - Endpoint: `POST /2.0/booking/create` with `{ dates, propertyId, leadGuest, reference: { agency }, rooms, paymentDetails }`.
  - `leadGuest` needs a title, a name, a birth date and full contact details (address, city, country, email, phone, state, zip).
  - Each room needs `guests[]`, each with a birth date and a name. `specialRequests` is an array of strings.
  - Accepted titles are MR, MRS, MS and C. Accepted payment types are `credit_card`, which needs `details`, and `external`.
- **Cancel:** `POST /2.0/booking/cancel` with `{ bookingId }`.
- **Booking list:** `POST /2.0/booking/list` with `{}`.
- **Prices:** `net`, `sell` and `bar`. We buy at net. The customer price is the larger of net plus markup and BAR.
- **Cancellation policies:** `daysBefore`, a penalty (a percentage, a number of nights, or a fixed amount) and an optional deadline hour in hotel local time. `daysBefore: 999` means non-refundable.
- **Taxes:** `relation: "display"` means the tax is not in the price and is paid at the hotel. `included` means it is in the price.

## Open questions for HyperGuest

1. **Organisation setup:** fix `BN.506 missing platform agreement` on our organisation.
2. **Card format:** the exact `credit_card` details format for our VCC, and a test card for property 19912.
3. **Prebook response:** the format of a successful response, which is needed to read changed prices and policies.
4. **Booking list filters:** filters by date or agency reference. Today we send `{}` and look for our reference in the results.
5. **Cancel options:** whether cancel accepts a simulation flag or a reason.
6. **Static content:** how often to refresh `hotels.json` for the live token. Photos and facilities come from `<id>/property-static.json`.
