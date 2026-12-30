import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { assetNames, commitId, packageVersion, repository, stable, verifyArtifacts } from './release-files.mjs';

const buildWorkflow = '.github/workflows/release-build.yml';
const zero = '0'.repeat(40);
const tagRef = 'refs/tags/';
const tagVersion = tag => {
  assert(typeof tag === 'string' && tag.startsWith('v') && stable.test(tag.slice(1)), 'Expected stable tag vX.Y.Z');
  return tag.slice(1);
};

function github(token) {
  assert(token, 'Missing GitHub token');
  const headers = { Authorization: 'Bearer ' + token, Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'LiUp-release' };
  return {
    async request(path, data, upload) {
      const base = upload ? 'https://uploads.github.com/repos/' : 'https://api.github.com/repos/';
      const response = await fetch(base + repository + path, {
        method: data ? 'POST' : 'GET',
        redirect: 'error',
        headers: data ? { ...headers, 'Content-Type': upload ? 'application/octet-stream' : 'application/json' } : headers,
        body: upload ? data : data && JSON.stringify(data),
        signal: AbortSignal.timeout(120000),
      });
      assert(response.ok, 'GitHub API request failed (HTTP ' + response.status + ')');
      return response.json();
    },
  };
}

async function ref(api, name) {
  const value = await api.request('/git/ref/' + name);
  assert(value.ref === 'refs/' + name && commitId.test(value.object?.sha), 'Unexpected remote ref');
  return value.object;
}

async function tagTarget(api, tag) {
  tagVersion(tag);
  let object = await ref(api, 'tags/' + tag);
  const tip = object.sha;
  for (let depth = 0; object.type === 'tag' && depth < 8; depth++) {
    const annotated = await api.request('/git/tags/' + object.sha);
    assert(annotated.sha === object.sha && commitId.test(annotated.object?.sha) &&
      (depth > 0 || annotated.tag === tag), 'Unexpected annotated tag target');
    object = annotated.object;
  }
  assert.equal(object.type, 'commit', 'Tag must target a commit');
  return { tip, commit: object.sha };
}

async function onMain(api, commit) {
  assert(commitId.test(commit), 'Unexpected commit');
  const main = await ref(api, 'heads/main');
  assert.equal(main.type, 'commit');
  if (main.sha === commit) return;
  const comparison = await api.request('/compare/' + commit + '...' + main.sha);
  assert(['ahead', 'identical'].includes(comparison.status) && comparison.merge_base_commit?.sha === commit,
    'Commit is outside current main history');
}

function assertRepository(repo) {
  assert(repo?.full_name?.toLowerCase() === repository.toLowerCase(), 'Unexpected repository');
}

export async function sourceEvent(api, event, context, version) {
  assertRepository(event.repository);
  assert.equal(context.repository.toLowerCase(), repository.toLowerCase());
  const { name, ref: pushed, sha, runId, runAttempt } = context;
  let mode = 'rehearsal';
  let refTip = sha;
  if (name === 'push') {
    assert(pushed.startsWith(tagRef) && event.ref === pushed && event.created === true &&
      event.deleted === false && event.forced === false && event.before === zero && runAttempt === 1,
    'Expected a new tag push on its first attempt');
    const tag = pushed.slice(tagRef.length);
    assert.equal(tagVersion(tag), version, 'Tag version differs from Cargo version');
    const target = await tagTarget(api, tag);
    assert(target.commit === sha && [target.tip, sha].includes(event.after) &&
      (event.head_commit == null || event.head_commit.id === sha), 'Event differs from the live tag target');
    refTip = target.tip;
    mode = 'tag';
  } else {
    assert(name === 'workflow_dispatch' && pushed === 'refs/heads/main', 'Rehearsal must run on main');
  }
  await onMain(api, sha);
  return { mode, version, commit: sha, refTip, runId, runAttempt };
}

export async function writerSource(api, event, context) {
  assertRepository(event.repository);
  assert(context.name === 'workflow_run' && context.ref === 'refs/heads/main' &&
    context.runAttempt === 1, 'Draft writer requires an original default-branch workflow_run');
  const upstream = event.workflow_run;
  assert(Number.isSafeInteger(upstream?.id) && upstream.id > 0 && event.action === 'completed',
    'Unexpected upstream event');
  const run = await api.request('/actions/runs/' + upstream.id);
  assertRepository(run.repository);
  assertRepository(run.head_repository);
  assert(run.id === upstream.id && run.path === buildWorkflow && run.event === 'push' &&
    run.status === 'completed' && run.conclusion === 'success' && run.run_attempt === 1 &&
    upstream.run_attempt === 1 && run.head_sha === upstream.head_sha && run.head_branch === upstream.head_branch,
  'Expected a successful first-attempt release tag build');
  const tag = run.head_branch;
  const version = tagVersion(tag);
  const target = await tagTarget(api, tag);
  assert.equal(target.commit, run.head_sha, 'Upstream commit differs from live tag');
  await onMain(api, target.commit);
  return { mode: 'tag', version, commit: target.commit, refTip: target.tip, runId: run.id, runAttempt: 1 };
}

