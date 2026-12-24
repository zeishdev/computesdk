import { afterEach, describe, expect, it, vi } from 'vitest';
import { NotFoundError, SnapshotSource } from '@zeish/sdk';
import type { Zeish } from '@zeish/sdk';
import { MAX_LIFETIME_MS, zeish, zeishMetadata } from '../index';

const bytes = (text: string) => new TextEncoder().encode(text);
const exited = (over: object = {}) => ({ state: 'exited', exitCode: 0, signal: 0, truncated: false, ...over });

function fakeSandbox(id = 'sb-1', over: Record<string, unknown> = {}) {
  const info = {
    id,
    name: 'demo',
    status: 'running',
    templateId: 'tmpl',
    region: 'bremen',
    labels: {} as Record<string, string>,
    cpu: 2,
    memoryMb: 4096,
    createdAt: '2026-12-01T00:00:00.000Z',
    lastError: '',
  };
  return {
    id,
    info,
    proto: { ingress: [] as object[] },
    exec: { defaults: { env: {} as Record<string, string> }, run: vi.fn(async () => exited()), start: vi.fn() },
    refresh: vi.fn(async () => info),
    destroy: vi.fn(async () => undefined),
    pause: vi.fn(async () => info),
    resume: vi.fn(async () => info),
    waitReady: vi.fn(async () => undefined),
    addPort: vi.fn(async () => info),
    sharePort: vi.fn(async () => info),
    previewCode: vi.fn(async () => ({
      url: 'https://demo-3000.example/_zeish/auth?code=c1',
      baseUrl: 'https://demo-3000.example',
      code: 'c1',
    })),
    snapshots: vi.fn(async () => [] as object[]),
    deleteSnapshot: vi.fn(async () => undefined),
    ...over,
  };
}

type FakeSandbox = ReturnType<typeof fakeSandbox>;

