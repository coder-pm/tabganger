import './offline.ts'
import { join } from 'node:path'

/** The sandbox of the browser can't start in some containers. It stays on unless this is set. */
export const SANDBOX = process.env.TABGANGER_TEST_NO_SANDBOX !== '1'

export const BROWSERS_DIR =
  process.env.TABGANGER_TEST_BROWSERS_DIR ?? join(import.meta.dirname, '../../../.tabganger/browsers')

export const TOKEN = 'test-token-0123456789-0123456789-0123456789'
