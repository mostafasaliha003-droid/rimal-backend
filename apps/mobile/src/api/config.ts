import type { AppEnvironment } from '../types';
import { ApiError } from './errors';

export function resolveEnvironment(value: unknown): AppEnvironment {
  if (value === undefined || value === null || value === '' || value === 'staging') return 'staging';
  if (value === 'production') return 'production';
  throw new ApiError('configuration', 'invalid_app_environment');
}
// This is an environment name, never a caller-provided backend URL or API key.
export const APP_ENV = resolveEnvironment(process.env.EXPO_PUBLIC_API_ENV);
// Financial dispatch needs a separately validated release decision. Read-only
// quotes and recovery remain available when the server reports the right mode.
export const NATIVE_CHECKOUT_ENABLED = process.env.EXPO_PUBLIC_NATIVE_CHECKOUT_ENABLED === 'true';
/** Tabby's "pay over time" promotion on the welcome screen: off until Tabby approves the merchant account. */
export const TABBY_PROMO_ENABLED = process.env.EXPO_PUBLIC_TABBY_PROMO === 'true';
// Must match `scheme` in app.config.ts. Ziina returns app-started payments to it.
export function appScheme(environment: AppEnvironment): 'mkhadda' | 'mkhadda-preview' {
  return resolveEnvironment(environment) === 'production' ? 'mkhadda' : 'mkhadda-preview';
}
export function paymentReturnUrl(environment: AppEnvironment): string {
  return `${appScheme(environment)}://checkout`;
}
export function endpoints(environment: AppEnvironment) {
  const env = resolveEnvironment(environment);
  return env === 'production'
    ? { api: 'https://rimal-api.onrender.com/api', website: 'https://pillowstays.app' }
    : { api: 'https://rimal-api-staging.onrender.com/api', website: 'https://rimal-api-staging.onrender.com' };
}
