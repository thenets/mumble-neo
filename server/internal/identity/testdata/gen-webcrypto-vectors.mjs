// Generates golden vectors with real WebCrypto (node's globalThis.crypto.subtle),
// the same API the browser client uses.
const subtle = globalThis.crypto.subtle;
const hex = (u8) => Buffer.from(u8).toString('hex');
function uvarint(n) { const out = []; while (n >= 0x80) { out.push((n & 0x7f) | 0x80); n >>>= 7; } out.push(n); return out; }
function transcript(authority, challenge, serverId) {
  const a = new TextEncoder().encode(authority);
  const prefix = new TextEncoder().encode('mumble-neo/1 auth\0');
  return new Uint8Array([...prefix, ...uvarint(a.length), ...a, ...challenge, ...serverId]);
}
const cases = [
  { authority: 'h:1', challenge: new Uint8Array(32).fill(0xaa), serverId: new Uint8Array(16).fill(0xbb) },
  { authority: '192.168.1.10:8443', challenge: Uint8Array.from({length: 32}, (_, i) => i), serverId: Uint8Array.from({length: 16}, (_, i) => 0xf0 + i) },
  { authority: 'example.org:443', challenge: crypto.getRandomValues(new Uint8Array(32)), serverId: crypto.getRandomValues(new Uint8Array(16)) },
  // 205-byte authority: its length takes a two-byte uvarint.
  { authority: 'x'.repeat(200) + ':8443', challenge: crypto.getRandomValues(new Uint8Array(32)), serverId: crypto.getRandomValues(new Uint8Array(16)) },
];
const vectors = [];
for (let k = 0; k < 2; k++) {
  const kp = await subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
  const spki = new Uint8Array(await subtle.exportKey('spki', kp.publicKey));
  const fp = hex(new Uint8Array(await subtle.digest('SHA-256', spki)));
  for (const c of cases) {
    const t = transcript(c.authority, c.challenge, c.serverId);
    const sig = new Uint8Array(await subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, kp.privateKey, t));
    if (!(await subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, kp.publicKey, sig, t))) throw new Error('self-verify');
    vectors.push({ authority: c.authority, challenge: hex(c.challenge), server_id: hex(c.serverId),
      transcript: hex(t), spki: hex(spki), fingerprint: fp, signature: hex(sig) });
  }
}
// A signature made in Go (identity.SignP1363) must verify in WebCrypto too:
// pass a JSON file of {spki, transcript, signature} as argv[2] to check it.
if (process.argv[2]) {
  const fs = await import('node:fs');
  const go = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
  const unhex = (s) => Uint8Array.from(Buffer.from(s, 'hex'));
  const key = await subtle.importKey('spki', unhex(go.spki), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
  const ok = await subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, unhex(go.signature), unhex(go.transcript));
  console.error('go signature verifies in webcrypto:', ok);
  if (!ok) process.exit(1);
  process.exit(0);
}
console.log(JSON.stringify({ generator: `node ${process.version} globalThis.crypto.subtle (scratch gen.mjs)`, vectors }, null, 2));