function setup(...boxes: FakeSandbox[]) {
  const all = boxes.length ? boxes : [fakeSandbox()];
  const sandboxes = {
    create: vi.fn(async (_options: Record<string, unknown>) => all[0]),
    get: vi.fn(async (id: string) => {
      const found = all.find((box) => box.id === id);
      if (!found) throw new NotFoundError('gone');
      return found;
    }),
    list: vi.fn(async () => all.map((box) => box.info)),
  };
  const provider = zeish({ client: { sandboxes } as unknown as Zeish, templateId: 'tmpl' });
  return { provider, sandboxes, box: all[0]! };
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('create', () => {
  it('runs without a deadline by default', async () => {
    const { provider, sandboxes } = setup();
    await provider.instances.create();
    const options = sandboxes.create.mock.calls[0]![0];
    expect(options.template).toBe('tmpl');
    expect(options.ephemeral).toBeUndefined();
    expect(options).not.toHaveProperty('ttl');
  });

  it('maps timeout to an ephemeral lifetime, rounded up to seconds', async () => {
    const { provider, sandboxes } = setup();
    await provider.instances.create({ timeout: 90_500 });
    expect(sandboxes.create.mock.calls[0]![0]).toMatchObject({ ephemeral: true, ttl: 91 });
  });

  it('keeps the timeout when it restores a snapshot', async () => {
    const { provider, sandboxes } = setup();
    await provider.instances.create({ snapshotId: 'snap-1', timeout: 60_000 });
    const options = sandboxes.create.mock.calls[0]![0];
    expect(options).toMatchObject({ source: new SnapshotSource('snap-1'), ephemeral: true, ttl: 60 });
    expect(options).not.toHaveProperty('template');
  });

  it('maps sizeClass, name and metadata', async () => {
    const { provider, sandboxes } = setup();
    await provider.instances.create({ sizeClass: 'md', name: 'ci', metadata: { run: 7, team: 'a', skip: undefined } });
    expect(sandboxes.create.mock.calls[0]![0]).toMatchObject({
      cpu: 2,
      memoryMb: 4096,
      name: 'ci',
      labels: { run: '7', team: 'a' },
    });
  });

  it('gives envs to every command of the sandbox', async () => {
    const { provider, box } = setup();
    await provider.instances.create({ envs: { CI: '1' } });
    expect(box.exec.defaults.env).toEqual({ CI: '1' });
  });

  it('deletes the sandbox when the caller aborts during create', async () => {
    const { provider, sandboxes, box } = setup();
    const controller = new AbortController();
    sandboxes.create.mockImplementation(async () => {
      controller.abort();
      return box;
    });
    await expect(provider.instances.create({ signal: controller.signal })).rejects.toThrow();
    expect(box.destroy).toHaveBeenCalled();
  });

  it.each([
    [{ image: 'node:22' }, /templates, not images/],
    [{ volumes: [{ volume: 'v', mountPath: '/data' }] }, /volumes/],
    [{ templateId: 't', snapshotId: 's' }, /not both/],
    [{ ephemeral: false, timeout: 60_000 }, /lifetime/],
  ])('refuses %j', async (options, message) => {
    const { provider, sandboxes } = setup();
    await expect(provider.instances.create(options)).rejects.toThrow(message);
    expect(sandboxes.create).not.toHaveBeenCalled();
  });

  it('explains a missing API key or template', async () => {
    vi.stubEnv('ZEISH_API_KEY', '');
    vi.stubEnv('ZEISH_TEMPLATE_ID', '');
    await expect(zeish({ templateId: 't' }).instances.create()).rejects.toThrow(/Missing Zeish API key/);
    await expect(zeish({ apiKey: 'k' }).instances.create()).rejects.toThrow(/needs a template/);
  });
});

describe('lookup', () => {
  it('returns null for a sandbox that is gone, and destroys it without an error', async () => {
    const { provider } = setup();
    expect(await provider.instances.getById('nope')).toBeNull();
    await expect(provider.instances.destroy('nope')).resolves.toBeUndefined();
  });

  it('leaves out sandboxes deleted while listing', async () => {
    const { provider, sandboxes } = setup(fakeSandbox('a'), fakeSandbox('b'));
    sandboxes.list.mockResolvedValue([{ id: 'a' }, { id: 'gone' }, { id: 'b' }] as never);
    expect((await provider.instances.list()).map((i) => i.instanceId)).toEqual(['a', 'b']);
  });

  it('reports the lifetime and paused state', async () => {
    const { provider, box } = setup();
    box.info.status = 'paused';
    box.info.labels['zeish.dev/ttl-seconds'] = '600';
    const info = await (await provider.instances.getById('sb-1'))!.getInfo();
    expect(info).toMatchObject({ status: 'stopped', timeout: 600_000, provider: 'zeish' });
  });
});

describe('runCommand', () => {
  const run = async (result: object, chunks: Uint8Array[] = [], options = {}) => {
    const { provider, box } = setup();
    box.exec.run.mockImplementation((async (_command: string, o: { onOutput: (event: object) => void }) => {
      for (const data of chunks) o.onOutput({ kind: 'output', stream: 'stdout', data, offset: 0 });
      return exited(result);
    }) as never);
    return (await provider.instances.create()).runCommand('cmd', options);
  };

  it.each([
    [{ exitCode: 3 }, 3],
    [{ state: 'timed_out', exitCode: 0 }, 124],
    [{ state: 'signaled', exitCode: 0, signal: 9 }, 137],
    [{ state: 'failed_to_start', exitCode: 0 }, 127],
  ])('maps %j to exit code %i', async (result, code) => {
    expect((await run(result)).exitCode).toBe(code);
  });

  it('joins a character that was split over two chunks', async () => {
    const euro = bytes('€');
    const seen: string[] = [];
    const result = await run({}, [euro.slice(0, 1), euro.slice(1)], { onStdout: (text: string) => seen.push(text) });
    expect(result.stdout).toBe('€');
    expect(seen).toEqual(['€']);
  });

  it('does not pass off cut output as complete', async () => {
    await expect(run({ truncated: true })).rejects.toThrow(/8 MiB/);
  });
});

describe('getUrl', () => {
  const url = async (options: object, ingress: object[] = []) => {
    const { provider, box } = setup();
    box.proto.ingress = ingress;
    const sandbox = await provider.instances.create();
    return { box, url: await sandbox.getUrl({ port: 3000, ...options }) };
  };

  it('keeps a new port private and returns the sign-in link', async () => {
    const result = await url({});
    expect(result.box.addPort).toHaveBeenCalledWith(3000, { access: 'org' });
    expect(result.url).toBe('https://demo-3000.example/_zeish/auth?code=c1');
  });

  it('returns a plain URL for a public port', async () => {
    const result = await url({ public: true });
    expect(result.box.addPort).toHaveBeenCalledWith(3000, { access: 'public' });
    expect(result.url).toBe('https://demo-3000.example');
  });

  it('puts the code in a private WebSocket URL', async () => {
    expect((await url({ protocol: 'wss' })).url).toBe('wss://demo-3000.example/?token=c1');
  });

  it('changes access only when asked to', async () => {
    const port = { internalPort: 3000, externalPort: 8443, protocol: 1, accessPolicy: 2 };
    const kept = await url({}, [port]);
    expect(kept.url).toBe('https://demo-3000.example');
    expect(kept.box.sharePort).not.toHaveBeenCalled();
    const closed = await url({ public: false }, [port]);
    expect(closed.box.sharePort).toHaveBeenCalledWith(8443, 'org');
    expect(closed.box.addPort).not.toHaveBeenCalled();
  });
});

describe('lifecycle', () => {
  it('waits for the sandbox after resume', async () => {
    const { provider, box } = setup();
    const sandbox = await provider.instances.create();
    await sandbox.pause!();
    await sandbox.resume!();
    expect(box.waitReady).toHaveBeenCalled();
  });

  it('deletes a snapshot through the sandbox it came from', async () => {
    const other = fakeSandbox('a');
    const owner = fakeSandbox('b', { snapshots: vi.fn(async () => [{ id: 'snap-1' }]) });
    const { provider } = setup(other, owner);
    await provider.snapshot!.delete('snap-1');
    expect(owner.deleteSnapshot).toHaveBeenCalledWith('snap-1');
    expect(other.deleteSnapshot).not.toHaveBeenCalled();
    await expect(provider.snapshot!.delete('snap-2')).rejects.toThrow(/not found/);
  });
});

describe('metadata', () => {
  it('declares what the provider does', () => {
    const { provider } = setup();
    const metadata = zeishMetadata();
    expect(metadata.sandbox.lifetime).toEqual({ maxMs: MAX_LIFETIME_MS, extendable: false });
    expect(provider.instances.lifetime).toEqual(metadata.sandbox.lifetime);
    expect(metadata.sizes.resolve('lg').status).toBe('supported');
    expect(metadata.sizes.resolve('xl').status).toBe('unknown');
    expect(metadata.sizes.resolve('md', { snapshotId: 's' }).status).toBe('unsupported');
  });
});
