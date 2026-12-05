// Cache only authenticated ciphertext. The repository login secret is the encryption key.
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

const [mode, source, destination] = process.argv.slice(2);
const secret = process.env.CODEX_AUTH_JSON;
if (!secret) throw new Error('CODEX_AUTH_JSON is required');
const derive = (purpose) => Buffer.from(hkdfSync('sha256', secret, 'supersplat-login-v2', purpose, 32));
const key = derive('encryption');
if (mode === 'key') {
    // A public cache identifier must never disclose the encryption key.
    console.log(`key=${derive('cache-namespace').toString('hex')}`);
} else if (mode === 'encrypt') {
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, nonce);
    const body = Buffer.concat([cipher.update(readFileSync(source)), cipher.final()]);
    mkdirSync(dirname(destination), { recursive: true, mode: 0o700 });
    writeFileSync(destination, Buffer.concat([nonce, cipher.getAuthTag(), body]), { mode: 0o600 });
} else if (mode === 'decrypt') {
    const data = readFileSync(source);
    const decipher = createDecipheriv('aes-256-gcm', key, data.subarray(0, 12));
    decipher.setAuthTag(data.subarray(12, 28));
    const body = Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]);
    // Authenticate everything before writing any plaintext.
    JSON.parse(body.toString());
    writeFileSync(destination, body, { mode: 0o600 });
} else {
    throw new Error('usage: auth-state.mjs key|encrypt|decrypt [source destination]');
}
