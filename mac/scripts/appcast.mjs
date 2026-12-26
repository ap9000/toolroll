import { createPublicKey, verify } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { headlines, parseChangelog, versionPattern } from "../../src/whats-new.ts";

const escape = text => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

export function appcast(version, bytes, signature, key, changelog) {
  if (!versionPattern.test(version) || !/^[A-Za-z0-9+/]{43}=$/.test(key)) throw Error("Invalid version or Sparkle public key");
  const publicKey = createPublicKey({ format: "jwk", key: {
    kty: "OKP", crv: "Ed25519", x: Buffer.from(key, "base64").toString("base64url"),
  } });
  if (!/^[A-Za-z0-9+/]{86}==$/.test(signature) || !verify(null, bytes, publicKey, Buffer.from(signature, "base64"))) {
    throw Error("Archive signature does not match the app’s public key");
  }
  const notes = headlines(parseChangelog(changelog).releases, version).map(escape).join("\n");
  const url = `https://github.com/ap9000/toolroll/releases/download/v${version}/Toolroll-${version}-macos.dmg`;
  return `<?xml version="1.0" encoding="utf-8"?>
<rss version="2.0" xmlns:sparkle="http://www.andymatuschak.org/xml-namespaces/sparkle">
<channel>
  <title>Toolroll for Mac</title>
  <sparkle:bundleIdentifier>com.toolroll.mac</sparkle:bundleIdentifier>
  <item>
    <title>Toolroll ${version}</title>
    <sparkle:version>${version}</sparkle:version>
    <sparkle:shortVersionString>${version}</sparkle:shortVersionString>
    <sparkle:minimumSystemVersion>14.0</sparkle:minimumSystemVersion>
    <description sparkle:format="plain-text">${notes}</description>
    <enclosure url="${url}" sparkle:edSignature="${signature}" length="${bytes.length}" type="application/octet-stream"/>
  </item>
</channel>
</rss>
`;
}

export function signFeed({ run, directory, version, key, changelog, signer }) {
  const dmg = join(directory, `Toolroll-${version}-macos.dmg`);
  const path = join(directory, "appcast.xml");
  const signature = run(signer, ["-p", dmg]).trim();
  const xml = appcast(version, readFileSync(dmg), signature, key, changelog);
  writeFileSync(path, xml);
  run(signer, ["--disable-signing-warning", path]);
  run(signer, ["--verify", path]);
  const signed = readFileSync(path, "utf8");
  if (signed === xml) throw Error("Missing appcast signature");
  return signed;
}
