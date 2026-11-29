# Native beta architecture

- Keep Capacitor on one exact version across core, CLI and platforms, with CLI development-only, so native templates and runtime remain compatible.
- Native beta packaging uses a separate ignored `.local` asset directory and explicitly verified Test backend variables; separately flagged network-free packages distinguish non-distributable compile fixtures from functional offline reader betas using the shared chapter renderer and offline storage, while ordinary Test sync rejects both to prevent accidental Live routing.
- Native artifact automation is manual-only and produces debug Android and unsigned iOS simulator artifacts; normal web release automation remains independent.
- Keep paragraph-anchor utilities network-free and shared between the connected resume engine and offline reader so native reading cannot initialize auth or background cloud sync.
