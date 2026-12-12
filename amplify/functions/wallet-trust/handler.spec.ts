import { beforeEach, describe, expect, it, vi } from 'vitest';

const send = vi.fn();
vi.mock('@aws-sdk/client-secrets-manager', () => ({
  SecretsManagerClient: class {
    send = send;
  },
  GetSecretValueCommand: class {
    constructor(public input: unknown) {}
    kind = 'get';
  },
  PutSecretValueCommand: class {
    constructor(public input: unknown) {}
    kind = 'put';
  },
}));

const buildTrustBundle = vi.fn();
const currentFingerprints = vi.fn<() => string[]>();
vi.mock('./vical', async (importActual) => ({
  ...(await importActual<typeof import('./vical')>()),
  buildTrustBundle: (...args: unknown[]) => buildTrustBundle(...args),
  // The "current secret" is represented by its fingerprints directly.
  fingerprintsOfPem: () => currentFingerprints(),
}));

const PAGE = '<a href="/vical/vc/vc-2026-12-12-1797103194929">DOWNLOAD</a>';
const respond = (body: string | Uint8Array, ok = true) =>
  ({
    ok,
    status: ok ? 200 : 500,
    arrayBuffer: async () => Buffer.from(body),
  }) as unknown as Response;

async function load(writeEnabled: string | undefined) {
  vi.resetModules();
  if (writeEnabled === undefined) delete process.env.WRITE_ENABLED;
  else process.env.WRITE_ENABLED = writeEnabled;
  return import('./handler');
}

const BUNDLE = {
  pem: 'PEM',
  fingerprints: ['AA', 'BB'],
  issueId: '9',
  issuedAt: new Date(),
  skipped: [],
};

describe('refreshTrust', () => {
  const fetchMock = vi.fn();
  beforeEach(() => {
    send.mockReset();
    buildTrustBundle.mockReset().mockReturnValue(BUNDLE);
    currentFingerprints.mockReset().mockReturnValue([]);
    fetchMock
      .mockReset()
      .mockImplementation(async (url: URL) =>
        respond(url.pathname === '/currentVical' ? PAGE : 'data'),
      );
    vi.stubGlobal('fetch', fetchMock);
  });

  it('finds the current VICAL link and downloads it with the signer certificates', async () => {
    send.mockResolvedValue({ SecretString: '' });
    const { refreshTrust } = await load('true');
    await refreshTrust();
    expect(fetchMock.mock.calls.map(([u]) => (u as URL).pathname).sort()).toEqual([
      '/certificates/ca_intermediate',
      '/certificates/vicalsigner',
      '/currentVical',
      '/vical/vc/vc-2026-12-12-1797103194929',
    ]);
  });

  it('writes the verified bundle when writes are enabled', async () => {
    send.mockResolvedValue({ SecretString: '' });
    const { refreshTrust } = await load('true');
    const result = await refreshTrust();
    expect(result).toMatchObject({ outcome: 'updated', certificates: 2, added: 2, removed: 0 });
    const put = send.mock.calls.map(([c]) => c).find((c) => c.kind === 'put');
    expect(put.input).toEqual({
      SecretId: 'lodge104/registration/wallet-id/trust/iaca-roots',
      SecretString: 'PEM',
    });
  });

  it('does not write in a sandbox (dry run)', async () => {
    send.mockResolvedValue({ SecretString: '' });
    for (const flag of ['false', undefined]) {
      send.mockClear();
      const { refreshTrust } = await load(flag);
      expect((await refreshTrust()).outcome).toBe('dry-run');
      expect(send.mock.calls.some(([c]) => c.kind === 'put')).toBe(false);
    }
  });

  it('does nothing when the list has not changed', async () => {
    send.mockResolvedValue({ SecretString: 'current' });
    currentFingerprints.mockReturnValue(['BB', 'AA']);
    const { refreshTrust } = await load('true');
    expect(await refreshTrust()).toMatchObject({ outcome: 'unchanged', added: 0, removed: 0 });
    expect(send.mock.calls.some(([c]) => c.kind === 'put')).toBe(false);
  });

  it('reports what changed', async () => {
    send.mockResolvedValue({ SecretString: 'current' });
    currentFingerprints.mockReturnValue(['AA', 'OLD']);
    const { refreshTrust } = await load('true');
    expect(await refreshTrust()).toMatchObject({ outcome: 'updated', added: 1, removed: 1 });
  });

  it('refuses an empty verified list without writing', async () => {
    send.mockResolvedValue({ SecretString: 'current' });
    buildTrustBundle.mockReturnValue({ ...BUNDLE, fingerprints: [] });
    const { refreshTrust } = await load('true');
    await expect(refreshTrust()).rejects.toThrow('no usable certificates');
    expect(send.mock.calls.some(([c]) => c.kind === 'put')).toBe(false);
  });

  it('refuses a drastic shrink of the existing list without writing', async () => {
    send.mockResolvedValue({ SecretString: 'current' });
    currentFingerprints.mockReturnValue(['A', 'B', 'C', 'D', 'E', 'F']);
    buildTrustBundle.mockReturnValue({ ...BUNDLE, fingerprints: ['A', 'B'] });
    const { refreshTrust } = await load('true');
    await expect(refreshTrust()).rejects.toThrow('far fewer');
    expect(send.mock.calls.some(([c]) => c.kind === 'put')).toBe(false);
  });

  it('never writes when verification fails', async () => {
    buildTrustBundle.mockImplementation(() => {
      throw new Error('The VICAL signature is not valid.');
    });
    const { refreshTrust } = await load('true');
    await expect(refreshTrust()).rejects.toThrow('signature is not valid');
    expect(send).not.toHaveBeenCalled();
  });

  it('fails on a missing link, a bad status, or an oversized body', async () => {
    fetchMock.mockImplementation(async () => respond('<html>no link</html>'));
    let mod = await load('true');
    await expect(mod.refreshTrust()).rejects.toThrow('current VICAL link');

    fetchMock.mockImplementation(async () => respond('x', false));
    mod = await load('true');
    await expect(mod.refreshTrust()).rejects.toThrow('returned 500');

    fetchMock.mockImplementation(async () => respond(Buffer.alloc(3 * 1024 * 1024)));
    mod = await load('true');
    await expect(mod.refreshTrust()).rejects.toThrow('unexpected size');
    expect(send).not.toHaveBeenCalled();
  });
});
