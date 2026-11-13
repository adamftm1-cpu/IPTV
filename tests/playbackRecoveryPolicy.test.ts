import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import {
  canAutomaticallyRecoverTranscode,
  isClearlyPrematureTranscodeEnd,
  MAX_AUTOMATIC_TRANSCODE_RECOVERY_ATTEMPTS,
} from '../src/shared/playbackRecoveryPolicy.ts'

test('recovers confirmed truncation and clearly premature clean EOF while capacity remains', () => {
  assert.equal(canAutomaticallyRecoverTranscode(false, 0, 0), false)
  assert.equal(canAutomaticallyRecoverTranscode(true, 0, 0), true)
  assert.equal(canAutomaticallyRecoverTranscode(false, 31, 0), true)
  assert.equal(canAutomaticallyRecoverTranscode(false, 30, 0), false)
  assert.equal(canAutomaticallyRecoverTranscode(true, 0, 1), true)
  assert.equal(canAutomaticallyRecoverTranscode(false, 31, MAX_AUTOMATIC_TRANSCODE_RECOVERY_ATTEMPTS), false)
})

test('does not recover when the expected remaining time is unknown or retry count is invalid', () => {
  assert.equal(isClearlyPrematureTranscodeEnd(Number.NaN), false)
  assert.equal(isClearlyPrematureTranscodeEnd(Number.POSITIVE_INFINITY), false)
  assert.equal(canAutomaticallyRecoverTranscode(false, Number.NaN, 0), false)
  assert.equal(canAutomaticallyRecoverTranscode(true, 0, -1), false)
  assert.equal(canAutomaticallyRecoverTranscode(true, 0, Number.NaN), false)
})
