import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';
import { bumpIosVersion } from './ios-version.js';

// Trimmed from the Debug and Release XCBuildConfiguration sections of
// ios/App/App.xcodeproj/project.pbxproj.
const pbxproj = `
		504EC3171FED79650016851F /* Debug */ = {
			buildSettings = {
				CURRENT_PROJECT_VERSION = 7;
				MARKETING_VERSION = 1.1.1;
			};
			name = Debug;
		};
		504EC3181FED79650016851F /* Release */ = {
			buildSettings = {
				CURRENT_PROJECT_VERSION = 7;
				MARKETING_VERSION = 1.1.1;
			};
			name = Release;
		};
`;

describe('bumpIosVersion', () => {
  test('sets the marketing version in every build configuration', () => {
    const out = bumpIosVersion(pbxproj, '1.3.0');
    expect(out.match(/MARKETING_VERSION = 1\.3\.0;/g)).toHaveLength(2);
    expect(out).not.toContain('MARKETING_VERSION = 1.1.1;');
  });

  // App Store Connect rejects an upload whose build number isn't higher than
  // the last one it received.
  test('increments the build number in every build configuration', () => {
    const out = bumpIosVersion(pbxproj, '1.3.0');
    expect(out.match(/CURRENT_PROJECT_VERSION = 8;/g)).toHaveLength(2);
  });

  test('increments from the highest build number if configurations disagree', () => {
    const skewed = pbxproj.replace(
      'CURRENT_PROJECT_VERSION = 7;',
      'CURRENT_PROJECT_VERSION = 9;',
    );
    const out = bumpIosVersion(skewed, '1.3.0');
    expect(out.match(/CURRENT_PROJECT_VERSION = 10;/g)).toHaveLength(2);
  });

  test('leaves the rest of the project file untouched', () => {
    const out = bumpIosVersion(pbxproj, '1.3.0');
    const strip = (s) =>
      s.replace(/(MARKETING_VERSION|CURRENT_PROJECT_VERSION) = [^;]+;/g, '');
    expect(strip(out)).toBe(strip(pbxproj));
  });

  // A silent no-op would ship an iOS build still claiming the old version.
  test('throws when the project file has no version settings', () => {
    expect(() => bumpIosVersion('// nothing here', '1.3.0')).toThrow();
  });

  test('handles the real project file', () => {
    const root = join(dirname(fileURLToPath(import.meta.url)), '..');
    const real = readFileSync(
      join(root, 'ios/App/App.xcodeproj/project.pbxproj'),
      'utf8',
    );
    const out = bumpIosVersion(real, '9.9.9');
    expect(out.match(/MARKETING_VERSION = 9\.9\.9;/g)?.length).toBeGreaterThan(
      0,
    );
    expect(out).not.toMatch(/MARKETING_VERSION = (?!9\.9\.9;)/);
  });
});
