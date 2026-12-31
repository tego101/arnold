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
