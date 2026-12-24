/**
 * Zeish provider: maps ComputeSDK onto `@zeish/sdk`, which owns the wire
 * protocol, retries, access tokens and readiness.
 */

import { constants } from 'node:os';
import { defineProvider, lifetimeSeconds } from '@computesdk/provider';
import type {
  CommandResult,
  CreateInstanceOptions,
  InstanceInfo,
  ProcessHandle,
  RunCommandOptions,
  Snapshot,
  StartProcessOptions,
} from 'computesdk';
import { NotFoundError, SnapshotSource, Zeish } from '@zeish/sdk';
import type { ExecEvent, ExecResult, Sandbox, SignalName, SnapshotInfo } from '@zeish/sdk';
import { zeishCommandLimit, zeishLifetime, zeishPauseCapabilities, zeishSizes } from './metadata';
import type { ZeishConfig } from './metadata';

export {
  MAX_LIFETIME_MS,
  zeishCommandLimit,
  zeishLifetime,
  zeishMetadata,
  zeishPauseCapabilities,
  zeishSizes,
} from './metadata';
export type { ZeishConfig } from './metadata';

export interface ZeishSnapshot extends Snapshot {
  name: string;
  /** The sandbox the snapshot was taken from. */
  sandboxId: string;
  status: string;
}

/** The label in which `@zeish/sdk` records a sandbox's lifetime. */
const TTL_LABEL = 'zeish.dev/ttl-seconds';
/** The longest a preview code can live. */
const PREVIEW_TTL_SECONDS = 3600;
const PARALLEL_REQUESTS = 8;
/** `IngressProtocol.UDP` and `IngressAccessPolicy.PUBLIC` in Zeish's API. */
const INGRESS_UDP = 2;
const INGRESS_PUBLIC = 2;

const clients = new WeakMap<ZeishConfig, Zeish>();

function getClient(config: ZeishConfig): Zeish {
  if (config.client) return config.client;
  const cached = clients.get(config);
  if (cached) return cached;
  const apiKey = config.apiKey || process.env.ZEISH_API_KEY;
  if (!apiKey) {
    throw new Error(
      'Missing Zeish API key.\n\n' +
        'Create one on the API Keys page of the Zeish dashboard.\n' +
        'Then pass it: zeish({ apiKey: "zeish_live_..." })\n' +
        'Or set ZEISH_API_KEY in your environment.',
    );
  }
  const client = new Zeish({ apiKey, apiUrl: config.apiUrl, readyTimeoutMs: config.readyTimeoutMs });
  clients.set(config, client);
  return client;
}

/** `fn` of every item, a few at a time. Items that no longer exist are left out. */
async function mapExisting<T, R>(items: readonly T[], fn: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = [];
  for (let i = 0; i < items.length; i += PARALLEL_REQUESTS) {
    const batch = await Promise.all(
      items.slice(i, i + PARALLEL_REQUESTS).map(async (item) => {
        try {
          return [await fn(item)];
        } catch (error) {
          if (error instanceof NotFoundError) return [];
          throw error;
        }
      }),
    );
    results.push(...batch.flat());
  }
  return results;
}

async function allSandboxes(config: ZeishConfig): Promise<Sandbox[]> {
  const { sandboxes } = getClient(config);
  const infos = await sandboxes.list({ limit: Infinity });
  return mapExisting(infos, (info) => sandboxes.get(info.id));
}

