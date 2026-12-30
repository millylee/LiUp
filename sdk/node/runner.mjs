// Embedded in LiUp. CLI: node runner.mjs [--api node-provider-v2] /path/to/plugin.mjs
import { readFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';

// These maps are the complete RPC surface; never invoke a request-supplied member name.
const v1 = { probe: 'probe', inventory: 'inventory', check: 'check' };
const v2 = { probe: 'getAvailability', inventory: 'listInstalledSoftware', check: 'checkForUpdates', update: 'updateSoftware' };

async function dispatch() {
  let request;
  try {
    request = JSON.parse(readFileSync(0, 'utf8'));
  } catch {
    return { error: 'Invalid JSON request' };
  }
  if (request?.protocol !== 1) return { error: 'Unsupported protocol' };
  const { operation, items } = request;
  const args = process.argv.slice(1);
  if (args[0] && pathToFileURL(args[0]).href === import.meta.url) args.shift();
  let hooks = v1;
  if (args[0] === '--api') {
    const api = args.splice(0, 2)[1];
    if (api === 'node-provider-v2') hooks = v2;
    else if (api !== 'node-provider-v1') return { error: 'Unsupported Node provider API' };
  }
  if (typeof operation !== 'string' || !Object.hasOwn(hooks, operation) || (operation === 'check' && !Array.isArray(items))) {
    return { error: 'Unknown operation or malformed request' };
  }
  const [entry] = args;
  if (args.length !== 1 || !isAbsolute(entry)) {
    return { error: 'Expected an absolute provider module path' };
  }
  let definition;
  try {
    ({ default: definition } = await import(pathToFileURL(entry).href));
  } catch {
    return { error: 'Could not load provider module; check its entry, syntax and dependencies' };
  }
  if (hooks === v2 && (typeof definition !== 'function' || !definition.prototype)) {
    return { error: 'The v2 default export must be a provider class with a zero-argument constructor' };
  }
  const provider = hooks === v2 ? new definition() : definition;
  for (const method of Object.values(hooks)) {
    if ((method === v2.check || method === v2.update) && provider[method] === undefined) continue;
    if (typeof provider?.[method] !== 'function') {
      return { error: `Provider is missing callable method ${method}()` };
    }
  }

  if (operation === 'probe') {
    const availability = await provider[hooks.probe]();
    const capabilityField = hooks === v2 ? 'canCheckForUpdates' : 'can_check';
    const capability = availability?.[capabilityField];
    if (typeof availability?.available !== 'boolean' || typeof availability.detail !== 'string'
        || (capability !== undefined && typeof capability !== 'boolean')) {
      return { error: `${hooks.probe}() must return {available, detail} with an optional boolean ${capabilityField}` };
    }
    if (hooks === v1) {
      const { can_update, ...legacy } = availability;
      return legacy;
    }
    const hasChecker = typeof provider.checkForUpdates === 'function';
    if (capability === true && !hasChecker) {
      return { error: 'canCheckForUpdates is true but checkForUpdates() is missing' };
    }
    return { available: availability.available, detail: availability.detail, can_check: hasChecker && capability !== false,
      ...(typeof provider.updateSoftware === 'function' && {can_update: true}) };
  }
  const method = hooks[operation];
  if (typeof provider[method] !== 'function') return { error: `Provider does not implement ${method}()` };
  if (operation === 'update') {
    const {item, expectedCandidate, mode} = request;
    if (![item?.id, item?.name, item?.scope, item?.installed, expectedCandidate].every(s => typeof s === 'string' && s.trim())
        || !['exact', 'latest'].includes(mode)) return {error:'Malformed update request'};
    const result = await provider[method]({item, expectedCandidate, mode});
    if (!['completed','already_current','restart_required','stale','failed','unverified'].includes(result?.status)
        || (result.detail !== undefined && typeof result.detail !== 'string')) return {error:'Invalid update result'};
    return {status:result.status, detail:result.detail};
  }
  const result = operation === 'inventory' ? await provider[method]() : await provider[method](items);
  if (!Array.isArray(result)) return { error: `${method}() must return an array` };
  return operation === 'inventory' ? { items: result } : { results: result };
}

try {
  process.stdout.write(JSON.stringify(await dispatch()) + '\n');
} catch (error) {
  // Only explicitly public errors may expose a message to the frontend.
  const message = error instanceof Error && error.name === 'ProviderError'
    ? error.message : 'Provider operation failed';
  process.stdout.write(JSON.stringify({ error: message }) + '\n');
}