async function assertNewRelease(api, tag) {
  for (let page = 1; ; page++) {
    const releases = await api.request('/releases?per_page=100&page=' + page);
    assert(Array.isArray(releases), 'Unexpected release listing');
    assert(!releases.some(release => release.tag_name === tag), 'A release or draft already exists for this tag');
    if (releases.length < 100) return;
  }
}

export async function createDraft(api, origin, input, assetBytes) {
  const tag = 'v' + origin.version;
  assert(origin.mode === 'tag' && origin.runAttempt === 1 && input.tag === tag &&
    input.draft === true && input.prerelease === false, 'Draft requires an original stable tag build');
  assert.deepEqual(input.assets.map(asset => asset.name), assetNames(origin.version), 'Unexpected draft asset list');
  const assets = input.assets.map(asset => {
    const bytes = assetBytes(asset);
    assert.equal(createHash('sha256').update(bytes).digest('hex'), asset.sha256, 'Draft asset changed');
    return { ...asset, bytes };
  });
  await assertNewRelease(api, tag);
  await onMain(api, origin.commit);
  const live = await tagTarget(api, tag);
  assert(live.tip === origin.refTip && live.commit === origin.commit, 'Tag changed before draft creation');
  const draft = await api.request('/releases', {
    tag_name: tag, target_commitish: origin.commit, name: 'LiUp ' + tag,
    draft: true, prerelease: false, make_latest: 'false',
    body: 'Pending offline update-manifest signing, checksum verification and maintainer approval.\n\n' +
      'Build run: https://github.com/' + repository + '/actions/runs/' + origin.runId + '\n',
  });
  assert(Number.isSafeInteger(draft.id) && draft.id > 0 && draft.tag_name === tag && draft.draft === true &&
    draft.prerelease === false && draft.assets?.length === 0, 'Unexpected draft response');
  const createdFor = await tagTarget(api, tag);
  assert(createdFor.tip === origin.refTip && createdFor.commit === origin.commit, 'Tag changed during draft creation');
  for (const asset of assets) {
    const current = await api.request('/releases/' + draft.id);
    assert(current.id === draft.id && current.tag_name === tag && current.draft === true &&
      !current.assets.some(item => item.name === asset.name), 'Draft changed during upload');
    const { bytes } = asset;
    const saved = await api.request('/releases/' + draft.id + '/assets?name=' + encodeURIComponent(asset.name), bytes, true);
    assert(saved.name === asset.name && saved.state === 'uploaded' && saved.size === bytes.length &&
      saved.digest === 'sha256:' + asset.sha256, 'Uploaded asset differs');
  }
  return draft.id;
}

if (import.meta.main) {
  const [command, path] = process.argv.slice(2);
  const api = github(process.env.GH_TOKEN);
  const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'));
  const context = { name: process.env.GITHUB_EVENT_NAME, ref: process.env.GITHUB_REF,
    sha: process.env.GITHUB_SHA, repository: process.env.GITHUB_REPOSITORY,
    runId: Number(process.env.GITHUB_RUN_ID), runAttempt: Number(process.env.GITHUB_RUN_ATTEMPT) };
  if (command === 'source') {
    const version = packageVersion(readFileSync('Cargo.toml', 'utf8'), readFileSync('Cargo.lock', 'utf8'));
    const origin = await sourceEvent(api, event, context, version);
    writeFileSync(path, JSON.stringify(origin), { flag: 'wx' });
  } else if (command === 'upstream') {
    const origin = await writerSource(api, event, context);
    writeFileSync(process.env.GITHUB_OUTPUT, 'run_id=' + origin.runId + '\n', { flag: 'a' });
  } else if (command === 'draft') {
    const origin = await writerSource(api, event, context);
    const input = verifyArtifacts(path, origin);
    const id = await createDraft(api, origin, input, asset => readFileSync(join(path, asset.name)));
    console.log('Created unsigned draft ' + id + ' for ' + input.tag);
  } else {
    throw Error('Use source, upstream or draft');
  }
}
