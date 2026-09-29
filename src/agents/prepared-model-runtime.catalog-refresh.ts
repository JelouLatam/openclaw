// The shared catalog worker cannot keep up with short provider TTLs across many agents.
export const MIN_PROVIDER_CATALOG_REFRESH_INTERVAL_MS = 15 * 60_000;
// Agents built together at startup should not renew their catalogs together.
export const PROVIDER_CATALOG_REFRESH_SPREAD_MS = 15 * 60_000;

/** Floors a provider's catalog expiry and spreads it so agents do not refresh together. */
export function resolveProviderCatalogRefreshExpiry(
  providerExpiresAt: number | undefined,
): number | undefined {
  return providerExpiresAt === undefined
    ? undefined
    : Math.max(
        providerExpiresAt,
        Date.now() +
          MIN_PROVIDER_CATALOG_REFRESH_INTERVAL_MS +
          Math.floor(Math.random() * PROVIDER_CATALOG_REFRESH_SPREAD_MS),
      );
}
