import assert from 'node:assert/strict';
import { createDecipheriv } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const script = fileURLToPath(new URL('./auth-state.mjs', import.meta.url));
const seed = JSON.stringify({ tokens: { refresh_token: 'initial-private-refresh-token' } });
const rotated = JSON.stringify({ tokens: { refresh_token: 'rotated-private-refresh-token' } });
const run = (secret, ...args) => spawnSync(process.execPath, [script, ...args], {
    env: { ...process.env, CODEX_AUTH_JSON: secret }, encoding: 'utf8'
});

test('rotated credentials round trip without plaintext in cache; wrong keys and corruption fail closed', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sync-auth-test-'));
    try {
        const source = join(dir, 'auth.json');
        const encrypted = join(dir, 'cache/auth.enc');
        const output = join(dir, 'restored.json');
        writeFileSync(source, rotated);
        assert.equal(run(seed, 'encrypt', source, encrypted).status, 0);
        const ciphertext = readFileSync(encrypted);
        // The cache identifier is public metadata, not a decryption credential.
        const publicKey = Buffer.from(run(seed, 'key').stdout.trim().slice(4), 'hex');
        const attacker = createDecipheriv('aes-256-gcm', publicKey, ciphertext.subarray(0, 12));
        attacker.setAuthTag(ciphertext.subarray(12, 28));
        assert.throws(() => {
            attacker.update(ciphertext.subarray(28));
            attacker.final();
        });
        assert.equal(ciphertext.includes(Buffer.from('rotated-private-refresh-token')), false);
        assert.equal(run(seed, 'decrypt', encrypted, output).status, 0);
        assert.equal(readFileSync(output, 'utf8'), rotated);
        rmSync(output);
        assert.notEqual(run('different secret', 'decrypt', encrypted, output).status, 0);
        assert.equal(existsSync(output), false);
        ciphertext[ciphertext.length - 1] ^= 1;
        writeFileSync(encrypted, ciphertext);
        assert.notEqual(run(seed, 'decrypt', encrypted, output).status, 0);
        assert.equal(existsSync(output), false);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test('cache keys change with a replacement login and require a secret', () => {
    assert.match(run(seed, 'key').stdout, /^key=[a-f0-9]{64}\n$/);
    assert.notEqual(run(seed, 'key').stdout, run(rotated, 'key').stdout);
    assert.notEqual(run('', 'key').status, 0);
});
