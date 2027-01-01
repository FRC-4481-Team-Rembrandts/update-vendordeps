/**
 * Split a vendor version into numeric release components and optional prerelease identifiers.
 * @param {string} version Version from a manifest or update pull request.
 * @returns {{core: bigint[], prerelease: string[] | undefined}} Version parts used for ordering.
 * @throws {Error} If the version format is unsupported.
 */
function parseVersion(version) {
  const match = /^v?(\d+(?:\.\d+)*)(?:-([\da-z-]+(?:\.[\da-z-]+)*))?(?:\+[\da-z-]+(?:\.[\da-z-]+)*)?$/i.exec(version);
  if (!match) throw new Error(`Unsupported version "${version}".`);
  const [, core, prerelease] = match;
  return { core: core.split('.').map(BigInt), prerelease: prerelease?.split('.') };
}

/**
 * Compare two values of the same type using JavaScript's numeric or string ordering.
 * @param {bigint | number | string} left First value.
 * @param {bigint | number | string} right Second value.
 * @returns {-1 | 0 | 1} Ordering of left relative to right.
 */
function compare(left, right) {
  if (left === right) return 0;
  return left > right ? 1 : -1;
}

/**
 * Compare prerelease identifiers, ordering numeric identifiers first and digit runs numerically.
 * @param {string} left First identifier.
 * @param {string} right Second identifier.
 * @returns {-1 | 0 | 1} Ordering of left relative to right.
 */
function compareIdentifier(left, right) {
  const leftNumeric = /^\d+$/.test(left);
  const rightNumeric = /^\d+$/.test(right);
  if (leftNumeric && rightNumeric) return compare(BigInt(left), BigInt(right));
  if (leftNumeric !== rightNumeric) return leftNumeric ? -1 : 1;

  // Vendors also use identifiers such as beta-2 and beta-10.
  const leftParts = left.match(/\d+|\D+/g);
  const rightParts = right.match(/\d+|\D+/g);
  for (let index = 0; index < Math.min(leftParts.length, rightParts.length); index++) {
    const a = leftParts[index];
    const b = rightParts[index];
    const result = /^\d/.test(a) && /^\d/.test(b) ? compare(BigInt(a), BigInt(b)) : compare(a, b);
    if (result !== 0) return result;
  }
  return compare(leftParts.length, rightParts.length);
}

/**
 * Compare vendor versions, treating missing trailing release components as zero.
 * A release sorts after its prereleases, and build metadata is ignored.
 * @param {string} leftVersion First version.
 * @param {string} rightVersion Second version.
 * @returns {-1 | 0 | 1} Ordering of the first version relative to the second.
 */
export function compareVersions(leftVersion, rightVersion) {
  const left = parseVersion(leftVersion);
  const right = parseVersion(rightVersion);
  for (let index = 0; index < Math.max(left.core.length, right.core.length); index++) {
    const result = compare(left.core[index] ?? 0n, right.core[index] ?? 0n);
    if (result !== 0) return result;
  }

  if (!left.prerelease || !right.prerelease) {
    return compare(Number(!left.prerelease), Number(!right.prerelease));
  }
  for (let index = 0; index < Math.min(left.prerelease.length, right.prerelease.length); index++) {
    const result = compareIdentifier(left.prerelease[index], right.prerelease[index]);
    if (result !== 0) return result;
  }
  return compare(left.prerelease.length, right.prerelease.length);
}

/**
 * Parse JSON and validate the manifest fields used to download and apply updates.
 * @param {string} content Complete vendor manifest text.
 * @returns {{name: string, version: string, fileName: string, jsonUrl: string | undefined}} Manifest fields used by the action.
 * @throws {Error} If the JSON is invalid or a field fails validation.
 */
export function readManifest(content) {
  const data = JSON.parse(content.replace(/^\uFEFF/, ''));
  const name = data?.name;
  const version = data?.version;
  const fileName = data?.fileName;
  const jsonUrl = data?.jsonUrl;
  if (typeof name !== 'string' || !name.trim() || /[\r\n]/.test(name)) {
    throw new Error('The manifest must have a nonempty name on one line.');
  }
  if (typeof version !== 'string') throw new Error('The manifest must have a version string.');
  parseVersion(version.trim());
  if (typeof fileName !== 'string' || !/^[^<>:"/\\|?*\x00-\x1f]+\.json$/i.test(fileName) || fileName.trim() !== fileName) {
    throw new Error('fileName must be a single JSON file name.');
  }
  if (jsonUrl != null && typeof jsonUrl !== 'string') throw new Error('jsonUrl must be a string.');
  return { name: name.trim(), version: version.trim(), fileName, jsonUrl: jsonUrl?.trim() };
}

/**
 * Derive a stable Git branch name for one dependency.
 * @param {string} name Dependency name from the installed manifest.
 * @returns {string} Branch under vendordep/ with a Git-compatible name.
 * @throws {Error} If normalization leaves an empty branch component.
 */
export function branchFor(name) {
  const segment = name.replace(/[^\p{L}\p{N}_.-]+/gu, '-')
    .replace(/\.{2,}/g, '.')
    .replace(/^\.+|\.+$/g, '')
    .replace(/\.lock$/i, '-lock');
  if (!segment) throw new Error(`Cannot derive a branch name from "${name}".`);
  return `vendordep/${segment}`;
}
