---
description: >-
  Zeish provider for ComputeSDK - Linux microVM sandboxes with streaming commands,
  memory-preserving pause and resume, snapshots and preview URLs.
layout:
  width: default
  title:
    visible: true
  description:
    visible: false
  tableOfContents:
    visible: true
  outline:
    visible: true
  pagination:
    visible: true
  metadata:
    visible: true
  tags:
    visible: true
  actions:
    visible: true
---

# Zeish

[Zeish](https://zei.sh) provider for ComputeSDK - Linux microVM sandboxes with streaming commands, memory-preserving pause and resume, snapshots you can start many sandboxes from, and preview URLs.

## Installation & Setup

```bash
npm install computesdk @computesdk/zeish
```

Needs Node.js 22.12 or later.

## Credentials

Create an API key on the **API Keys** page of the Zeish dashboard, and pick a template on its **Templates** page.

```bash
ZEISH_API_KEY=zeish_live_...
ZEISH_TEMPLATE_ID=your_template_id
```

## Usage

```typescript
import { zeish } from '@computesdk/zeish';

const compute = zeish({
  apiKey: process.env.ZEISH_API_KEY,
  templateId: process.env.ZEISH_TEMPLATE_ID,
});

const sandbox = await compute.instances.create({ timeout: 10 * 60_000 });

const result = await sandbox.runCommand('uname -a');
console.log(result.stdout);

await sandbox.runCommand('for i in 1 2 3; do echo $i; sleep 1; done', {
  onStdout: (text) => process.stdout.write(text),
});

await sandbox.filesystem.writeFile('/tmp/hello.txt', 'Hello from Zeish');
console.log(await sandbox.filesystem.readFile('/tmp/hello.txt'));

await sandbox.destroy();
```

## Configuration

```typescript
interface ZeishConfig {
  /** Zeish API key. Falls back to ZEISH_API_KEY. */
  apiKey?: string;
  /** Zeish API URL. Falls back to ZEISH_API_URL, then https://api.zei.sh. */
  apiUrl?: string;
  /** Default template. Falls back to ZEISH_TEMPLATE_ID. */
  templateId?: string;
  /** Default lifetime in ms, up to 24 hours. Unset: sandboxes run until destroyed. */
  timeout?: number;
  /** How long a create or resume waits for the sandbox, in ms. Default 300000. */
  readyTimeoutMs?: number;
  /** An existing @zeish/sdk client to use instead. */
  client?: Zeish;
}
```

| Create option | Meaning |
| --- | --- |
| `templateId`, `snapshotId` | What to start from. Pass one. |
| `timeout` | Lifetime in ms, up to 24 hours. Zeish deletes the sandbox when it ends, and it can't be extended. Such a sandbox has no persistent volume. |
| `sizeClass` | See below. |
| `cpu`, `memory` | Cores and MiB. Default: the template's. |
| `name`, `metadata` | Name and labels. Values that aren't strings are stored as JSON. |
| `envs` | Set for every command run through the returned sandbox object. They are not stored, so `getById` returns a sandbox without them. |

`image` and `volumes` are refused.

## Standard sizes

| `sizeClass` | Shape |
| --- | --- |
| `xs` | 1 vCPU, 1 GiB |
| `sm` | 1 vCPU, 2 GiB |
| `md` | 2 vCPU, 4 GiB |
| `lg` | 4 vCPU, 8 GiB |
| `xl`, `2xl`, `3xl` | `unknown`: depends on your organization's limits. Pass `cpu` and `memory`. |

A snapshot keeps its size, so `sizeClass` is refused with `snapshotId`.

## Ports

Ports are private to your organization unless you ask for a public one:

```typescript
// Anyone with the URL can open it.
const url = await sandbox.getUrl({ port: 3000, public: true });

// A sign-in link for a browser. It works once, within an hour.
const link = await sandbox.getUrl({ port: 3000 });

// A private WebSocket. The URL holds an access code that is valid for an hour.
const socket = await sandbox.getUrl({ port: 9222, protocol: 'wss' });
```

`getUrl` exposes the port first if needed. Without `public`, it leaves the access of a port that is already exposed as it is.

## Snapshots

```typescript
const snapshot = await compute.snapshot.create(sandbox.instanceId, { name: 'deps-installed' });
const copy = await compute.instances.create({ snapshotId: snapshot.id });
```

The source sandbox is suspended while the snapshot is taken, and then continues. Zeish keeps snapshots under their source sandbox, so list and delete them while it exists. Listing without an `instanceId`, and deleting, look through all your sandboxes.

## Limits

- A command returns at most 8 MiB of output. `runCommand` throws if there is more. Redirect it to a file, or use `startProcess`.
- A command stopped by its `timeout` has exit code 124.
- `startProcess` can send `SIGTERM` (default), `SIGKILL`, `SIGINT`, `SIGHUP` and `SIGQUIT`.
- The filesystem methods use a shell and `base64` in the sandbox, so they need a Linux template.
