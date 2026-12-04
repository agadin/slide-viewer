// Verify a Cloudflare Access JWT (the Cf-Access-Jwt-Assertion header): RS256 signature against the team's
// published keys, issuer, audience and expiry. Defence in depth: Access already blocks unauthenticated
// requests at the edge; this makes the Worker fail closed if Access is ever misconfigured or removed.

type Jwk = JsonWebKey & { kid?: string };
type Claims = { aud?: string | string[]; iss?: string; exp?: number; nbf?: number; email?: string };

const b64url = (s: string) => {
  const b = atob(s.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (s.length % 4)) % 4));
  return Uint8Array.from(b, (c) => c.charCodeAt(0));
};
const jsonPart = <T>(s: string): T => JSON.parse(new TextDecoder().decode(b64url(s)));

let cache: { team: string; at: number; keys: Jwk[] } | null = null;

export type FetchKeys = (team: string) => Promise<Jwk[]>;

const fetchKeys: FetchKeys = async (team) => {
  if (cache && cache.team === team && Date.now() - cache.at < 10 * 60_000) return cache.keys;
  const r = await fetch(`https://${team}/cdn-cgi/access/certs`);
  if (!r.ok) throw new Error(`certs ${r.status}`);
  const keys = ((await r.json()) as { keys: Jwk[] }).keys;
  cache = { team, at: Date.now(), keys };
  return keys;
};

/** The verified claims, or null when the token is missing or invalid in any way. */
export async function verifyAccess(
  token: string | null,
  team: string,
  aud: string,
  now = Date.now() / 1000,
  getKeys: FetchKeys = fetchKeys,
): Promise<Claims | null> {
  if (!token || !team || !aud) return null;
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  try {
    const header = jsonPart<{ alg?: string; kid?: string }>(parts[0]);
    if (header.alg !== "RS256") return null;
    const jwk = (await getKeys(team)).find((k) => k.kid === header.kid);
    if (!jwk) return null;
    const key = await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
    const ok = await crypto.subtle.verify(
      "RSASSA-PKCS1-v1_5",
      key,
      b64url(parts[2]),
      new TextEncoder().encode(`${parts[0]}.${parts[1]}`),
    );
    if (!ok) return null;
    const c = jsonPart<Claims>(parts[1]);
    const auds = Array.isArray(c.aud) ? c.aud : [c.aud];
    if (!auds.includes(aud)) return null;
    if (c.iss !== `https://${team}`) return null;
    if (typeof c.exp !== "number" || c.exp <= now) return null;
    if (typeof c.nbf === "number" && c.nbf > now + 60) return null;
    return c;
  } catch {
    return null;
  }
}
