# Contributing to Arnold

Arnold is designed to stay small, fast, self-hostable on Cloudflare Workers + D1 free plans, and easy to audit.

## Local development

```sh
npm install
npm run keygen          # generates .dev.vars
npm run check           # TypeScript typecheck
npm test                # runs real Worker + local D1 + JS & Go client tests
npm run dev             # local Wrangler dev server
```

## Guidelines

- Keep runtime dependencies minimal and compatible with Cloudflare Workers (`nodejs_compat`).
- Never require paid Cloudflare add-ons (Durable Objects, paid KV/Queues) for core functionality.
- All schema changes must be additive SQL migrations under `migrations/`.
- Add tests under `test/` for new endpoints and behavior.
- Anything that puts a machine on a license must go through `takeSeat` in `src/index.ts`, so every seat limit applies.
- Add a line to `## Unreleased` in `CHANGELOG.md` for anything a user would notice.

## Releasing

Versions follow [Semantic Versioning](https://semver.org): a fix is `2.1.1`, a new feature is `2.2.0`, and anything that breaks an app or a setup is `3.0.0`. Features marked experimental can change in any release.

```sh
npm run release -- 2.2.0      # moves "Unreleased" to 2.2.0, sets the version, commits and tags
git push origin main v2.2.0   # GitHub then publishes the release with those notes
```
