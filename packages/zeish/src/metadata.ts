/**
 * What Zeish declares (sizes, lifetime, pause, command limit) without loading
 * `@zeish/sdk`. `index.ts` passes these to `defineProvider`, and
 * `@computesdk/zeish/metadata` publishes them for callers that only size or
 * route. Keep SDK imports out of this file, except types.
 */

import { createInstanceSizeManager, createRegionManager, InstanceSizeError } from '@computesdk/provider';
import type {
  DeclaredCommandLimit,
  DeclaredLifetime,
  InstanceSizeManager,
  InstanceSizeResolver,
  LifetimeCapabilities,
  PauseCapabilities,
  RegionManager,
} from '@computesdk/provider';
import type { Zeish } from '@zeish/sdk';

export interface ZeishConfig {
  /** Zeish API key (`zeish_live_...`). Falls back to `ZEISH_API_KEY`. */
  apiKey?: string;
  /** Zeish API URL. Falls back to `ZEISH_API_URL`, then `https://api.zei.sh`. */
  apiUrl?: string;
  /** Template for creates that pass no `templateId` or `snapshotId`. Falls back to `ZEISH_TEMPLATE_ID`. */
  templateId?: string;
  /** Default lifetime of new sandboxes in ms, up to 24 hours. Unset: they run until destroyed. */
  timeout?: number;
  /** How long a create or resume waits for the sandbox to accept commands, in ms. Default 300000. */
  readyTimeoutMs?: number;
  /** Use this `@zeish/sdk` client instead of making one from the options above. */
  client?: Zeish;
}

/** An ephemeral sandbox lives at most 86400 seconds (`MAX_TTL` in `@zeish/sdk`). */
export const MAX_LIFETIME_MS = 24 * 60 * 60_000;

/**
 * The longest `timeout` Zeish enforces. Without a `timeout` a sandbox has no
 * deadline: https://zei.sh/docs
 */
export const zeishLifetime = { maxMs: MAX_LIFETIME_MS } as const satisfies DeclaredLifetime;

/** Zeish documents no limit for one command, and neither the SDK nor this adapter sets one. */
export const zeishCommandLimit: DeclaredCommandLimit = { unknown: true };

/** Pause keeps the guest's memory and processes. */
export const zeishPauseCapabilities: PauseCapabilities = { memory: true };

const NATIVE_SIZE_KEYS = ['cpu', 'cpus', 'vcpus', 'memory', 'memoryMiB', 'memMiB', 'memoryMb'] as const;
const LARGEST_DECLARED_VCPUS = 4;

/** `cpu` (cores) and `memory` (MiB) override the template's shape on create. */
export const zeishSizes: InstanceSizeResolver<ZeishConfig> = (_config, profile, options) => {
  if (NATIVE_SIZE_KEYS.some((key) => options?.[key] !== undefined)) {
    throw new InstanceSizeError('conflict', 'cannot combine sizeClass with native cpu or memory options');
  }
  if (options?.snapshotId !== undefined) {
    return { status: 'unsupported', reason: 'A Zeish snapshot restores with the CPU and memory it was taken with.' };
  }
  if (profile.vcpus > LARGEST_DECLARED_VCPUS) {
    return {
      status: 'unknown',
      reason: `Zeish publishes no maximum size, and larger sandboxes depend on the organization's limits. Pass native cpu and memory instead of sizeClass ${profile.sizeClass}.`,
    };
  }
  return {
    status: 'supported',
    resolved: { vcpus: profile.vcpus, memoryMiB: profile.memoryMiB },
    nativeOptions: { cpu: profile.vcpus, memory: profile.memoryMiB },
  };
};

/** The declarations of `zeish(config)` without loading `@zeish/sdk`. */
export function zeishMetadata(config: ZeishConfig = {}): {
  readonly name: string;
  readonly sizes: InstanceSizeManager;
  readonly regions: RegionManager;
  readonly sandbox: {
    readonly lifetime: LifetimeCapabilities;
    readonly pause: PauseCapabilities;
    readonly commandLimit: DeclaredCommandLimit;
  };
} {
  return {
    name: 'zeish',
    sizes: createInstanceSizeManager(config, zeishSizes),
    regions: createRegionManager(config),
    sandbox: {
      lifetime: { ...zeishLifetime, extendable: false },
      pause: zeishPauseCapabilities,
      commandLimit: zeishCommandLimit,
    },
  };
}
