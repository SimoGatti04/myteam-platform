import type { ProviderAdapter } from "./contracts/provider.js";

/** Static, deterministic adapter registry. Adapters are supplied by application composition, never loaded from the network. */
export function createProviderRegistry(adapters: readonly ProviderAdapter[]) {
  const byId = new Map<string, ProviderAdapter>();
  for (const adapter of adapters) {
    if (!adapter.id.trim()) throw new Error("provider_id_required");
    if (byId.has(adapter.id)) throw new Error(`duplicate_provider_id:${adapter.id}`);
    byId.set(adapter.id, adapter);
  }

  return {
    list(): readonly ProviderAdapter[] {
      return [...byId.values()];
    },
    resolve(providerId: string): ProviderAdapter {
      const adapter = byId.get(providerId);
      if (!adapter) throw new Error("provider_not_found");
      return adapter;
    },
  };
}