async function create(config: ZeishConfig, options: CreateInstanceOptions = {}): Promise<Sandbox> {
  if (options.image !== undefined) {
    throw new Error('Zeish creates sandboxes from templates, not images. Create a template from the image and pass templateId.');
  }
  if (options.volumes?.length) {
    throw new Error('The Zeish provider does not support volumes yet.');
  }
  if (options.snapshotId !== undefined && options.templateId !== undefined) {
    throw new Error('Pass templateId or snapshotId to Zeish, not both.');
  }
  const template = options.templateId ?? config.templateId ?? process.env.ZEISH_TEMPLATE_ID;
  if (options.snapshotId === undefined && !template) {
    throw new Error(
      'Zeish needs a template. Pass create({ templateId }), set zeish({ templateId }), or set ZEISH_TEMPLATE_ID.',
    );
  }
  const timeout = options.timeout ?? config.timeout;
  if (options.ephemeral === false && timeout !== undefined) {
    throw new Error('Only ephemeral Zeish sandboxes have a lifetime. Drop timeout or ephemeral: false.');
  }

  options.signal?.throwIfAborted();
  const sandbox = await getClient(config).sandboxes.create({
    ...(options.snapshotId === undefined ? { template } : { source: new SnapshotSource(options.snapshotId) }),
    name: options.name,
    cpu: options.cpu ?? options.cpus ?? options.vcpus,
    memoryMb: options.memory ?? options.memoryMiB ?? options.memMiB ?? options.memoryMb,
    labels: Object.fromEntries(
      Object.entries(options.metadata ?? {})
        .filter(([, value]) => value !== undefined)
        .map(([key, value]) => [key, typeof value === 'string' ? value : JSON.stringify(value)]),
    ),
    ...(timeout !== undefined ? { ephemeral: true, ttl: lifetimeSeconds(timeout) } : { ephemeral: options.ephemeral }),
  });
  if (options.signal?.aborted) {
    await sandbox.destroy();
    options.signal.throwIfAborted();
  }
  // Zeish has no create-time environment, so every command of this handle gets it.
  Object.assign(sandbox.exec.defaults.env, options.envs);
  return sandbox;
}

function signalName(signal: number): string | null {
  return Object.entries(constants.signals).find(([, value]) => value === signal)?.[0] ?? null;
}

type Exited = Pick<ExecResult, 'state' | 'exitCode' | 'signal'>;

/** The exit code a shell would report: 124 for a timeout, 128 + n for signal n. */
function exitCodeOf({ state, exitCode, signal }: Exited): number {
  if (state === 'exited') return exitCode;
  if (state === 'timed_out') return 124;
  if (state === 'signaled') return 128 + signal;
  return exitCode || 127;
}

/** Decodes output as it arrives. A character can be split over two chunks. */
function outputDecoder(options: Pick<RunCommandOptions, 'onStdout' | 'onStderr'>) {
  const streams = {
    stdout: { decoder: new TextDecoder(), emit: options.onStdout },
    stderr: { decoder: new TextDecoder(), emit: options.onStderr },
  };
  const output = { stdout: '', stderr: '' };
  const push = (name: 'stdout' | 'stderr', data?: Uint8Array) => {
    const { decoder, emit } = streams[name];
    const text = decoder.decode(data, { stream: data !== undefined });
    if (!text) return;
    output[name] += text;
    emit?.(text);
  };
  return {
    output,
    write: (event: Extract<ExecEvent, { kind: 'output' }>) => push(event.stream, event.data),
    end: () => {
      push('stdout');
      push('stderr');
    },
  };
}

async function runCommand(sandbox: Sandbox, command: string, options: RunCommandOptions = {}): Promise<CommandResult> {
  const startedAt = Date.now();
  const execOptions = { cwd: options.cwd, env: options.env, timeoutMs: options.timeout };
  if (options.background) {
    await sandbox.exec.start(command, execOptions);
    return { stdout: '', stderr: '', exitCode: 0, durationMs: Date.now() - startedAt };
  }

  const decoded = outputDecoder(options);
  const result = await sandbox.exec.run(command, { ...execOptions, onOutput: decoded.write });
  decoded.end();
  if (result.truncated) {
    throw new Error(
      `The command ended with exit code ${exitCodeOf(result)}, but Zeish returns at most 8 MiB of output per command. ` +
        'Redirect the output to a file, or use startProcess().',
    );
  }
  return { ...decoded.output, exitCode: exitCodeOf(result), durationMs: Date.now() - startedAt };
}

