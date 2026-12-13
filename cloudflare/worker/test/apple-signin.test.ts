import { env } from "cloudflare:workers";
import { beforeAll, expect, it, vi } from "vitest";
import { exportJWK, exportPKCS8, generateKeyPair, jwtVerify, SignJWT } from "jose";
import schema from "../../migrations/0003_account_auth.sql?raw";
import legacy from "../../migrations/0004_legacy_identities.sql?raw";
import ambiguous from "../../migrations/0041_auth_ambiguous_email.sql?raw";
import { digest, nonce } from "../src/auth";
import { dispatchAuth } from "../src/auth-router";
import { revokeAppleIfLinked } from "../src/auth-apple";

const origin = "https://qa.test";
const issuer = "https://appleid.apple.com";
const client = "cc.fixture.phone";
const db = env.DB;
const cfg = {
  DB: db, AUTH_ORIGIN: origin, AUTH_SECRET: nonce(), AUTH_MIGRATION_KEY: nonce(),
  AUTH_LIMIT: { limit: async () => ({success:true}) },
  AUTH_REGISTRATION_ENABLED:"1", APPLE_CLIENT_ID: client, APPLE_TEAM_ID: "test-team",
  APPLE_KEY_ID: "test-key", APPLE_PRIVATE_KEY: "",
};

beforeAll(async () => {
  await db.batch([schema,legacy,ambiguous].join("\n").split(";").filter(s=>s.trim()).map(s=>db.prepare(s)));
});

it("only exposes native Apple login when all required bindings are configured", async () => {
  const res = await dispatchAuth(new Request(origin+"/api/auth/public-config"),cfg);
  expect(await res!.json()).not.toHaveProperty("appleNativeClientID");
  const post = new Request(origin+"/api/auth/apple?client_type=mobile", { method:"POST",body:"{}" });
  expect((await dispatchAuth(post,cfg))?.status).toBe(503);
});

it("verifies Apple identity, prevents unsafe linking, and revokes only the signed-in Apple subject", async () => {
  const key = await generateKeyPair("ES256",{extractable:true});
  const provider = await generateKeyPair("RS256");
  const jwk = { ...await exportJWK(provider.publicKey), kid: "apple-fixture", alg: "RS256", use:"sig" };
  const ready = {...cfg, APPLE_PRIVATE_KEY: await exportPKCS8(key.privateKey)};
  const config = await dispatchAuth(new Request(origin+"/api/auth/public-config"),ready);
  expect((await config!.json() as any).appleNativeClientID).toBe(client);
  const proof = { apple_code:nonce(), apple_nonce:nonce() };
  let subject="apple-subject", mail:string|undefined="person@privaterelay.appleid.com",
    audience=client, verified=true, revocations=0, failedRevoke=false;
  const refresh = nonce();
  const urls:string[] = [];
  const fetchSpy = vi.spyOn(globalThis,"fetch").mockImplementation(async (input,init)=>{
    const url=input instanceof Request?input.url:String(input);
    urls.push(url);
    if (url===issuer+"/auth/keys") return Response.json({keys:[jwk]});
    const args = new URLSearchParams(String(init?.body));
    expect(args.get("client_id")).toBe(client);
    await jwtVerify(args.get("client_secret")!,key.publicKey,{algorithms:["ES256"],issuer:ready.APPLE_TEAM_ID,subject:client,audience:issuer});
    if(url===issuer+"/auth/revoke"){
      expect(args.get("token")).toBe(refresh);
      revocations++;
      return new Response(null,{status:failedRevoke?503:200});
    }
    expect(url).toBe(issuer+"/auth/token");
    if(args.get("code")!==proof.apple_code) return Response.json({error:"invalid_grant"},{status:400});
    const token=await new SignJWT({nonce:await digest(proof.apple_nonce),email:mail,email_verified:verified})
      .setIssuer(issuer).setAudience(audience).setSubject(subject)
      .setProtectedHeader({alg:"RS256",kid:jwk.kid}).setIssuedAt().setExpirationTime("5m").sign(provider.privateKey);
    return Response.json({id_token:token,refresh_token:refresh});
  });
  const login=(input:Record<string, unknown>=proof)=>dispatchAuth(new Request(origin+"/api/auth/apple?client_type=mobile",{
    method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(input),
  }),ready);
  try {
    expect((await login({...proof,apple_nonce:nonce()}))?.status).toBe(400);
    expect((await login({...proof,apple_code:nonce()}))?.status).toBe(400);
    audience="not-this-application";
    expect((await login())?.ok).toBe(false);
    audience=client; verified=false;
    expect((await login())?.status).toBe(409);
    expect(await db.prepare("SELECT count(*) AS n FROM tt_auth_accounts").first("n")).toBe(0);
    verified=true;
    const signedIn=await login({...proof, email:"ignored@example.test", subject:"do-not-trust"});
    expect(signedIn?.status).toBe(200);
    const data=await signedIn!.json() as any;
    expect(data.user.email).toBe(mail);
    expect(data.refreshToken).toBeTruthy();
    expect(JSON.stringify(data)).not.toContain(refresh);
    const owner=data.user.id;
    subject="other";
    expect((await login())?.status).toBe(409);
    expect((await revokeAppleIfLinked(ready,owner,proof))?.status).toBe(403);
    expect(revocations).toBe(0);
    subject="apple-subject";mail=undefined;
    expect((await (await login())!.json() as any).user.id).toBe(owner);
    expect((await revokeAppleIfLinked(ready,owner,{}))?.status).toBe(403);
    failedRevoke=true;
    expect((await revokeAppleIfLinked(ready,owner,proof))?.status).toBe(503);
    failedRevoke=false;
    expect(await revokeAppleIfLinked(ready,owner,proof)).toBeNull();
    expect(revocations).toBe(2);
    expect(urls.every(url=>url.startsWith(issuer+"/auth/"))).toBe(true);
  } finally { fetchSpy.mockRestore(); }
});
