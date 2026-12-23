import { createCipheriv, createECDH, createPrivateKey, createPublicKey, ECDH, generateKeyPairSync, hkdfSync, randomBytes, sign, type KeyObject } from "node:crypto";

const CURVE = "prime256v1";
/** What a browser gives with its address, as it gives it: base64url. */
export interface BrowserKeys {
  /** Its public key. */
  p256dh: string;
  /** A secret of its own, so that knowing the key is not enough. */
  auth: string;
}

/** What is wrong with the keys, null if nothing is. */
export function keyProblem({ p256dh, auth }: BrowserKeys): string | null {
  if (Buffer.from(auth, "base64url").length !== 16) return "keys.auth must be 16 bytes in base64url";
  try {
    if (Buffer.from(p256dh, "base64url").length !== 65) throw new Error();
    ECDH.convertKey(p256dh, CURVE, "base64url");
    return null;
  } catch {
    return "keys.p256dh must be a point on the curve P-256 in base64url, 65 bytes long";
  }
}

/**
 * Encrypts a message for one browser (RFC 8291, with the content encoding `aes128gcm` of RFC 8188). It is filled up to
 * `size` bytes, so that its length tells nothing. `once` is made anew for every message; only a test names it.
 */
export function encrypt(message: Buffer, to: BrowserKeys, size: number, once: { salt: Buffer; key: Buffer | null } = { salt: randomBytes(16), key: null }): Buffer {
  const [theirs, auth] = [Buffer.from(to.p256dh, "base64url"), Buffer.from(to.auth, "base64url")];
  const own = createECDH(CURVE);
  if (once.key) own.setPrivateKey(once.key);
  else own.generateKeys();
  const ours = own.getPublicKey();
  const derive = (from: Buffer, salt: Buffer, info: Buffer | string, length: number) => Buffer.from(hkdfSync("sha256", from, salt, info, length));
  const shared = derive(own.computeSecret(theirs), auth, Buffer.concat([Buffer.from("WebPush: info\0"), theirs, ours]), 32);
  const cipher = createCipheriv("aes-128-gcm", derive(shared, once.salt, "Content-Encoding: aes128gcm\0", 16), derive(shared, once.salt, "Content-Encoding: nonce\0", 12));
  const recordSize = Buffer.alloc(4);
  recordSize.writeUInt32BE(4096);
  // The 2 ends the message; whatever follows is there to fill it up.
  const filled = Buffer.concat([message, Buffer.of(2), Buffer.alloc(Math.max(0, size - message.length))]);
  return Buffer.concat([once.salt, recordSize, Buffer.of(ours.length), ours, cipher.update(filled), cipher.final(), cipher.getAuthTag()]);
}

/** The key pair by which push services know this installation (VAPID, RFC 8292). */
export class ServerKey {
  private readonly key: KeyObject;
  /** As a browser wants it: the point, in base64url. */
  readonly public: string;
  private readonly tokens = new Map<string, { until: number; header: string }>();

  static create = (): string => generateKeyPairSync("ec", { namedCurve: CURVE }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();

  constructor(pem: string) {
    this.key = createPrivateKey(pem);
    const { crv, x, y } = createPublicKey(this.key).export({ format: "jwk" });
    if (crv !== "P-256") throw new Error("it is no key of the curve P-256");
    this.public = Buffer.concat([Buffer.of(4), Buffer.from(x!, "base64url"), Buffer.from(y!, "base64url")]).toString("base64url");
  }

  /** The Authorization header for a push service. `contact` is where its operators find out who sends. */
  authorization(service: string, contact: string, now: number): string {
    const known = this.tokens.get(service);
    if (known && known.until > now) return known.header;
    const part = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
    // Valid for twelve hours, at most a day is allowed, and used for six: a clock may be wrong.
    const signed = `${part({ typ: "JWT", alg: "ES256" })}.${part({ aud: service, exp: Math.floor(now / 1000) + 12 * 3600, sub: contact })}`;
    const header = `vapid t=${signed}.${sign("sha256", Buffer.from(signed), { key: this.key, dsaEncoding: "ieee-p1363" }).toString("base64url")}, k=${this.public}`;
    if (this.tokens.size >= 100) this.tokens.clear(); // the names of the services come from clients
    this.tokens.set(service, { until: now + 6 * 3_600_000, header });
    return header;
  }
}
