# Native beta preparation

- [x] Inspect identity, auth, native targets and tooling.
- [x] Pin Capacitor and secure the local-asset configuration.
- [x] Add manual unsigned beta build automation and isolation checks.
- [x] Verify clean dependency installation, configuration, tests, workflow and preview build; document results.
- [x] Generate both native targets using approved reversible beta ID and verify explicit offline-fixture sync.
- [x] Build and inspect actual Android debug fixture APK using temporary tooling; verify native unit test and device-test compilation.
- [x] Check authorized accessible Test settings; add clearly separated offline-fixture and real-Test workflow modes.
- [ ] Build iOS simulator artifact — needs external macOS/Xcode 26 runner or local Mac; manual workflow is ready but not dispatched.
- [x] Build and exercise functional offline reader Android beta with original bundled chapters and saved-place reopening; sync identical reader assets into iOS.
- [ ] Connected Test beta — blocked by independently verified staging configuration; offline reader requires no account.
- [ ] Native device acceptance — no emulator/device or hardware acceleration available in this sandbox; connected auth acceptance additionally requires verified Test accounts and native email-return qualification.