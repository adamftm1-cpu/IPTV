export const MAX_AUTOMATIC_TRANSCODE_RECOVERY_ATTEMPTS = 2
export const MIN_EARLY_EOF_REMAINING_SECONDS = 30

export function isClearlyPrematureTranscodeEnd(remainingDurationSeconds: number): boolean {
  return Number.isFinite(remainingDurationSeconds)
    && remainingDurationSeconds > MIN_EARLY_EOF_REMAINING_SECONDS
}

export function canAutomaticallyRecoverTranscode(
  inputTruncated: boolean,
  remainingDurationSeconds: number,
  retryCount: number,
): boolean {
  return Number.isInteger(retryCount)
    && retryCount >= 0
    && retryCount < MAX_AUTOMATIC_TRANSCODE_RECOVERY_ATTEMPTS
    && (inputTruncated || isClearlyPrematureTranscodeEnd(remainingDurationSeconds))
}
