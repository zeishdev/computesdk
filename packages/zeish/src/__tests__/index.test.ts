import { runProviderTestSuite } from '@computesdk/test-utils';
import { zeish } from '../index';

// Live runs need ZEISH_API_KEY and ZEISH_TEMPLATE_ID.
runProviderTestSuite({
  name: 'zeish',
  provider: zeish({ timeout: 15 * 60_000 }),
  supportsFilesystem: true,
  supportsGetUrl: true,
  supportsStreaming: true,
  supportsProcesses: true,
  expectProcessRuntime: { streaming: 'native', processes: 'native' },
  skipIntegration: !process.env.ZEISH_API_KEY,
});
