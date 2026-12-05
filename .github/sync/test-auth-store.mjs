import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const store = fileURLToPath(new URL('./auth-store.mjs', import.meta.url));
const crypto = fileURLToPath(new URL('./auth-state.mjs', import.meta.url));
const seed = JSON.stringify({ tokens: { access_token: 'bootstrap-token', refresh_token: 'bootstrap-refresh' } });
const run = (script, args, env) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script, ...args], { env: { ...process.env, CODEX_AUTH_JSON: seed, ...env } });
    let stdout = '', stderr = '';
    child.stdout.on('data', data => { stdout += data; });
    child.stderr.on('data', data => { stderr += data; });
    child.on('error', reject);
    child.on('close', code => resolve({ code, stdout, stderr }));
});

test('durable state bootstraps, updates, and restores rotated login after cache eviction; errors fail closed', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sync-auth-store-'));
    const requests = [];
    const files = new Map();
    let branch = false, blob, tree, denied = false, conflict = false;
    const server = createServer(async (req, res) => {
        let raw = '';
        for await (const chunk of req) raw += chunk;
        const data = raw ? JSON.parse(raw) : undefined;
        const path = new URL(req.url, 'http://local').pathname.replace('/repos/test/repo/', '');
        requests.push({ method: req.method, path, data });
        const reply = (status, result = {}) => {
            res.writeHead(status, { 'content-type': 'application/json' });
            res.end(JSON.stringify(result));
        };
        if (req.headers.authorization !== 'Bearer test-token' || denied) return reply(403);
        if (req.method === 'GET' && path.startsWith('contents/')) {
            const file = files.get(path.slice(9));
            return file ? reply(200, { ...file, encoding: 'base64' }) : reply(404);
        }
        if (path === 'git/ref/heads/mech/chore/codex-login-state') return branch ? reply(200, {}) : reply(404);
        if (path === 'git/blobs') { blob = data.content; return reply(201, { sha: 'blob' }); }
        if (path === 'git/trees') { tree = data.tree; return reply(201, { sha: 'tree' }); }
        if (path === 'git/commits') {
            assert.deepEqual(data.parents, []);
            return reply(201, { sha: 'commit' });
        }
        if (path === 'git/refs') {
            assert.equal(data.ref, 'refs/heads/mech/chore/codex-login-state');
            assert.equal(tree.length, 1);
            files.set(tree[0].path, { content: blob, sha: '1'.repeat(40) });
            branch = true;
            return reply(201);
        }
        if (req.method === 'PUT' && path.startsWith('contents/')) {
            assert.equal(data.branch, 'mech/chore/codex-login-state');
            const name = path.slice(9), old = files.get(name);
            if (conflict || data.sha !== old?.sha) return reply(409);
            files.set(name, { content: data.content, sha: '2'.repeat(40) });
            return reply(200);
        }
        reply(404);
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const env = { GITHUB_API_URL: `http://127.0.0.1:${server.address().port}`, GITHUB_REPOSITORY: 'test/repo', GH_TOKEN: 'test-token' };
    const namespace = (await run(crypto, ['key'], env)).stdout.trim().slice(4);
    const source = join(dir, 'auth.json'), encrypted = join(dir, 'auth.enc'), restored = join(dir, 'cold/auth.enc');
    try {
        const missing = await run(store, ['restore', namespace, encrypted], env);
        assert.equal(missing.code, 0);
        assert.equal(existsSync(encrypted), false);
        writeFileSync(source, seed);
        assert.equal((await run(crypto, ['encrypt', source, encrypted], env)).code, 0);
        assert.equal((await run(store, ['save', namespace, encrypted], env)).code, 0);
        assert.equal(files.size, 1);
        const first = readFileSync(encrypted);
        // Each job restores both the ciphertext and its revision before making changes.
        assert.equal((await run(store, ['restore', namespace, encrypted], env)).code, 0);
        const rotated = JSON.stringify({ tokens: { access_token: 'new-access-token', refresh_token: 'new-refresh-token' } });
        writeFileSync(source, rotated);
        assert.equal((await run(crypto, ['encrypt', source, encrypted], env)).code, 0);
        assert.equal((await run(store, ['save', namespace, encrypted], env)).code, 0);
        // A stale earlier job cannot roll the login back, even without a simultaneous write.
        writeFileSync(encrypted, first);
        writeFileSync(`${encrypted}.base`, 'missing');
        assert.notEqual((await run(store, ['save', namespace, encrypted], env)).code, 0);
        rmSync(source); rmSync(encrypted); rmSync(`${encrypted}.base`);
        assert.equal((await run(store, ['restore', namespace, restored], env)).code, 0);
        assert.equal((await run(crypto, ['decrypt', restored, source], env)).code, 0);
        assert.equal(readFileSync(source, 'utf8'), rotated);
        assert.equal(JSON.stringify(requests).includes('new-refresh-token'), false);
        // A concurrent update must not silently roll back the current login.
        const saved = files.get(`auth/${namespace}.enc`).content;
        conflict = true;
        assert.notEqual((await run(store, ['save', namespace, restored], env)).code, 0);
        assert.equal(files.get(`auth/${namespace}.enc`).content, saved);
        denied = true;
        assert.notEqual((await run(store, ['restore', namespace, restored], env)).code, 0);
        assert.notEqual((await run(store, ['save', namespace, restored], env)).code, 0);
        assert.notEqual((await run(store, ['restore', '../main', restored], env)).code, 0);
    } finally {
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
        rmSync(dir, { recursive: true, force: true });
    }
});
