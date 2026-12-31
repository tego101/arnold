import { version } from "../package.json";
export function openApiSpec(origin: string, name = "Arnold") {
  return {
    openapi: "3.1.0",
    info: {
      title: `${name} License Server API`,
      version,
      description:
        "Open-source software licensing server on Cloudflare Workers + D1. Supports node-locked, floating leases, self-serve trials, offline .lic files, feature tiers, perpetual fallback, metered usage quotas, and release gating.",
      license: { name: "MIT" },
    },
    servers: [{ url: origin }],
    paths: {
      "/v1/public-key": {
        get: {
          summary: "Get active Ed25519 public key and JWKS",
          responses: { "200": { description: "Active JWK with kid and keys array" } },
        },
      },
      "/.well-known/jwks.json": {
        get: {
          summary: "Standard JWKS endpoint for Ed25519 key rotation",
          responses: { "200": { description: "JSON Web Key Set" } },
        },
      },
      "/v1/activate": {
        post: {
          summary: "Activate a machine and issue a signed Ed25519 JWT",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["key", "product", "machine_id"],
                  properties: {
                    key: { type: "string" },
                    product: { type: "string" },
                    machine_id: { type: "string" },
                    name: { type: "string" },
                  },
                },
              },
            },
          },
          responses: {
            "200": { description: "Signed license token and entitlements" },
            "403": { description: "License suspended, expired, or unpaid" },
            "404": { description: "Invalid key or product" },
            "409": { description: "Machine limit reached" },
            "429": { description: "Rate limited" },
          },
        },
      },
      "/v1/refresh": {
        post: {
          summary: "Refresh token / renew floating lease (alias: /v1/heartbeat)",
          responses: { "200": { description: "Fresh signed JWT" } },
        },
      },
      "/v1/deactivate": {
        post: {
          summary: "Deactivate a machine / release floating seat (alias: /v1/release)",
          responses: { "200": { description: "Seat freed" }, "409": { description: "The machine has an offline license file that still works" } },
        },
      },
      "/v1/trial": {
        post: {
          summary: "Start or resume a machine-bound self-serve trial",
          responses: {
            "201": { description: "New trial key and token" },
            "200": { description: "Existing active trial resumed" },
            "403": { description: "Trials disabled for this product" },
            "409": { description: "Trial already used on this machine" },
          },
        },
      },
      "/v1/usage": {
        post: {
          summary: "Record or check metered usage against a license quota",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["key", "product", "metric"],
                  properties: {
                    key: { type: "string" },
                    product: { type: "string" },
                    metric: { type: "string" },
                    amount: { type: "integer", minimum: 0, default: 1 },
                    check_only: { type: "boolean", default: false },
                  },
                },
              },
            },
          },
          responses: {
            "200": { description: "Updated usage and remaining quota" },
            "429": { description: "Quota exceeded or rate limited" },
          },
        },
      },
      "/v1/releases/{product}/latest": {
        get: {
          summary: "Get the latest release for a product",
          parameters: [{ name: "product", in: "path", required: true, schema: { type: "string" } }],
          responses: { "200": { description: "Latest release metadata" }, "404": { description: "No releases found" } },
        },
      },
      "/v1/releases/check": {
        post: {
          summary: "Check update eligibility for a license (respects perpetual fallback and plan)",
          responses: { "200": { description: "Latest release and highest eligible release" } },
        },
      },
      "/v1/checkout": {
        post: {
          summary: "Create a Stripe Checkout session for a licensed price",
          responses: { "200": { description: "Stripe Checkout URL" } },
        },
      },
      "/v1/portal/license": {
        post: {
          summary: "Customer portal: inspect license and active machines",
          responses: { "200": { description: "License details" } },
        },
      },
      "/v1/portal/deactivate": {
        post: {
          summary: "Customer portal: deactivate a machine",
          responses: { "200": { description: "Machine removed" }, "409": { description: "The machine has an offline license file that still works" } },
        },
      },
      "/v1/portal/billing": {
        post: {
          summary: "Customer portal: create a Stripe Billing Portal session",
          responses: { "200": { description: "Billing Portal URL" } },
        },
      },
    },
  };
}
