// node web/worker/test.mjs — checks the Access JWT verification and the tile-path allowlist.
import { verifyAccess } from "./src/access.ts";
import { tileKey } from "./src/index.ts";

let fails = 0;
const check = (name, ok) => { console.log(`${ok ? "PASS" : "FAIL"} ${name}`); if (!ok) fails++; };

const team = "demo.cloudflareaccess.com", aud = "aud-tag-123";
const enc = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
const pair = async () => crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"]);
const good = await pair(), other = await pair();
const jwk = { ...(await crypto.subtle.exportKey("jwk", good.publicKey)), kid: "k1" };
const keys = async () => [jwk];
const now = 1_800_000_000;
const sign = async (claims, { key = good.privateKey, header = { alg: "RS256", kid: "k1" } } = {}) => {
  const data = `${enc(header)}.${enc(claims)}`;
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(data));
  return `${data}.${Buffer.from(sig).toString("base64url")}`;
};
const base = { aud: [aud], iss: `https://${team}`, exp: now + 600, nbf: now - 5, email: "student@example.edu" };
const v = (t, a = aud, tm = team) => verifyAccess(t, tm, a, now, keys);

check("valid token accepted", (await v(await sign(base)))?.email === "student@example.edu");
check("aud as a string accepted", !!(await v(await sign({ ...base, aud }))));
check("missing token refused", (await v(null)) === null);
check("garbage refused", (await v("a.b.c")) === null);
check("wrong signing key refused", (await v(await sign(base, { key: other.privateKey }))) === null);
check("tampered claims refused", (await v((await sign(base)).replace(/^([^.]+)\.[^.]+/, (_, h) => `${h}.${enc({ ...base, email: "x@y" })}`))) === null);
check("wrong audience refused", (await v(await sign({ ...base, aud: ["other"] }))) === null);
check("wrong issuer refused", (await v(await sign({ ...base, iss: "https://evil.cloudflareaccess.com" }))) === null);
check("expired refused", (await v(await sign({ ...base, exp: now - 1 }))) === null);
check("no exp refused", (await v(await sign({ ...base, exp: undefined }))) === null);
check("not yet valid refused", (await v(await sign({ ...base, nbf: now + 3600 }))) === null);
check("alg none refused", (await v(`${enc({ alg: "none", kid: "k1" })}.${enc(base)}.`)) === null);
check("HS256 refused", (await v(await sign(base, { header: { alg: "HS256", kid: "k1" } }))) === null);
check("unknown kid refused", (await v(await sign(base, { header: { alg: "RS256", kid: "nope" } }))) === null);
check("unconfigured AUD refuses everything", (await v(await sign(base), "")) === null);
check("unconfigured team refuses everything", (await v(await sign(base), aud, "")) === null);

const ok = ["/tiles/catalog.json", "/tiles/slides/VMS104/info.json", "/tiles/slides/VMS104/thumb.jpg", "/tiles/slides/VMS104/assoc/macro.jpg", "/tiles/slides/VMS104/16/52_19.jpg", "/tiles/slides/a-b_c/0/0_0.jpg"];
const bad = ["/tiles/", "/tiles/../secret", "/tiles/slides/VMS104/../../x.jpg", "/tiles/slides/VMS104/16/52_19.png", "/tiles/slides/VMS%2F104/0/0_0.jpg", "/tiles/slides/VMS104/info.json/x", "/index.html", "/tiles/slides/VMS104/assoc/../info.json"];
check("tile paths allowed", ok.every((p) => tileKey(p) === p.slice(7)));
check("other paths refused", bad.every((p) => tileKey(p) === null));

console.log(fails ? `${fails} failed` : "all passed");
process.exit(fails ? 1 : 0);
