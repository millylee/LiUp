import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { createDraft, sourceEvent, writerSource } from './github-release.mjs';
import { assetNames, packageVersion, repository, setupName, verifyCandidatePin } from './release-files.mjs';

const commit = 'a'.repeat(40);
const annotated = 'b'.repeat(40);
const main = 'c'.repeat(40);
const tag = 'v1.2.3';
const repo = { full_name: repository };
const runId = 123;
const push = { repository: repo, ref: 'refs/tags/' + tag, created: true, forced: false, deleted: false,
  after: annotated, before: '0'.repeat(40), head_commit: { id: commit } };
const context = { repository, name: 'push', ref: push.ref, sha: commit, runId, runAttempt: 1 };
const origin = { mode: 'tag', version: '1.2.3', commit, refTip: annotated, runId, runAttempt: 1 };
const run = { id: runId, repository: repo, head_repository: repo, path: '.github/workflows/release-build.yml',
  event: 'push', status: 'completed', conclusion: 'success', run_attempt: 1, head_sha: commit, head_branch: tag };
const event = { repository: repo, action: 'completed', workflow_run: run };
const writer = { name: 'workflow_run', ref: 'refs/heads/main', runAttempt: 1 };
const refPath = '/git/ref/tags/' + tag;
const routes = {
  [refPath]: { ref: push.ref, object: { type: 'tag', sha: annotated } },
  ['/git/tags/' + annotated]: { sha: annotated, tag, object: { type: 'commit', sha: commit } },
  '/git/ref/heads/main': { ref: 'refs/heads/main', object: { type: 'commit', sha: main } },
  ['/compare/' + commit + '...' + main]: { status: 'ahead', merge_base_commit: { sha: commit } },
  ['/actions/runs/' + runId]: run,
};

function mock(overrides = {}) {
  const requests = [];
  return {
    requests,
    async request(path, data, upload) {
      requests.push({ path, data, upload });
      const value = Object.hasOwn(overrides, path) ? overrides[path] : routes[path];
      assert(value, 'Unexpected API path ' + path);
      return typeof value === 'function' ? value(data) : value;
    },
  };
}

test('requires agreeing stable Cargo and lock versions', () => {
  const cargo = '[package]\nname = "liup"\nversion = "1.2.3"\n';
  const lock = '[[package]]\nname = "liup"\nversion = "1.2.3"\n';
  assert.equal(packageVersion(cargo, lock), '1.2.3');
  assert.throws(() => packageVersion(cargo, lock.replace('1.2.3', '1.2.4')));
  assert.throws(() => packageVersion(cargo.replace('1.2.3', '01.2.3'), lock));
});

test('accepts annotated and lightweight new tags and allows only main rehearsal', async () => {
  assert.deepEqual(await sourceEvent(mock(), push, context, origin.version), origin);
  const light = mock({ [refPath]: { ref: push.ref, object: { type: 'commit', sha: commit } } });
  assert.equal((await sourceEvent(light, { ...push, after: commit }, context, origin.version)).refTip, commit);
  const rehearsal = { ...context, name: 'workflow_dispatch', ref: 'refs/heads/main' };
  assert.equal((await sourceEvent(mock(), { repository: repo }, rehearsal, origin.version)).mode, 'rehearsal');
  await assert.rejects(sourceEvent(mock(), { repository: repo }, { ...rehearsal, ref: push.ref }, origin.version));
});

test('rejects an old, moved, deleted or mismatched tag and a commit outside main', async () => {
  for (const patch of [{ created: false }, { deleted: true }, { forced: true }, { after: main }, { ref: 'refs/heads/main' }]) {
    await assert.rejects(sourceEvent(mock(), { ...push, ...patch }, context, origin.version));
  }
  await assert.rejects(sourceEvent(mock(), push, { ...context, runAttempt: 2 }, origin.version));
  await assert.rejects(sourceEvent(mock(), push, context, '1.2.4'));
  await assert.rejects(sourceEvent(mock({
    ['/compare/' + commit + '...' + main]: { status: 'diverged', merge_base_commit: { sha: main } },
  }), push, context, origin.version), /outside current main/);
});

test('writer binds the build run, trusted repository, attempt and live tag', async () => {
  assert.deepEqual(await writerSource(mock(), event, writer), origin);
  for (const patch of [{ event: 'workflow_dispatch' }, { run_attempt: 2 }, { path: '.github/workflows/ci.yml' },
    { head_repository: { full_name: 'unrelated/project' } }, { conclusion: 'failure' }, { head_sha: main }]) {
    await assert.rejects(writerSource(mock({ ['/actions/runs/' + runId]: { ...run, ...patch } }), event, writer));
  }
  const moved = { ref: push.ref, object: { type: 'commit', sha: main } };
  await assert.rejects(writerSource(mock({ [refPath]: moved }), event, writer), /differs from live tag/);
  await assert.rejects(writerSource(mock(), event, { ...writer, runAttempt: 2 }));
});

