import { isProductionLike } from './runtime-env';
// Builds the base URL used in outbound mail links. In production APP_URL
// must be set explicitly — silently falling back to localhost would send
// real recipients dead links. Outside production we fall back to the local
// dev server so local flows keep working without configuration.
export function buildAppUrl(): string {
  const appUrl = process.env.APP_URL;
  if (isProductionLike() && !appUrl) {
    throw new Error('APP_URL must be set in production to build mail links');
  }
  return appUrl ?? 'http://localhost:3000';
}
