# Integrations package

This package owns provider-neutral adapter types, provider parsing and normalization, and provider transport helpers. The API owns authorization, provider bindings, scheduled work, durable history, transactional writes and public projections.

- The active CSI source is the mobile API adapter in `src/csi/mobile/`.
- Keep network access injected and fail closed on unexpected redirects, response shapes, or source restrictions. Tests must use local fixtures or injected transports and must not contact a provider.
- Do not restore the retired CSI HTML scraper or the old preview-and-confirm import surface.
- Preserve source provenance and genuine null/absent values. Do not invent facts when the source does not publish them.
- Changes to the generic provider contract must be coordinated with the API consumer and its tests.

Run the package build, typecheck and offline tests before reporting a change complete. Follow the backend repository's `AGENTS.md` for general repository and ownership rules.
