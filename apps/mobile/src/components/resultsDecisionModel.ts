import type { HotelSummary, Money, SearchCriteria } from '../types';

export type ResultSort = 'recommended' | 'lowPrice' | 'highPrice' | 'stars';
/** freeCancel keeps hotels where free cancellation is offered (at the shown price or another rate). */
export interface ResultFilters { name: string; maxBudget: string; stars: number[]; sort: ResultSort; freeCancel: boolean }
export const emptyResultFilters = (): ResultFilters => ({ name: '', maxBudget: '', stars: [], sort: 'recommended', freeCancel: false });
export const offersFreeCancellation = (hotel: HotelSummary) => hotel.freeCancellation === 'lowest' || hotel.freeCancellation === 'available';
export const copyResultFilters = (value: ResultFilters): ResultFilters => ({ ...value, stars: [...value.stars] });

function decimal(value: unknown): string | null {
  if (typeof value !== 'string' || !/^\d+(?:\.\d+)?$/.test(value)) return null;
  const [integer, fraction = ''] = value.split('.');
  const tail = fraction.replace(/0+$/, '');
  return `${integer.replace(/^0+(?=\d)/, '')}${tail ? `.${tail}` : ''}`;
}
export function compareDecimalAmounts(left: string, right: string): number {
  const a = decimal(left), b = decimal(right);
  if (a === null || b === null) throw new Error('invalid_decimal');
  const [aw, af = ''] = a.split('.'), [bw, bf = ''] = b.split('.');
  if (aw.length !== bw.length) return aw.length < bw.length ? -1 : 1;
  if (aw !== bw) return aw < bw ? -1 : 1;
  const length = Math.max(af.length, bf.length), ap = af.padEnd(length, '0'), bp = bf.padEnd(length, '0');
  return ap === bp ? 0 : ap < bp ? -1 : 1;
}
export function priceInCurrency(price: Money | null | undefined, currency: string): Money | null {
  return price && /^[A-Z]{3}$/.test(currency) && price.currency === currency && typeof price.amount === 'string'
    && price.amount.length <= 128 && Number.isFinite(Number(price.amount)) && decimal(price.amount) !== null ? price : null;
}
export function parseStayBudget(input: string): { valid: boolean; amount: string | null } {
  const value = input.trim().replace(/[\u0660-\u0669\u06f0-\u06f9]/g, digit => {
    const code = digit.charCodeAt(0); return String(code - (code >= 0x06f0 ? 0x06f0 : 0x0660));
  }).replace(/\u066b/g, '.').replace(/\u066c/g, ',');
  if (!value) return { valid: true, amount: null };
  if (!/^(?:\d{1,12}|\d{1,3}(?:,\d{3}){1,3})(?:\.\d{1,6})?$/.test(value)) return { valid: false, amount: null };
  const amount = decimal(value.replace(/,/g, ''));
  return amount !== null && amount !== '0' ? { valid: true, amount } : { valid: false, amount: null };
}
const searchable = (value: string) => value.normalize('NFKD').replace(/\p{M}/gu, '').toLocaleLowerCase().trim();
export const starFacet = (hotel: HotelSummary) => Number.isInteger(hotel.stars) && Number(hotel.stars) >= 1 && Number(hotel.stars) <= 5 ? Number(hotel.stars) : 0;
export function suggestedStayBudgets(hotels: readonly HotelSummary[], name: string, stars: readonly number[], currency: string): string[] {
  const query = searchable(name);
  const amounts = hotels.flatMap(hotel => {
    if ((query && !searchable(hotel.name).includes(query)) || (stars.length && !stars.includes(starFacet(hotel)))) return [];
    const price = priceInCurrency(hotel.price, currency);
    if (!price) return [];
    const budget = parseStayBudget(decimal(price.amount) || '');
    return budget.amount ? [budget.amount] : [];
  }).sort(compareDecimalAmounts);
  if (amounts.length < 2) return [];
  const ceiling = amounts[amounts.length - 1];
  const candidates = [.25, .5, .75].map(share => amounts[Math.ceil(amounts.length * share) - 1]);
  return [...new Set(candidates)].filter(amount => amount !== ceiling);
}
export function activeResultFilters(filters: ResultFilters): number {
  return Number(Boolean(filters.name.trim())) + Number(Boolean(filters.maxBudget.trim())) + Number(filters.stars.length > 0) + Number(Boolean(filters.freeCancel));
}
/** 0: photo and stars · 1: photo · 2: stars only · 3: neither. */
export function recommendedTier(hotel: HotelSummary): number {
  const photo = [hotel.imageUrl, ...(hotel.images || [])].some(uri => typeof uri === 'string' && uri.length > 0);
  return (photo ? 0 : 2) + (starFacet(hotel) > 0 ? 0 : 1);
}
export function decideResults(hotels: readonly HotelSummary[], filters: ResultFilters, currency: string) {
  const budget = parseStayBudget(filters.maxBudget), query = searchable(filters.name);
  const selected = new Set(filters.stars.filter(value => Number.isInteger(value) && value >= 0 && value <= 5));
  const matchesName = (hotel: HotelSummary) => !query || searchable(hotel.name).includes(query);
  const nameAndBudget = hotels.filter(hotel => {
    if (!budget.valid || !matchesName(hotel)) return false;
    const price = priceInCurrency(hotel.price, currency);
    return budget.amount === null || price !== null && compareDecimalAmounts(price.amount, budget.amount) <= 0;
  });
  const facetCounts = [0, 0, 0, 0, 0, 0];
  nameAndBudget.forEach(hotel => { facetCounts[starFacet(hotel)]++; });
  const starMatched = nameAndBudget.filter(hotel => !selected.size || selected.has(starFacet(hotel)));
  const freeCancelCount = starMatched.filter(offersFreeCancellation).length;
  const ranked = nameAndBudget.map((hotel, index) => ({ hotel, index }))
    .filter(({ hotel }) => (!selected.size || selected.has(starFacet(hotel))) && (!filters.freeCancel || offersFreeCancellation(hotel)));
  // Recommended: stays with a photo first, then those with a star class; otherwise the supplier's order.
  // A list that opens on blank tiles reads as an empty catalogue even when every price is real.
  if (filters.sort === 'recommended') ranked.sort((left, right) => recommendedTier(left.hotel) - recommendedTier(right.hotel) || left.index - right.index);
  // Highest rating first; hotels without a supplied rating last; ties keep the supplier's order.
  else if (filters.sort === 'stars') ranked.sort((left, right) => (starFacet(right.hotel) - starFacet(left.hotel)) || left.index - right.index);
  else ranked.sort((left, right) => {
    const a = priceInCurrency(left.hotel.price, currency), b = priceInCurrency(right.hotel.price, currency);
    if (!a || !b) return a ? -1 : b ? 1 : left.index - right.index;
    const order = compareDecimalAmounts(a.amount, b.amount);
    return (filters.sort === 'highPrice' ? -order : order) || left.index - right.index;
  });
  return { hotels: ranked.map(item => item.hotel), facetCounts, budget, freeCancelCount,
    unknownPriceCount: hotels.filter(hotel => matchesName(hotel) && (!selected.size || selected.has(starFacet(hotel))) && !priceInCurrency(hotel.price, currency)).length };
}
export function stayNights(criteria: Pick<SearchCriteria, 'checkin' | 'checkout'> | null): number | null {
  const day = (value: string) => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
    const time = Date.parse(`${value}T00:00:00Z`);
    return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value ? time : null;
  };
  if (!criteria) return null;
  const start = day(criteria.checkin), end = day(criteria.checkout);
  return start !== null && end !== null && end > start ? (end - start) / 86400000 : null;
}
export function resultContextKey(plan: string | undefined, language: string, status: string, revision: number): string {
  return JSON.stringify([plan ?? null, language, status, revision]);
}
export interface ResultSnapshot { context: string; hotels: HotelSummary[]; pending: boolean; error: unknown }
export function beginResultRefresh(previous: ResultSnapshot, context: string): ResultSnapshot {
  return { context, hotels: previous.context === context ? previous.hotels : [], pending: true, error: null };
}

