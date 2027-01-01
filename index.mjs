import {branchFor, compareVersions, readManifest} from './vendordep.mjs';

const encode = encodeURIComponent;
const READ_CONCURRENCY = 4;

/**
 * @callback RepositoryRequest
 * @param {string} method HTTP method.
 * @param {string} [endpoint] Path and optional query relative to the repository API.
 * @param {{body?: object, allowMissing?: boolean}} [options] JSON body and whether to return null for a 404.
 * @returns {Promise<any>} GitHub's JSON response.
 */

/**
 * Create an authenticated client scoped to the consuming repository.
 * @param {string} apiUrl GitHub REST API root.
 * @param {string} repository Repository in owner/name form.
 * @param {string} token GitHub token.
 * @returns {RepositoryRequest} Client that applies a request timeout and reports GitHub API errors.
 */
function repoClient(apiUrl, repository, token) {
  const root = `${apiUrl.replace(/\/$/, '')}/repos/${repository}`;
  return async (method, endpoint = '', {body, allowMissing} = {}) => {
    const response = await fetch(root + endpoint, {
      method,
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${token}`,
        'X-GitHub-Api-Version': '2022-11-28',
        ...(body && {'Content-Type': 'application/json'}),
      },
      body: body && JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(30_000),
    });
    if (allowMissing && response.status === 404) return null;
    const data = await response.json();
    if (!response.ok) {
      const details = data.errors?.map(error => error.message ?? error.code).join(', ');
      throw new Error(`${method} ${endpoint || '/'}: HTTP ${response.status} ${data.message ?? ''}${details ? ` (${details})` : ''}`);
    }
    return data;
  };
}

/**
 * Read a GitHub Actions input and trim its surrounding whitespace.
 * @param {string} name Input name from action.yml.
 * @returns {string | undefined} Input value when supplied by the runner.
 */
function input(name) {
  return process.env[`INPUT_${name.toUpperCase()}`]?.trim();
}

/**
 * Normalize a repository-relative input to a Git tree path.
 * @param {string} inputPath Directory selected by the caller.
 * @returns {string} Slash-delimited path, or an empty string for the repository root.
 * @throws {Error} If the path is absolute or contains a parent-directory segment.
 */
function directoryPath(inputPath) {
  const path = inputPath.replaceAll('\\', '/');
  const segments = path.split('/');
  if (/^(\/|[a-z]:)/i.test(path) || segments.includes('..')) {
    throw new Error('vendordep-directory must be a path relative to the repository root.');
  }
  return segments.filter(part => part && part !== '.').join('/');
}

/**
 * List the immediate entries under a directory in the captured base commit.
 * @param {RepositoryRequest} api Repository client.
 * @param {string} rootTree Root tree SHA of the base commit.
 * @param {string} directory Normalized repository-relative directory.
 * @returns {Promise<Array<{path: string, type: string, sha: string, mode: string}>>} Git tree entries.
 */
async function listDirectory(api, rootTree, directory) {
  /**
   * Retrieve the immediate entries of a Git tree and reject a partial response.
   * @param {string} sha Tree SHA.
   * @returns {Promise<Array<{path: string, type: string, sha: string, mode: string}>>} Complete listing.
   */
  async function getTree(sha) {
    const { tree, truncated } = await api('GET', `/git/trees/${sha}`);
    if (truncated) throw new Error('GitHub returned an incomplete directory listing.');
    return tree;
  }

  let entries = await getTree(rootTree);
  for (const part of directory.split('/').filter(Boolean)) {
    const entry = entries.find(item => item.path === part && item.type === 'tree');
    if (!entry) throw new Error(`Vendor dependency directory "${directory}" does not exist on the base branch.`);
    entries = await getTree(entry.sha);
  }
  return entries;
}

/**
 * Fetch a vendor's JSON over HTTP(S) without GitHub credentials.
 * @param {string} jsonUrl Update URL from the checked-in manifest.
 * @returns {Promise<{manifest: ReturnType<typeof readManifest>, content: string}>} Validated fields and the complete text to commit.
 */
async function downloadManifest(jsonUrl) {
  const url = new URL(jsonUrl);
  if (!['https:', 'http:'].includes(url.protocol)) {
    throw new Error('jsonUrl must use HTTP or HTTPS.');
  }
  const response = await fetch(url, { signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error(`Vendor manifest download failed with HTTP ${response.status}.`);
  const content = await response.text();
  return { manifest: readManifest(content), content };
}

/**
 * Read independent items concurrently and retain their input order and individual failures.
 * @template T, R
 * @param {T[]} items Items to read.
 * @param {(item: T) => Promise<R>} read Read-only operation.
 * @returns {Promise<PromiseSettledResult<R>[]>} One result per item.
 */
async function readInBatches(items, read) {
  const results = [];
  for (let start = 0; start < items.length; start += READ_CONCURRENCY) {
    const batch = items.slice(start, start + READ_CONCURRENCY);
    results.push(...await Promise.allSettled(batch.map(read)));
  }
  return results;
}

/**
 * Create or advance an update branch using the base tree and the published manifest.
 * @param {RepositoryRequest} api Repository client.
 * @param {object} update Branch and file details.
 * @param {string} update.branch Update branch name.
 * @param {string} update.baseSha Base commit SHA.
 * @param {string} update.baseTree Base commit's root tree SHA.
 * @param {{mode: string}} update.file Original file entry.
 * @param {string} update.path Original repository-relative file path.
 * @param {string} update.target Published repository-relative file path.
 * @param {string} update.content Full vendor JSON.
 * @param {string} update.title Commit message.
 * @returns {Promise<void>}
 */
async function updateBranch(api, { branch, baseSha, baseTree, file, path, target, content, title }) {
  const ref = `/git/refs/heads/${branch.split('/').map(encode).join('/')}`;
  const existing = await api('GET', ref.replace('/refs/', '/ref/'), { allowMissing: true });
  const headSha = existing?.object.sha;
  const changes = [{ path: target, mode: file.mode, type: 'blob', content }];
  if (target !== path) changes.push({ path, mode: file.mode, type: 'blob', sha: null });
  const tree = await api('POST', '/git/trees', { body: { base_tree: baseTree, tree: changes } });
  const head = headSha && await api('GET', `/git/commits/${headSha}`);
  if (head?.tree.sha === tree.sha) return;

  // Keep the previous branch tip in history so GitHub can reject concurrent updates.
  const parents = headSha && headSha !== baseSha ? [headSha, baseSha] : [baseSha];
  const commit = await api('POST', '/git/commits', { body: { message: title, tree: tree.sha, parents } });
  if (existing) {
    await api('PATCH', ref, { body: { sha: commit.sha, force: false } });
  } else {
    await api('POST', '/git/refs', { body: { ref: `refs/heads/${branch}`, sha: commit.sha } });
  }
}

/**
 * Check whether a checked-in manifest has a newer published version.
 * @param {object} dependency Checked-in dependency.
 * @param {{path: string}} dependency.file Original file entry.
 * @param {ReturnType<typeof readManifest>} dependency.local Installed manifest fields.
 * @returns {Promise<{manifest: ReturnType<typeof readManifest>, content: string} | undefined>} Update, if available.
 */
async function checkDependency({ file, local }) {
  if (!local.jsonUrl) {
    console.log(`Skipping ${file.path}: no jsonUrl.`);
    return;
  }

  const update = await downloadManifest(local.jsonUrl);
  if (compareVersions(update.manifest.version, local.version) <= 0) {
    console.log(`Up to date: ${local.name} (${local.version}).`);
    return;
  }
  return update;
}

/**
 * Reuse or create a pull request for an available update and add any missing labels.
 * @param {RepositoryRequest} api Repository client.
 * @param {object} context Base branch snapshot and action settings.
 * @param {string} context.owner Repository owner.
 * @param {string} context.base Default branch name.
 * @param {string} context.baseSha Base commit SHA.
 * @param {string} context.baseTree Base commit's root tree SHA.
 * @param {string} context.directory Manifest directory relative to the repository.
 * @param {Array<{path: string}>} context.entries Directory entries used to detect filename conflicts.
 * @param {string[]} context.labels Configured pull request labels.
 * @param {object} dependency Checked-in dependency.
 * @param {{path: string, mode: string}} dependency.file Original file entry.
 * @param {ReturnType<typeof readManifest>} dependency.local Installed manifest fields.
 * @param {string} dependency.branch Update branch name.
 * @param {{manifest: ReturnType<typeof readManifest>, content: string}} update Published manifest fields and full JSON.
 * @returns {Promise<void>}
 */
async function updateDependency(api, context, { file, local, branch }, { manifest: remote, content }) {
  const { owner, base, baseSha, baseTree, directory, entries, labels } = context;
  const query = new URLSearchParams({ state: 'open', head: `${owner}:${branch}` });
  const pulls = await api('GET', `/pulls?${query}`);
  let pull = pulls.find(candidate => candidate.base.ref === base);
  if (pulls.some(candidate => candidate.base.ref !== base)) {
    throw new Error(`Branch "${branch}" already has an open pull request targeting another branch.`);
  }

  const title = `${local.name}: ${local.version} -> ${remote.version}`;
  const prefix = `${local.name}: `;
  const pendingVersion = pull?.title.startsWith(prefix)
    ? pull.title.slice(prefix.length).split(' -> ')[1]
    : undefined;
  if (pendingVersion && compareVersions(pendingVersion, remote.version) > 0) {
    console.log(`${pull.html_url} already proposes a newer version (${pendingVersion}).`);
    return;
  }

  if (pull?.title !== title) {
    if (entries.some(entry => entry !== file && entry.path.toLowerCase() === remote.fileName.toLowerCase())) {
      throw new Error(`The vendor's fileName "${remote.fileName}" is already in use.`);
    }
    const path = directory ? `${directory}/${file.path}` : file.path;
    const target = directory ? `${directory}/${remote.fileName}` : remote.fileName;
    await updateBranch(api, { branch, baseSha, baseTree, file, path, target, content, title });
    pull = pull
      ? await api('PATCH', `/pulls/${pull.number}`, { body: { title } })
      : await api('POST', '/pulls', {
        body: { title, head: branch, base, body: 'Updates the WPILib vendor dependency using its published JSON manifest.' },
      });
  }

  const missingLabels = labels.filter(label => !pull.labels.some(existing => existing.name.toLowerCase() === label.toLowerCase()));
  if (missingLabels.length > 0) {
    await api('POST', `/issues/${pull.number}/labels`, { body: { labels: missingLabels } });
  }
  console.log(`Pull request: ${title} (${pull.html_url})`);
}

/**
 * Emit a GitHub Actions error annotation and mark the run as failed.
 * @param {Error} error Failure to report.
 */
function reportError(error) {
  const message = error.message.replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A');
  console.error(`::error::${message}`);
  process.exitCode = 1;
}

/**
 * Read action settings, check manifests on the default branch, and apply updates.
 * Isolated manifest failures are reported while the remaining dependencies are processed.
 * @returns {Promise<void>}
 */
async function run() {
  const { GITHUB_API_URL: apiUrl, GITHUB_REPOSITORY: repository } = process.env;
  const token = input('token');
  if (!apiUrl || !repository || !token) throw new Error('Run this action in GitHub Actions with a GitHub token.');
  const directory = directoryPath(input('vendordep-directory') || './vendordep');
  const labels = [...new Set((input('labels') ?? '').split(/[,\n]/).map(label => label.trim()).filter(Boolean))];
  const api = repoClient(apiUrl, repository, token);
  const { default_branch: base, owner: { login: owner } } = await api('GET');
  const { commit: { sha: baseSha, commit: { tree: { sha: baseTree } } } } = await api('GET', `/branches/${encode(base)}`);
  const entries = await listDirectory(api, baseTree, directory);

  const files = entries.filter(file => ['100644', '100755'].includes(file.mode) && /\.json$/i.test(file.path));
  const manifests = await readInBatches(files, async file => {
    const { content, encoding } = await api('GET', `/git/blobs/${file.sha}`);
    if (encoding !== 'base64') throw new Error(`Unsupported Git blob encoding "${encoding}".`);
    const local = readManifest(Buffer.from(content, encoding).toString('utf8'));
    const branch = branchFor(local.name);
    return { file, local, branch, key: branch.toLowerCase() };
  });

  const dependencies = [];
  const branchCounts = new Map();
  for (const [index, result] of manifests.entries()) {
    if (result.status === 'rejected') {
      reportError(new Error(`${files[index].path}: ${result.reason.message}`));
    } else {
      const { key } = result.value;
      branchCounts.set(key, (branchCounts.get(key) ?? 0) + 1);
      dependencies.push(result.value);
    }
  }

  const updates = await readInBatches(dependencies, async dependency => {
    if (branchCounts.get(dependency.key) > 1) {
      throw new Error(`Multiple manifests map to branch "${dependency.branch}".`);
    }
    return checkDependency(dependency);
  });
  const context = { owner, base, baseSha, baseTree, directory, entries, labels };
  for (const [index, result] of updates.entries()) {
    const dependency = dependencies[index];
    try {
      if (result.status === 'rejected') throw result.reason;
      if (result.value) await updateDependency(api, context, dependency, result.value);
    } catch (error) {
      reportError(new Error(`${dependency.file.path}: ${error.message}`));
    }
  }
}

run().catch(reportError);
