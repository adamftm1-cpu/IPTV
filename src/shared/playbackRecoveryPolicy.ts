export const MAX_AUTOMATIC_TRUNCATED_READ_RETRIES = 2

export function canAutomaticallyResumeTruncatedTranscode(
  inputTruncated: boolean,
  retryCount: number,
): boolean {
  return inputTruncated
    && Number.isInteger(retryCount)
    && retryCount >= 0
    && retryCount < MAX_AUTOMATIC_TRUNCATED_READ_RETRIES
}
