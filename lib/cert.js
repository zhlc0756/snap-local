'use strict';

/**
 * Pure Node.js X.509 v3 self-signed certificate generator (zero external dependencies, no OpenSSL CLI required).
 * Generates a 365-day RSA-2048 SHA-256 certificate with SubjectAltName (localhost, 127.0.0.1, and all local LAN IPs),
 * compliant with iOS Safari (<=398 days rule), Android Chrome, macOS, Windows, and Linux browsers.
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

function encodeLength(len) {
  if (len < 0x80) return Buffer.from([len]);
  const bytes = [];
  let n = len;
  while (n > 0) {
    bytes.unshift(n & 0xff);
    n = Math.floor(n / 256);
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function tlv(tag, content) {
  const buf = Buffer.isBuffer(content) ? content : Buffer.from(content);
  return Buffer.concat([Buffer.from([tag]), encodeLength(buf.length), buf]);
}

function derSequence(items) {
  return tlv(0x30, Buffer.concat(items));
}

function derSet(items) {
  return tlv(0x31, Buffer.concat(items));
}

function derInteger(bufOrNum) {
  let buf;
  if (typeof bufOrNum === 'number') {
    if (bufOrNum === 0) {
      buf = Buffer.from([0x00]);
    } else {
      const bytes = [];
      let n = bufOrNum;
      while (n > 0) {
        bytes.unshift(n & 0xff);
        n >>= 8;
      }
      buf = Buffer.from(bytes);
    }
  } else {
    buf = Buffer.from(bufOrNum);
    // Strip redundant leading zero bytes
    let i = 0;
    while (i < buf.length - 1 && buf[i] === 0 && (buf[i + 1] & 0x80) === 0) {
      i++;
    }
    buf = buf.subarray(i);
  }
  // Ensure positive integer (MSB must be 0)
  if (buf[0] & 0x80) {
    buf = Buffer.concat([Buffer.from([0x00]), buf]);
  }
  return tlv(0x02, buf);
}

function derBoolean(val) {
  return tlv(0x01, Buffer.from([val ? 0xff : 0x00]));
}

function derNull() {
  return Buffer.from([0x05, 0x00]);
}

function derOctetString(buf) {
  return tlv(0x04, buf);
}

function derBitString(buf, unusedBits = 0) {
  return tlv(0x03, Buffer.concat([Buffer.from([unusedBits]), buf]));
}

function derUtf8String(str) {
  return tlv(0x0c, Buffer.from(str, 'utf8'));
}

function derOid(oidStr) {
  const parts = oidStr.split('.').map(Number);
  const out = [40 * parts[0] + parts[1]];
  for (let i = 2; i < parts.length; i++) {
    let val = parts[i];
    if (val === 0) {
      out.push(0);
    } else {
      const stack = [];
      while (val > 0) {
        stack.unshift(val & 0x7f);
        val = Math.floor(val / 128);
      }
      for (let j = 0; j < stack.length - 1; j++) {
        stack[j] |= 0x80;
      }
      out.push(...stack);
    }
  }
  return tlv(0x06, Buffer.from(out));
}

function derUtcTime(date) {
  const pad = (n) => String(n).padStart(2, '0');
  const yy = date.getUTCFullYear() % 100;
  const str =
    pad(yy) +
    pad(date.getUTCMonth() + 1) +
    pad(date.getUTCDate()) +
    pad(date.getUTCHours()) +
    pad(date.getUTCMinutes()) +
    pad(date.getUTCSeconds()) +
    'Z';
  return tlv(0x17, Buffer.from(str, 'ascii'));
}

function derGeneralizedTime(date) {
  const pad = (n) => String(n).padStart(2, '0');
  const str =
    String(date.getUTCFullYear()) +
    pad(date.getUTCMonth() + 1) +
    pad(date.getUTCDate()) +
    pad(date.getUTCHours()) +
    pad(date.getUTCMinutes()) +
    pad(date.getUTCSeconds()) +
    'Z';
  return tlv(0x18, Buffer.from(str, 'ascii'));
}

function derTime(date) {
  // RFC 5280: UTCTime through 2049, GeneralizedTime for 2050+
  return date.getUTCFullYear() < 2050 ? derUtcTime(date) : derGeneralizedTime(date);
}

function derExplicit(tagNum, inner) {
  return tlv(0xa0 | tagNum, inner);
}

function derName(attrs) {
  const rdns = attrs.map(([oid, value]) =>
    derSet([derSequence([derOid(oid), derUtf8String(value)])])
  );
  return derSequence(rdns);
}

function derExtension(oid, critical, valueDer) {
  const items = [derOid(oid)];
  if (critical) items.push(derBoolean(true));
  items.push(derOctetString(valueDer));
  return derSequence(items);
}

function buildSubjectAltName(dnsNames, ipAddresses) {
  const entries = [];
  for (const dns of dnsNames) {
    // [2] IMPLICIT IA5String
    entries.push(tlv(0x82, Buffer.from(dns, 'ascii')));
  }
  for (const ip of ipAddresses) {
    const octets = ip.split('.').map(Number);
    if (octets.length === 4 && octets.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)) {
      // [7] IMPLICIT OCTET STRING (4 bytes for IPv4)
      entries.push(tlv(0x87, Buffer.from(octets)));
    }
  }
  return derSequence(entries);
}

function toPem(derBuf, label) {
  const b64 = derBuf.toString('base64');
  const lines = b64.match(/.{1,64}/g) || [];
  return `-----BEGIN ${label}-----\n${lines.join('\n')}\n-----END ${label}-----\n`;
}

function generateSelfSignedCert({ ips = [], dnsNames = ['localhost'], commonName = 'SnapLocal Camera' } = {}) {
  const uniqueIps = Array.from(new Set(['127.0.0.1', ...ips]));
  const uniqueDns = Array.from(new Set(['localhost', ...dnsNames]));

  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
  });

  const spkiDer = publicKey.export({ type: 'spki', format: 'der' });
  const keyPem = privateKey.export({ type: 'pkcs8', format: 'pem' });

  // Serial number: 16 positive random bytes
  const serialBytes = crypto.randomBytes(16);
  serialBytes[0] &= 0x7f;
  if (serialBytes[0] === 0) serialBytes[0] = 0x01;

  // sha256WithRSAEncryption (1.2.840.113549.1.1.11)
  const sigAlg = derSequence([derOid('1.2.840.113549.1.1.11'), derNull()]);

  const subject = derName([
    ['2.5.4.10', 'SnapLocal LAN Tool'], // O
    ['2.5.4.3', commonName],            // CN
  ]);

  // Validity: 1 day ago to +364 days (365 days total, complies with Apple <=398 days requirement)
  const now = Date.now();
  const notBefore = new Date(now - 24 * 60 * 60 * 1000);
  const notAfter = new Date(now + 364 * 24 * 60 * 60 * 1000);
  const validity = derSequence([derTime(notBefore), derTime(notAfter)]);

  // Subject Key Identifier (SHA-1 of public key bit string)
  const skiHash = crypto.createHash('sha1').update(spkiDer).digest();

  // KeyUsage bits: digitalSignature (bit 0 = 0x80) | keyEncipherment (bit 2 = 0x20) | keyCertSign (bit 5 = 0x04) = 0xa4, 2 unused bits
  const keyUsageVal = derBitString(Buffer.from([0xa4]), 2);

  // ExtendedKeyUsage: serverAuth (1.3.6.1.5.5.7.3.1)
  const extKeyUsageVal = derSequence([derOid('1.3.6.1.5.5.7.3.1')]);

  // BasicConstraints: CA=TRUE (so user can optionally install & trust this cert on iOS/Android)
  const basicConstraintsVal = derSequence([derBoolean(true)]);

  // SubjectAltName
  const sanVal = buildSubjectAltName(uniqueDns, uniqueIps);

  const extensions = derSequence([
    derExtension('2.5.29.19', true, basicConstraintsVal),
    derExtension('2.5.29.15', true, keyUsageVal),
    derExtension('2.5.29.37', false, extKeyUsageVal),
    derExtension('2.5.29.14', false, derOctetString(skiHash)),
    derExtension('2.5.29.17', false, sanVal),
  ]);

  const tbsCert = derSequence([
    derExplicit(0, derInteger(2)), // v3
    derInteger(serialBytes),
    sigAlg,
    subject, // issuer == subject (self-signed)
    validity,
    subject,
    spkiDer,
    derExplicit(3, extensions),
  ]);

  const signature = crypto.sign('sha256', tbsCert, privateKey);

  const certDer = derSequence([
    tbsCert,
    sigAlg,
    derBitString(signature, 0),
  ]);

  const certPem = toPem(certDer, 'CERTIFICATE');

  return {
    key: keyPem,
    cert: certPem,
    meta: {
      ips: uniqueIps,
      dnsNames: uniqueDns,
      notBefore: notBefore.toISOString(),
      notAfter: notAfter.toISOString(),
      createdAt: new Date(now).toISOString(),
    },
  };
}

/**
 * Load cached certificate from certDir, or generate a new one if missing, near expiry,
 * or missing any newly detected local LAN IP.
 */
