// Persist only encrypted login state on an isolated branch, never on the source/release branches.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

const [mode, namespace, file] = process.argv.slice(2);
const { GITHUB_REPOSITORY: repository, GH_TOKEN: token } = process.env;
if (!['restore', 'save'].includes(mode) || !/^[a-f0-9]{64}$/.test(namespace ?? '') || !file) {
    throw new Error('usage: auth-store.mjs restore|save <login namespace> <encrypted file>');
}
if (!/^[\w.-]+\/[\w.-]+$/.test(repository ?? '') || !token) throw new Error('GitHub repository and token are required');
const branch = 'mech/chore/codex-login-state';
const path = `auth/${namespace}.enc`;
const api = `${process.env.GITHUB_API_URL ?? 'https://api.github.com'}/repos/${repository}`;
const request = async (method, endpoint, body, missing = false) => {
    const response = await fetch(`${api}/${endpoint}`, {
        method,
        headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(30_000)
    });
    if (missing && response.status === 404) return null;
    if (!response.ok) throw new Error(`Durable login ${method} failed: HTTP ${response.status}`);
    return response.json();
};

const existing = await request('GET', `contents/${path}?ref=${encodeURIComponent(branch)}`, undefined, true);
if (mode === 'restore') {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(`${file}.base`, existing?.sha ?? 'missing', { mode: 0o600 });
    if (!existing) {
        console.log('No durable login state yet; using the bootstrap login.');
    } else {
        if (existing.encoding !== 'base64' || typeof existing.content !== 'string') throw new Error('Invalid encrypted login response');
        mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
        writeFileSync(file, Buffer.from(existing.content, 'base64'), { mode: 0o600 });
        console.log('Restored durable encrypted login state.');
    }
} else {
    const data = readFileSync(file);
    if (data.length < 29 || data.length > 128 * 1024) throw new Error('Invalid encrypted login size');
    const base = readFileSync(`${file}.base`, 'utf8').trim();
    if (!/^(missing|[a-f0-9]{40})$/.test(base)) throw new Error('Invalid login base revision');
    // Reject a delayed retry that would overwrite credentials saved by a newer job.
    if ((existing?.sha ?? 'missing') !== base) {
        if (existing && Buffer.from(existing.content, 'base64').equals(data)) {
            console.log('Encrypted login state is already persisted.');
            process.exit(0);
        }
        throw new Error('Durable login changed since restore; refusing stale credentials');
    }
    const ref = await request('GET', `git/ref/heads/${branch}`, undefined, true);
    if (ref) {
        // GitHub rejects a concurrent update instead of silently replacing newer credentials.
        await request('PUT', `contents/${path}`, {
            message: 'Persist refreshed CI login', branch, content: data.toString('base64'),
            ...(existing ? { sha: existing.sha } : {})
        });
    } else {
        const blob = await request('POST', 'git/blobs', { content: data.toString('base64'), encoding: 'base64' });
        const tree = await request('POST', 'git/trees', { tree: [{ path, mode: '100644', type: 'blob', sha: blob.sha }] });
        const commit = await request('POST', 'git/commits', { message: 'Initialize encrypted CI login store', tree: tree.sha, parents: [] });
        await request('POST', 'git/refs', { ref: `refs/heads/${branch}`, sha: commit.sha });
    }
    console.log('Saved durable encrypted login state.');
}
