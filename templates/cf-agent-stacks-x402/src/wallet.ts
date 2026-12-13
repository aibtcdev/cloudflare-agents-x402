import { privateKeyToAddress, randomPrivateKey } from "@stacks/transactions";
import { TOKEN_CONTRACTS, type StacksNetworkName } from "@aibtc/x402-stacks-agents";

type Sql = <T = Record<string, string | number | boolean | null>>(
  strings: TemplateStringsArray,
  ...values: (string | number | boolean | null)[]
) => T[];

export type WalletInfo = { address: string; network: StacksNetworkName; createdAt: number };

const HIRO: Record<StacksNetworkName, string> = {
  mainnet: "https://api.hiro.so",
  testnet: "https://api.testnet.hiro.so"
};

const b64 = (b: ArrayBuffer | Uint8Array) =>
  btoa(String.fromCharCode(...new Uint8Array(b)));
const unb64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

export const NO_KEK =
  "WALLET_KEK is not set. Receiving payments works without it, but a paying agent needs it: " +
  "run `openssl rand -base64 32 | npx wrangler secret put WALLET_KEK`.";

async function importKek(kekB64: string | undefined): Promise<CryptoKey> {
  if (!kekB64) throw new Error(NO_KEK);
  const raw = unb64(kekB64);
  if (raw.length !== 32) throw new Error("WALLET_KEK must be 32 bytes, base64-encoded");
  return crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
}

/**
 * One Stacks wallet per agent instance. The private key is generated inside
 * the Durable Object and stored in its SQLite, encrypted (AES-GCM) with the
 * WALLET_KEK Worker secret. It never leaves the agent unencrypted.
 */
export class AgentWallet {
  constructor(
    private sql: Sql,
    private network: StacksNetworkName,
    private kek: string | undefined
  ) {
    this.sql`CREATE TABLE IF NOT EXISTS stacks_wallet (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      address TEXT NOT NULL,
      network TEXT NOT NULL,
      key_ct TEXT NOT NULL,
      key_iv TEXT NOT NULL,
      created_at INTEGER NOT NULL
    )`;
    this.sql`CREATE TABLE IF NOT EXISTS stacks_spend (
      token TEXT NOT NULL,
      amount TEXT NOT NULL,
      at INTEGER NOT NULL
    )`;
  }

  /**
   * Record a payment against a rolling daily budget, or return false if it
   * would exceed it. Stored in the agent's SQLite, so it survives restarts.
   * Check and insert run synchronously, so concurrent payments can't both
   * slip under the limit. A payment that fails after this still counts.
   */
  reserveSpend(token: string, amount: bigint, limit: bigint, windowMs = 86_400_000): boolean {
    const now = Date.now();
    this.sql`DELETE FROM stacks_spend WHERE at < ${now - windowMs}`;
    const rows = this.sql<{ amount: string }>`SELECT amount FROM stacks_spend WHERE token = ${token}`;
    const spent = rows.reduce((sum, r) => sum + BigInt(r.amount), 0n);
    if (spent + amount > limit) return false;
    this.sql`INSERT INTO stacks_spend (token, amount, at) VALUES (${token}, ${amount.toString()}, ${now})`;
    return true;
  }

  /** Create the wallet on first use; return its public info. */
  async ensure(): Promise<WalletInfo> {
    const existing = this.info();
    if (existing) return existing;

    const privateKey = randomPrivateKey();
    const address = privateKeyToAddress(privateKey, this.network);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: new TextEncoder().encode(address) },
      await importKek(this.kek),
      new TextEncoder().encode(privateKey)
    );
    const createdAt = Date.now();
    this.sql`INSERT INTO stacks_wallet (id, address, network, key_ct, key_iv, created_at)
             VALUES (1, ${address}, ${this.network}, ${b64(ct)}, ${b64(iv)}, ${createdAt})`;
    return { address, network: this.network, createdAt };
  }

  info(): WalletInfo | null {
    const [row] = this.sql<{ address: string; network: string; created_at: number }>`
      SELECT address, network, created_at FROM stacks_wallet WHERE id = 1`;
    return row
      ? { address: row.address, network: row.network as StacksNetworkName, createdAt: row.created_at }
      : null;
  }

  async privateKey(): Promise<string> {
    const [row] = this.sql<{ address: string; key_ct: string; key_iv: string }>`
      SELECT address, key_ct, key_iv FROM stacks_wallet WHERE id = 1`;
    if (!row) throw new Error("Wallet not created yet");
    const pt = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: unb64(row.key_iv), additionalData: new TextEncoder().encode(row.address) },
      await importKek(this.kek),
      unb64(row.key_ct)
    );
    return new TextDecoder().decode(pt);
  }

  /**
   * Next nonce from the chain. Hiro's v3 next_nonce counts mempool
   * transactions (it matches v1's possible_next_nonce), so a broadcast payment
   * is counted as soon as it's accepted, and a payment that was refused before
   * broadcast leaves no gap. v3 route: Hiro is retiring /extended/v1, which
   * returns 410 Gone at the sunset.
   */
  async nextNonce(address: string): Promise<bigint> {
    const res = await fetch(`${HIRO[this.network]}/extended/v3/principals/${address}/nonces`);
    if (!res.ok) throw new Error(`Nonce lookup failed: ${res.status}`);
    const { next_nonce } = (await res.json()) as { next_nonce: number };
    return BigInt(next_nonce);
  }

  /** STX and sBTC balances from the Hiro API (v3 principal routes). */
  async balances(address: string): Promise<{ stx: string; sbtcSats: string }> {
    const sbtc = TOKEN_CONTRACTS[this.network].sBTC;
    const asset = `${sbtc.address}.${sbtc.name}::${sbtc.assetName}`;
    const base = `${HIRO[this.network]}/extended/v3/principals/${address}/balances`;
    const [stxRes, sbtcRes] = await Promise.all([
      fetch(`${base}/stx`),
      fetch(`${base}/ft/${asset}`)
    ]);
    if (!stxRes.ok) throw new Error(`Balance lookup failed: ${stxRes.status}`);
    if (!sbtcRes.ok) throw new Error(`Balance lookup failed: ${sbtcRes.status}`);
    const stx = (await stxRes.json()) as { balance: string };
    const ft = (await sbtcRes.json()) as { balance: string };
    return { stx: stx.balance, sbtcSats: ft.balance ?? "0" };
  }
}
