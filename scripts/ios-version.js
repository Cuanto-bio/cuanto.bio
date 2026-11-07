import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const pbxprojPath = 'ios/App/App.xcodeproj/project.pbxproj';

const marketingRe = /MARKETING_VERSION = [^;]+;/g;
const buildRe = /CURRENT_PROJECT_VERSION = (\d+);/g;

/**
 * Bring the Xcode project's version in line with package.json.
 *
 * `pnpm version` only rewrites package.json, and Android takes its version
 * from the release tag, so iOS was the one platform whose version had to be
 * remembered by hand (it sat at 1.1.1 while package.json was at 1.2.0).
 * Sets MARKETING_VERSION and increments CURRENT_PROJECT_VERSION, the build
 * number App Store Connect requires to go up with every upload, in every
 * build configuration.
 */
export function bumpIosVersion(pbxproj, version) {
  const builds = [...pbxproj.matchAll(buildRe)].map((m) => Number(m[1]));
  if (builds.length === 0 || !pbxproj.match(marketingRe)) {
    throw new Error(
      `No MARKETING_VERSION / CURRENT_PROJECT_VERSION in ${pbxprojPath}`,
    );
  }
  const nextBuild = Math.max(...builds) + 1;
  return pbxproj
    .replace(marketingRe, `MARKETING_VERSION = ${version};`)
    .replace(buildRe, `CURRENT_PROJECT_VERSION = ${nextBuild};`);
}

// Run as package.json's `version` lifecycle script: pnpm has already written
// the new version and sets npm_package_version to it, and anything staged here
// goes into the version commit that pnpm makes next.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const version = process.env.npm_package_version;
  if (!version)
    throw new Error('npm_package_version is not set; run via `pnpm version`');
  const file = join(repoRoot, pbxprojPath);
  writeFileSync(file, bumpIosVersion(readFileSync(file, 'utf8'), version));
  execFileSync('git', ['add', pbxprojPath], {
    cwd: repoRoot,
    stdio: 'inherit',
  });
}
