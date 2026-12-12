import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
// @ts-expect-error plain ESM script without types
import { BRANCH_DOMAINS, install, signedDomain } from './install-domain-association.mjs';

const FILE = '.well-known/apple-developer-merchantid-domain-association.txt';
const out = () => mkdtempSync(join(tmpdir(), 'assoc-'));
const read = (path: string) => readFileSync(path, 'utf8');

describe('install-domain-association', () => {
  it('installs the prod file for main and the beta file for release/v2.0.0', () => {
    for (const [branch, domain] of Object.entries(BRANCH_DOMAINS) as [string, string][]) {
      const dir = out();
      const result = install(branch, dir);
      expect(result).toMatchObject({ installed: true, domain });
      expect(signedDomain(read(join(dir, FILE)))).toBe(domain);
    }
  });

  it('puts the two environments on different files', () => {
    const [a, b] = ['main', 'release/v2.0.0'].map((branch) => {
      const dir = out();
      install(branch, dir);
      return read(join(dir, FILE));
    });
    expect(a).not.toBe(b);
  });

  it('skips unmapped branches without writing anything', () => {
    const dir = out();
    expect(install('release/v1.0.0', dir)).toMatchObject({ installed: false });
    expect(install('', dir)).toMatchObject({ installed: false });
    expect(existsSync(join(dir, '.well-known'))).toBe(false);
  });

  it('refuses a file signed for another domain', () => {
    const dir = out();
    const wrong = out();
    const beta = read(join(__dirname, '..', 'domain-association', 'beta.registration.lodge104.net.txt'));
    // prod is expected, but the file in this folder is the beta one
    require('node:fs').writeFileSync(join(wrong, 'registration.lodge104.net.txt'), beta);
    expect(() => install('main', dir, wrong)).toThrow('signed for "beta.registration.lodge104.net"');
  });

  it('fails the build when the file is missing', () => {
    expect(() => install('main', out(), out())).toThrow('Missing');
  });

  it('reads the domain Apple signed and rejects junk', () => {
    expect(signedDomain('not base64 of anything useful')).toBeNull();
    expect(signedDomain('')).toBeNull();
  });
});
