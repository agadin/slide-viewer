// Web demo Worker: Access check, then /tiles/* from R2 and everything else from the web build.
import { verifyAccess } from "./access.ts";

interface Env {
  ASSETS: { fetch(req: Request): Promise<Response> };
  TILES: {
    get(key: string): Promise<{ body: ReadableStream; httpEtag: string; size: number } | null>;
  };
  ACCESS_TEAM_DOMAIN: string;
  ACCESS_AUD: string;
}

const TILE_PREFIX = "/tiles/";
const TYPES: Record<string, string> = { jpg: "image/jpeg", json: "application/json; charset=utf-8" };

/** "/tiles/slides/VMS104/16/3_4.jpg" → "slides/VMS104/16/3_4.jpg"; null for anything else. */
export function tileKey(pathname: string): string | null {
  if (!pathname.startsWith(TILE_PREFIX)) return null;
  const key = decodeURIComponent(pathname.slice(TILE_PREFIX.length));
  if (key === "catalog.json") return key;
  // slides/<slug>/(info.json | thumb.jpg | assoc/<name>.jpg | <level>/<x>_<y>.jpg)
  return /^slides\/[A-Za-z0-9_-]+\/(info\.json|thumb\.jpg|assoc\/[A-Za-z0-9_-]+\.jpg|\d{1,2}\/\d{1,6}_\d{1,6}\.jpg)$/.test(key)
    ? key
    : null;
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const claims = await verifyAccess(req.headers.get("Cf-Access-Jwt-Assertion"), env.ACCESS_TEAM_DOMAIN, env.ACCESS_AUD);
    if (!claims) return new Response("Forbidden", { status: 403, headers: { "Cache-Control": "no-store" } });

    const url = new URL(req.url);
    if (!url.pathname.startsWith(TILE_PREFIX)) return env.ASSETS.fetch(req);
    if (req.method !== "GET" && req.method !== "HEAD") return new Response("Method not allowed", { status: 405 });

    const key = tileKey(url.pathname);
    if (!key) return new Response("Not found", { status: 404 });
    const obj = await env.TILES.get(key);
    if (!obj) return new Response("Not found", { status: 404 });
    const json = key.endsWith(".json");
    return new Response(req.method === "HEAD" ? null : obj.body, {
      headers: {
        "Content-Type": TYPES[json ? "json" : "jpg"],
        ETag: obj.httpEtag,
        // private: only the signed-in browser caches it. Tiles never change; the catalog may.
        "Cache-Control": json ? "private, no-cache" : "private, max-age=604800, immutable",
        "X-Content-Type-Options": "nosniff",
      },
    });
  },
};