const bytes = Buffer.from('isolated release fixture');
const digest = createHash('sha256').update(bytes).digest('hex');
const assets = assetNames(origin.version).map(name => ({ name, sha256: digest }));
const input = { tag, draft: true, prerelease: false, assets };
const draft = { id: 11, tag_name: tag, draft: true, prerelease: false, assets: [] };
const list = '/releases?per_page=100&page=1';
const draftRoutes = {
  [list]: [],
  '/releases': data => {
    assert(data.draft === true && data.prerelease === false && data.make_latest === 'false');
    assert.equal(data.target_commitish, commit);
    return draft;
  },
  '/releases/11': draft,
  ...Object.fromEntries(assets.map(({ name }) => [
    '/releases/11/assets?name=' + name, { name, size: bytes.length, state: 'uploaded', digest: 'sha256:' + digest },
  ])),
};

test('creates only an unsigned draft and uploads exactly the approved assets in isolation', async () => {
  const api = mock(draftRoutes);
  assert.equal(await createDraft(api, origin, input, () => bytes), draft.id);
  const writes = api.requests.filter(request => request.data);
  assert.equal(writes.length, 1 + assets.length);
  assert(writes.slice(1).every(request => request.upload));
});

test('refuses rehearsal, tampering, a moved ref, existing releases and concurrent asset collisions', async () => {
  const api = mock(draftRoutes);
  await assert.rejects(createDraft(api, { ...origin, mode: 'rehearsal' }, input, () => bytes));
  await assert.rejects(createDraft(api, origin, { ...input, assets: assets.slice(1) }, () => bytes), /asset list/);
  await assert.rejects(createDraft(api, origin, input, () => Buffer.from('tampered')), /asset changed/);
  assert.equal(api.requests.length, 0);
  for (const existing of [{ ...draft, draft: false }, draft]) {
    const prior = mock({ ...draftRoutes, [list]: [existing] });
    await assert.rejects(createDraft(prior, origin, input, () => bytes), /already exists/);
    assert(prior.requests.every(request => !request.data));
  }
  const moved = mock({ ...draftRoutes, [refPath]: { ref: push.ref, object: { type: 'commit', sha: commit } } });
  await assert.rejects(createDraft(moved, origin, input, () => bytes), /Tag changed/);
  assert(moved.requests.every(request => !request.data));
  let lookups = 0;
  const racing = mock({ ...draftRoutes, [refPath]: () => ++lookups === 1 ? routes[refPath] :
    { ref: push.ref, object: { type: 'commit', sha: commit } } });
  await assert.rejects(createDraft(racing, origin, input, () => bytes), /changed during draft creation/);
  assert(racing.requests.every(request => !request.upload));
  for (const current of [{ ...draft, draft: false }, { ...draft, assets: [assets[0]] }]) {
    const collision = mock({ ...draftRoutes, '/releases/11': current });
    await assert.rejects(createDraft(collision, origin, input, () => bytes), /changed during upload/);
    assert(collision.requests.every(request => !request.upload));
  }
});

test('stable tags require a separately reviewed candidate pin while the published bootstrap stays on the old release', () => {
  const payload = { schema: 1, repository, platform: 'windows-x64', version: origin.version,
    asset: setupName, size: bytes.length, sha256: digest };
  const files = new Map([['install.ps1', Buffer.from('published v0.2.1')],
    ['INSTALL.md', Buffer.from('published v0.2.1')]]);
  assert.doesNotThrow(() => verifyCandidatePin(files, payload, 'rehearsal'));
  assert.throws(() => verifyCandidatePin(files, payload, 'tag'), /Stable tag requires/);
  const pin = { version: origin.version, size: bytes.length, sha256: digest };
  files.set('windows/release-pin.json', Buffer.from(JSON.stringify(pin)));
  assert.doesNotThrow(() => verifyCandidatePin(files, payload, 'tag'));
  assert.doesNotThrow(() => verifyCandidatePin(files, payload, 'rehearsal'));
  for (const patch of [{ version: '1.2.4' }, { size: bytes.length + 1 }, { sha256: 'f'.repeat(64) }]) {
    assert.throws(() => verifyCandidatePin(files, { ...payload, ...patch }, 'tag'), /reviewed candidate pin/);
    assert.throws(() => verifyCandidatePin(files, { ...payload, ...patch }, 'rehearsal'), /reviewed candidate pin/);
  }
  files.set('windows/release-pin.json', Buffer.from(JSON.stringify({ ...pin, expires: 1 })));
  assert.throws(() => verifyCandidatePin(files, payload, 'tag'), /reviewed candidate pin/);
});
