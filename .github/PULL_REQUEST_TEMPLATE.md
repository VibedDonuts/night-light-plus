## Summary
-

## Target Branch
- [ ] `dev` (features, fixes, refactors)
- [ ] `main` (release promotion from `dev`)

## Checklist
- [ ] `bash -n install.sh` passes (if `install.sh` changed)
- [ ] `metadata.json` and `settings-schema.json` pass JSON validation
- [ ] `msgfmt --check` passes for all `po/*.po` files (if translations changed)
- [ ] `TZ=Europe/Rome cjs tests/run_tests.js` (or `gjs tests/run_tests.js`) passes
- [ ] No compiled `.mo` files, personal paths, local audit reports, or unrelated files included
- [ ] User-facing strings are wrapped in `_()` (English)
