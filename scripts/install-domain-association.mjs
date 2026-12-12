// Publishes Apple's Merchant ID domain association file for the branch being built.
//
//   node scripts/install-domain-association.mjs <build-output-dir>   (uses $AWS_BRANCH)
//
// Apple wants a different signed file per domain at
//   https://<domain>/.well-known/apple-developer-merchantid-domain-association.txt
// but every Amplify branch builds the same code, so the file is chosen here, at
// build time, from the branch. The files live in ../domain-association/ and are
// named after the domain they were issued for.
import { copyFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Amplify branch -> the domain it is served on. Keep in step with the app's
// domain association (`aws amplify get-domain-association`).
export const BRANCH_DOMAINS = {
  main: 'registration.lodge104.net',
  'release/v2.0.0': 'beta.registration.lodge104.net',
};

const FILE_NAME = 'apple-developer-merchantid-domain-association.txt';
const SOURCE_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'domain-association');

/** The domain Apple signed into a (base64url CMS) association file, or null. */
export function signedDomain(text) {
  try {
    const der = Buffer.from(text.replace(/\s+/g, ''), 'base64url');
    const json = /\{"teamId".*?\}/.exec(der.toString('latin1'))?.[0];
    return json ? JSON.parse(json).domain : null;
  } catch {
    return null;
  }
}

/** Copies the right file into `<outDir>/.well-known/`. Returns what it did. */
export function install(branch, outDir, sourceDir = SOURCE_DIR) {
  const domain = BRANCH_DOMAINS[branch];
  if (!domain) return { installed: false, reason: `no domain mapped for branch "${branch}"` };

  const source = join(sourceDir, `${domain}.txt`);
  if (!existsSync(source)) throw new Error(`Missing ${source}`);
  const actual = signedDomain(readFileSync(source, 'utf8'));
  if (actual !== domain) {
    throw new Error(`${domain}.txt is signed for "${actual}", not "${domain}"`);
  }

  const target = join(outDir, '.well-known', FILE_NAME);
  mkdirSync(dirname(target), { recursive: true });
  copyFileSync(source, target);
  return { installed: true, domain, target };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const outDir = process.argv[2];
  if (!outDir) {
    console.error('usage: install-domain-association.mjs <build-output-dir>');
    process.exit(2);
  }
  const branch = process.env.AWS_BRANCH ?? '';
  const result = install(branch, outDir);
  console.log(
    result.installed
      ? `Domain association for ${result.domain} -> ${result.target}`
      : `Domain association skipped: ${result.reason}`,
  );
}