export type TopPickKind = 'value' | 'rated' | 'lowest';
export interface TopPick { kind: TopPickKind; hotel: HotelSummary }
/**
 * "Top picks" from the listed hotels only, never invented offers: best value (the lowest price
 * among hotels guests rate 8+), the top rated, and the lowest price. Each hotel appears once;
 * fewer than two distinct picks is not worth a section.
 */
export function topPicks(hotels: readonly HotelSummary[], currency: string,
  ratings: ReadonlyMap<number, { score: number; count: number } | null | undefined>, minRatings = 3): TopPick[] {
  const priced = hotels.map(hotel => ({ hotel, price: priceInCurrency(hotel.price, currency) }))
    .filter((item): item is { hotel: HotelSummary; price: Money } => item.price !== null);
  const byPrice = (a: { price: Money }, b: { price: Money }) => compareDecimalAmounts(a.price.amount, b.price.amount);
  const rated = priced.map(item => ({ ...item, rating: ratings.get(item.hotel.hid) }))
    .filter((item): item is typeof item & { rating: { score: number; count: number } } => Boolean(item.rating && item.rating.count >= minRatings));
  const picks: TopPick[] = [], used = new Set<number>();
  const add = (kind: TopPickKind, hotel: HotelSummary | undefined) => { if (hotel && !used.has(hotel.hid)) { used.add(hotel.hid); picks.push({ kind, hotel }); } };
  add('value', [...rated].filter(item => item.rating.score >= 8).sort(byPrice)[0]?.hotel);
  add('rated', [...rated].sort((a, b) => (b.rating.score - a.rating.score) || byPrice(a, b))[0]?.hotel);
  add('lowest', [...priced].sort(byPrice)[0]?.hotel);
  return picks.length >= 2 ? picks : [];
}