async function startProcess(sandbox: Sandbox, command: string, options: StartProcessOptions): Promise<ProcessHandle> {
  const startedAt = Date.now();
  const execution = await sandbox.exec.start(command, { cwd: options.cwd, env: options.env });
  // Zeish always opens stdin. Without this, a command that reads it would never end.
  if (!options.stdin) {
    await execution.closeStdin().catch(async (error: unknown) => {
      if ((await execution.status()).state === 'running') throw error;
    });
  }

  const decoded = outputDecoder(options);
  let ended: { exitCode: number; signal: string | null } | undefined;
  const done = (async () => {
    for await (const event of execution.attach()) {
      if (event.kind === 'output') decoded.write(event);
      if (event.kind !== 'exited') continue;
      decoded.end();
      ended = {
        exitCode: exitCodeOf(event),
        signal: event.state === 'signaled' ? signalName(event.signal) : null,
      };
      options.onExit?.(ended);
      return { ...decoded.output, ...ended, durationMs: Date.now() - startedAt };
    }
    throw new Error(`Zeish closed the output of process ${execution.id} before it ended.`);
  })();
  // wait() reports the failure. Nobody has to call it.
  done.catch(() => undefined);

  const requireStdin = () => {
    if (!options.stdin) throw new Error('Process stdin is not open. Pass { stdin: true } to startProcess().');
  };
  return {
    pid: null,
    jobId: execution.id,
    runtime: 'native',
    write: async (data) => {
      requireStdin();
      await execution.sendInput(data);
    },
    closeStdin: async () => {
      if (options.stdin && !ended) await execution.closeStdin();
    },
    status: async () => ({
      status: ended ? 'exited' : 'running',
      exitCode: ended?.exitCode ?? null,
      signal: ended?.signal ?? null,
      ...decoded.output,
    }),
    wait: async ({ timeout } = {}) => {
      if (timeout === undefined) return done;
      let timer: NodeJS.Timeout | undefined;
      const expired = new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`Process ${execution.id} did not exit within ${timeout} ms.`)),
          timeout,
        );
      });
      return Promise.race([done, expired]).finally(() => clearTimeout(timer));
    },
    kill: async (signal = 'SIGTERM') => {
      const name = signal.toLowerCase().replace(/^sig/, '');
      if (!['term', 'kill', 'int', 'hup', 'quit'].includes(name)) {
        throw new Error(`Zeish cannot send ${signal}. Use SIGTERM, SIGKILL, SIGINT, SIGHUP or SIGQUIT.`);
      }
      if (!ended) await execution.signal(name as SignalName);
    },
  };
}

const STATUS: Record<string, InstanceInfo['status']> = {
  queued: 'running',
  creating: 'running',
  starting: 'running',
  running: 'running',
  resuming: 'running',
  pausing: 'stopped',
  paused: 'stopped',
  suspending: 'stopped',
  suspended: 'stopped',
  stopping: 'stopped',
  stopped: 'stopped',
};

async function getInfo(sandbox: Sandbox): Promise<InstanceInfo> {
  const info = await sandbox.refresh();
  return {
    id: info.id,
    provider: 'zeish',
    status: STATUS[info.status] ?? 'error',
    createdAt: new Date(info.createdAt),
    timeout: Number(info.labels[TTL_LABEL] ?? 0) * 1000,
    metadata: {
      ...info.labels,
      zeish: {
        name: info.name,
        status: info.status,
        templateId: info.templateId,
        region: info.region,
        cpu: info.cpu,
        memoryMb: info.memoryMb,
        ...(info.lastError ? { lastError: info.lastError } : {}),
      },
    },
  };
}

/**
 * Exposes the port if needed. Ports are private to the organization unless the
 * caller asks for a public one.
 */