function ensureLocalCert(certDir, lanIps = []) {
  fs.mkdirSync(certDir, { recursive: true });
  const keyPath = path.join(certDir, 'server.key');
  const certPath = path.join(certDir, 'server.crt');
  const metaPath = path.join(certDir, 'meta.json');

  const requiredIps = Array.from(new Set(['127.0.0.1', ...lanIps]));

  if (fs.existsSync(keyPath) && fs.existsSync(certPath) && fs.existsSync(metaPath)) {
    try {
      const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
      const key = fs.readFileSync(keyPath, 'utf8');
      const cert = fs.readFileSync(certPath, 'utf8');
      const expiresAt = Date.parse(meta.notAfter || '');
      const thirtyDaysMs = 30 * 24 * 60 * 60 * 1000;
      const coveredIps = new Set(meta.ips || []);
      const allIpsCovered = requiredIps.every((ip) => coveredIps.has(ip));

      if (key && cert && expiresAt - Date.now() > thirtyDaysMs && allIpsCovered) {
        return { key, cert, certPath, keyPath, meta, regenerated: false };
      }
    } catch (_) {
      // Regenerate on corrupted cache
    }
  }

  const primaryIp = lanIps[0] || 'localhost';
  const generated = generateSelfSignedCert({
    ips: requiredIps,
    dnsNames: ['localhost'],
    commonName: `SnapLocal (${primaryIp})`,
  });

  fs.writeFileSync(keyPath, generated.key, { mode: 0o600 });
  fs.writeFileSync(certPath, generated.cert, { mode: 0o644 });
  fs.writeFileSync(metaPath, JSON.stringify(generated.meta, null, 2), 'utf8');

  return {
    key: generated.key,
    cert: generated.cert,
    certPath,
    keyPath,
    meta: generated.meta,
    regenerated: true,
  };
}

module.exports = {
  generateSelfSignedCert,
  ensureLocalCert,
};
