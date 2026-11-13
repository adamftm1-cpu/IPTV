import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import {
  canAutomaticallyResumeTruncatedTranscode,
  MAX_AUTOMATIC_TRUNCATED_READ_RETRIES,
} from '../src/shared/playbackRecoveryPolicy.ts'

test('resumes only a confirmed truncated transcode while retry capacity remains', () => {
  assert.equal(canAutomaticallyResumeTruncatedTranscode(false, 0), false)
  assert.equal(canAutomaticallyResumeTruncatedTranscode(true, 0), true)
  assert.equal(canAutomaticallyResumeTruncatedTranscode(true, 1), true)
  assert.equal(canAutomaticallyResumeTruncatedTranscode(true, MAX_AUTOMATIC_TRUNCATED_READ_RETRIES), false)
})

test('does not resume for invalid retry counts', () => {
  assert.equal(canAutomaticallyResumeTruncatedTranscode(true, -1), false)
  assert.equal(canAutomaticallyResumeTruncatedTranscode(true, Number.NaN), false)
})
