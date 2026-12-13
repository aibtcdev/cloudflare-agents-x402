// Secrets are not in wrangler.jsonc, so `wrangler types` only sees them when a local .dev.vars exists.
// Declaring them here keeps `npm run typecheck` working on a fresh clone (see .dev.vars.example).
// The generated worker-configuration.d.ts declares Env twice (global and Cloudflare.Env); both need the fields.
interface TemplateSecrets {
  // Optional: only the paying StacksAgent needs it. Receiving payments needs just PAY_TO.
  WALLET_KEK?: string;
  // Required with WALLET_KEK: bearer token for /agent/* and /agents/* (see requireAgentKey in server.ts).
  AGENT_API_KEY?: string;
  PAYER_PRIVATE_KEY?: string;
}
interface Env extends TemplateSecrets {}
declare namespace Cloudflare {
  interface Env extends TemplateSecrets {}
}
