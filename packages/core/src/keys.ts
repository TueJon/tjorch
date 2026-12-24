import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, sign, verify } from "node:crypto";

/** The two halves of the key of a runner. The private one stays on its machine, the server only ever has the other. */
export interface Key {
  private: string;
  public: string;
}

/** What a runner signs with every connection. The address is part of it, so that another server it connects to cannot pass it on and be let in here as this runner. */
export interface Greeted {
  /** The host and port of the server, as the runner has dialled them. */
  host: string;
  nonce: string;
  runner: string;
}

/** Without letters and digits that look alike. */
const LETTERS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
/** A code somebody carries from one machine to another. */
export const newCode = (length: number) => [...randomBytes(length)].map((byte) => LETTERS[byte % LETTERS.length]).join("");
/** However it is typed, it is the same one. */
export const readCode = (typed: string) => typed.toUpperCase().replace(/[^A-Z0-9]/g, "");
/** What is kept of the code of an invitation. It is long and random, so a plain hash is enough to make a stolen database useless. */
export const hashedCode = (code: string) => createHash("sha256").update(readCode(code)).digest("hex");

const KIND = { kty: "OKP", crv: "Ed25519" };

export function newKey(): Key {
  const { d, x } = generateKeyPairSync("ed25519").privateKey.export({ format: "jwk" });
  return { private: d!, public: x! };
}

const bytesOf = ({ host, nonce, runner }: Greeted) => Buffer.from(JSON.stringify(["tjorch runner", host, nonce, runner]));

export function signed(key: Key, what: Greeted): string {
  return sign(null, bytesOf(what), createPrivateKey({ key: { ...KIND, d: key.private, x: key.public }, format: "jwk" })).toString("base64url");
}

/** False also for a key that is none. */
export function isSigned(publicKey: string, what: Greeted, signature: string): boolean {
  try {
    return verify(null, bytesOf(what), createPublicKey({ key: { ...KIND, x: publicKey }, format: "jwk" }), Buffer.from(signature, "base64url"));
  } catch {
    return false;
  }
}
