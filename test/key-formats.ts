/** Every kind of key the scanner knows, made here so none is in the source. */
import { createHash } from "node:crypto";

/** A value that looks random, is the same every run, and is different for every case. */
const value = (seed: string, length: number) => { let out = ""; for (let n = 0; out.length < length; n++) out += createHash("sha512").update(seed + n).digest("base64").replace(/[^A-Za-z0-9]/g, ""); return out.slice(0, length); };
/** Joins the pieces of a name, so no key-shaped text is in the source. */
const j = (...pieces: string[]) => pieces.join("");
const dashes = "-".repeat(5);
export type Sample = { text: string; body: string[] };
const pem = (kind: string, extra: string[] = []) => (seed: string): Sample => {
  const body = [1, 2, 3].map(n => value(seed + n, 64));
  return { text: [`${dashes}BEGIN ${kind}${dashes}`, ...extra, ...body, `${dashes}END ${kind}${dashes}`].join("\n"), body };
};
const putty = (version: number, extra: string[] = []) => (seed: string): Sample => {
  const body = [1, 2].map(n => value(seed + n, 64)), mac = value(seed + "mac", 40);
  return { text: [`PuTTY-User-Key-${"File"}-${version}: ssh-ed25519`, "Encryption: none", "Comment: laptop", "Public-Lines: 1", value(seed + "public", 64), ...extra, "Private-Lines: 2", ...body, "Private-MAC: " + mac].join("\n"), body: [...body, mac] };
};
const token = (before: string, length: number, after = "") => (seed: string): Sample => { const body = value(seed, length); return { text: before + body + after, body: [body] }; };
const own = (name: string) => token(name + "_0123456789ab_", 43);
export const privateKeys: Record<string, (seed: string) => Sample> = {
  ...Object.fromEntries(["", "RSA ", "EC ", "DSA ", "ENCRYPTED ", "OPENSSH "].map(kind => [`pem ${kind || "plain"}`, pem(j(kind, "PRIVATE ", "KEY"))])),
  "pem with a password": pem(j("RSA PRIVATE ", "KEY"), ["Proc-Type: 4,ENCRYPTED", "DEK-Info: AES-256-CBC,00112233445566778899AABBCCDDEEFF", ""]),
  pgp: pem(j("PGP PRIVATE ", "KEY BLOCK"), ["Version: 1", ""]),
  "putty 2": putty(2), "putty 3": putty(3, ["Key-Derivation: Argon2id", "Argon2-Memory: 8192"]),
};
/** Every private key and token the scanner knows. */
export const keyFormats: Record<string, (seed: string) => Sample> = {
  ...privateKeys,
  ...Object.fromEntries(["ghp", "gho", "ghu", "ghs", "ghr"].map(name => [name, token(name + "_", 36)])), "github pat": token(j("github", "_pat_"), 60),
  ...Object.fromEntries(["AKIA", "ASIA"].map(name => [name, (seed: string) => { const body = value(seed, 40).toUpperCase().slice(0, 16); return { text: name + body, body: [body] }; }])),
  "aws secret": token(j("aws_secret_", "access_key = "), 40),
  ...Object.fromEntries(["b", "a", "p", "r", "s"].map(kind => ["slack " + kind, token("xox" + kind + "-", 48)])), "slack app": token(j("xapp", "-1-"), 48),
  npm: token(j("//registry.npmjs.org/:_auth", "Token="), 36), openai: token(j("sk", "-proj-"), 60), "short sk": token(j("sk", "-"), 24),
  "stripe live": token(j("sk", "_live_"), 40), "stripe restricted": token(j("rk", "_test_"), 40), "stripe hook": token(j("whsec", "_"), 40),
  google: token(j("AI", "za"), 35), gitlab: token(j("glpat", "-"), 40), telegram: token(j("123456789:", "AA"), 33),
  discord: seed => { const body = [value(seed, 23), value(seed + "b", 6), value(seed + "c", 38)]; return { text: "M" + body.join("."), body: [body[0]!, body[2]!] }; },
  "password in a link": token("postgres://admin:", 30, "@db.internal.net/app"),
  "linear key": token(j("lin", "_api_"), 40), "linear hook": token(j("lin", "_wh_"), 40), bearer: token(j("Authorization: Bear", "er "), 60),
  toolroll: own("so"), "toolroll runner": own("sor"), "toolroll link": own("lt"), "password hash": token(j("scrypt", "$16384$"), 60),
};
