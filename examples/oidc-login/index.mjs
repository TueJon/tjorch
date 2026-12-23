// Logs people in at any OpenID Connect provider: authorization code flow with PKCE, no dependencies.
//
//   tjorch plugin add examples/oidc-login
//
//   login = "oidc-login"
//
//   [plugin.oidc-login]
//   issuer = "https://login.example.com/realms/home"
//   clientId = "tjorch"
//   clientSecretEnv = "TJORCH_OIDC_SECRET"   # name of a variable of the server; leave out for a public client
//   rolesClaim = "realm_access.roles"        # where the ID token lists roles
//   members = ["tjorch"]                     # one of these is needed to get in; without it everybody the provider lets through may
//   operators = ["tjorch-admin"]             # one of these makes an operator
//   idClaim = "sub"                          # what tasks and decisions are stored under; it must never change or go to somebody else
//   loginHours = 12                          # log in again after that long
//   title = "Log in with Example"
//
// At the provider, allow the redirect address <your tjorch>/api/v1/login/callback, and set
// <your tjorch>/api/v1/login/notify as the back-channel logout address if it has that.
import { createHash, createPublicKey, randomBytes, verify } from "node:crypto";

const DIGESTS = { RS256: "sha256", RS384: "sha384", RS512: "sha512", ES256: "sha256", ES384: "sha384" };
const LOGOUT_EVENT = "http://schemas.openid.net/event/backchannel-logout";
/** Two machines rarely agree on the second. */
const LEEWAY = 60;

export default {
  name: "oidc-login",
  apiVersion: 2,
  register(api) {
    const { issuer, clientId, clientSecretEnv, rolesClaim = "roles", members, operators = [], idClaim = "sub", loginHours, title = "Log in" } = api.config;
    const secret = clientSecretEnv ? process.env[clientSecretEnv] : undefined;
    if (clientSecretEnv && !secret) throw new Error(`the variable ${clientSecretEnv} is not set`);

    const json = async (url, init) => {
      const res = await fetch(url, { ...init, signal: AbortSignal.timeout(10_000) });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(`the login service answered ${res.status}${body.error ? ` (${body.error_description ?? body.error})` : ""}`);
      return body;
    };
    /** Fetched when first needed, so that tjorch starts while the login service is down. */
    let known;
    const provider = async () => {
      known ??= json(`${issuer.replace(/\/$/, "")}/.well-known/openid-configuration`).then((found) => {
        if (found.issuer !== issuer) throw new Error(`the login service calls itself ${found.issuer}, not ${issuer}`);
        return found;
      });
      return known.catch((err) => ((known = undefined), Promise.reject(err)));
    };

    let keys = [];
    /** The claims of a token the provider signed for us. */
    const claims = async (token) => {
      const [head, body, signature] = String(token).split(".");
      const { alg, kid } = JSON.parse(Buffer.from(head, "base64url"));
      if (!Object.hasOwn(DIGESTS, alg)) throw new Error(`the token is signed with ${alg}, which is not accepted`);
      const find = () => keys.find((k) => k.kid === kid && (k.use ?? "sig") === "sig" && k.kty === (alg.startsWith("ES") ? "EC" : "RSA"));
      if (!find()) keys = (await json((await provider()).jwks_uri)).keys; // the provider changes its keys now and then
      const key = find();
      if (!key || !verify(DIGESTS[alg], Buffer.from(`${head}.${body}`), { key: createPublicKey({ key, format: "jwk" }), dsaEncoding: "ieee-p1363" }, Buffer.from(signature ?? "", "base64url"))) throw new Error("the token is not signed by the login service");
      const found = JSON.parse(Buffer.from(body, "base64url"));
      const now = Date.now() / 1000;
      if (found.iss !== issuer || ![found.aud].flat().includes(clientId) || (found.azp !== undefined && found.azp !== clientId)) throw new Error("the token is not for this server");
      if ((found.exp !== undefined && found.exp < now - LEEWAY) || !(found.iat <= now + LEEWAY)) throw new Error("the token is not valid now");
      return found;
    };

    api.login.register({
      title,
      async start({ callback, state }) {
        const [verifier, nonce] = [randomBytes(32).toString("base64url"), randomBytes(16).toString("base64url")];
        const url = new URL((await provider()).authorization_endpoint);
        const query = { response_type: "code", client_id: clientId, redirect_uri: callback, scope: "openid profile email", state, nonce, code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256" };
        for (const [name, value] of Object.entries(query)) url.searchParams.set(name, value);
        return { redirect: url.href, keep: { verifier, nonce } };
      },

      async finish({ url, callback, keep }) {
        const code = url.searchParams.get("code");
        if (!code) throw new Error(url.searchParams.get("error_description") ?? url.searchParams.get("error") ?? "the login service sent no code");
        const { id_token: idToken } = await json((await provider()).token_endpoint, {
          method: "POST",
          headers: secret ? { authorization: `Basic ${Buffer.from(`${encodeURIComponent(clientId)}:${encodeURIComponent(secret)}`).toString("base64")}` } : {},
          body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: callback, client_id: clientId, code_verifier: keep.verifier }),
        });
        const found = await claims(idToken);
        if (found.exp === undefined || found.nonce !== keep.nonce) throw new Error("the token is not for this login");
        const roles = [rolesClaim.split(".").reduce((at, name) => at?.[name], found) ?? []].flat();
        const has = (wanted) => wanted.some((role) => roles.includes(role));
        const operator = has(operators);
        if (members && !operator && !has(members)) throw new Error("your account is not allowed to use this tjorch");
        return { id: String(found[idClaim] ?? ""), name: found.name ?? found.preferred_username, operator, session: found.sid, keep: { idToken }, ...(loginHours ? { expiresAt: new Date(Date.now() + loginHours * 3_600_000) } : {}) };
      },

      async end({ keep, returnTo }) {
        const { end_session_endpoint: endpoint } = await provider();
        if (!endpoint || !keep?.idToken) return {};
        const url = new URL(endpoint);
        for (const [name, value] of Object.entries({ id_token_hint: keep.idToken, client_id: clientId, post_logout_redirect_uri: returnTo })) url.searchParams.set(name, value);
        return { redirect: url.href };
      },

      /** Back-channel logout: the provider says that a session, or everything of a person, is over. */
      async notify({ body }) {
        const found = await claims(new URLSearchParams(body).get("logout_token"));
        if (!found.events?.[LOGOUT_EVENT] || found.nonce !== undefined || found.iat < Date.now() / 1000 - 300) throw new Error("this is no logout token");
        if (found.sid) return { session: found.sid };
        if (found.sub && idClaim === "sub") return { person: found.sub };
        throw new Error("the logout token names neither a session nor a person");
      },
    });
  },
};