async function getUrl(
  sandbox: Sandbox,
  options: { port: number; protocol?: string; public?: boolean },
): Promise<string> {
  const { port, protocol = 'https' } = options;
  if (!['http', 'https', 'ws', 'wss'].includes(protocol)) {
    throw new Error(`Zeish serves ports over http, https, ws and wss, not ${protocol}.`);
  }
  await sandbox.refresh();
  const exposed = sandbox.proto.ingress.find((i) => i.internalPort === port && i.protocol !== INGRESS_UDP);
  let isPublic = exposed?.accessPolicy === INGRESS_PUBLIC;
  if (!exposed) {
    isPublic = options.public ?? false;
    await sandbox.addPort(port, { access: isPublic ? 'public' : 'org' });
  } else if (options.public !== undefined && options.public !== isPublic) {
    isPublic = options.public;
    await sandbox.sharePort(exposed.externalPort || port, isPublic ? 'public' : 'org');
  }

  const preview = await sandbox.previewCode(port, { ttlSeconds: PREVIEW_TTL_SECONDS });
  const url = new URL(preview.baseUrl);
  if (isPublic) return `${protocol}://${url.host}`;
  // The edge takes the code in the URL of a WebSocket. Pages need the sign-in link.
  if (protocol.startsWith('ws')) return `${protocol}://${url.host}/?token=${encodeURIComponent(preview.code)}`;
  return preview.url;
}

function toSnapshot(info: SnapshotInfo): ZeishSnapshot {
  return {
    id: info.id,
    provider: 'zeish',
    createdAt: new Date(info.createdAt),
    name: info.name,
    sandboxId: info.sandboxId,
    status: info.status,
    metadata: { name: info.name, sandboxId: info.sandboxId, status: info.status },
  };
}

/** Create a Zeish provider. */
export const zeish = defineProvider<Sandbox, ZeishConfig, never, ZeishSnapshot>({
  name: 'zeish',
  sizes: zeishSizes,
  methods: {
    instances: {
      lifetime: zeishLifetime,
      commandLimit: zeishCommandLimit,
      pauseCapabilities: zeishPauseCapabilities,

      create: async (config, options) => {
        const sandbox = await create(config, options);
        return { instance: sandbox, instanceId: sandbox.id };
      },

      getById: async (config, instanceId) => {
        try {
          const sandbox = await getClient(config).sandboxes.get(instanceId);
          if (['destroying', 'destroyed'].includes(sandbox.info.status)) return null;
          return { instance: sandbox, instanceId: sandbox.id };
        } catch (error) {
          if (error instanceof NotFoundError) return null;
          throw error;
        }
      },

      list: async (config) =>
        (await allSandboxes(config)).map((sandbox) => ({ instance: sandbox, instanceId: sandbox.id })),

      destroy: async (config, instanceId) => {
        const sandbox = await getClient(config)
          .sandboxes.get(instanceId)
          .catch((error: unknown) => {
            if (error instanceof NotFoundError) return undefined;
            throw error;
          });
        await sandbox?.destroy();
      },

      runCommand,
      streamCommand: runCommand,
      startProcess,
      getInfo,
      getUrl,

      pause: async (sandbox) => {
        await sandbox.pause();
      },
      resume: async (sandbox) => {
        await sandbox.resume();
        await sandbox.waitReady();
      },
    },

    snapshot: {
      capabilities: { scope: 'rootfs', memory: false, destroysSource: false, source: 'kept', fork: true },

      create: async (config, instanceId, options) => {
        const sandbox = await getClient(config).sandboxes.get(instanceId);
        return toSnapshot(await sandbox.snapshot(options?.name));
      },

      list: async (config, options) => {
        const instanceId = options?.instanceId ?? options?.sandboxId;
        const sandboxes = instanceId
          ? [await getClient(config).sandboxes.get(instanceId)]
          : await allSandboxes(config);
        const snapshots = (await mapExisting(sandboxes, (sandbox) => sandbox.snapshots())).flat();
        return snapshots.slice(0, options?.limit).map(toSnapshot);
      },

      // Zeish keeps snapshots under their source sandbox, so find that first.
      delete: async (config, snapshotId) => {
        const owners = await mapExisting(await allSandboxes(config), async (sandbox) => ({
          sandbox,
          snapshots: await sandbox.snapshots(),
        }));
        const owner = owners.find(({ snapshots }) => snapshots.some((s) => s.id === snapshotId));
        if (!owner) {
          throw new Error(
            `Zeish snapshot ${snapshotId} was not found. A snapshot can only be deleted while its source sandbox exists.`,
          );
        }
        await owner.sandbox.deleteSnapshot(snapshotId);
      },
    },
  },
});
