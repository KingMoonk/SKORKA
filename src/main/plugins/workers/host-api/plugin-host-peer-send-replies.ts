const MAX_REMOTE_REASON_CHARS = 300

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function readJsonString(value: unknown, key: string): string | undefined {
  if (!isRecord(value)) {
    return undefined
  }
  const field = value[key]
  return typeof field === 'string' && field.length > 0 ? field : undefined
}

function errorCode(error: unknown): string | undefined {
  const cause = error instanceof Error ? error.cause : undefined
  return isRecord(cause) && typeof cause.code === 'string' ? cause.code : undefined
}

/** `fetch` says only "fetch failed"; the person sending needs to know what to check. */
export function describeUnreachablePeer(who: string, baseUrl: string, error: unknown): Error {
  if (errorCode(error) === 'UND_ERR_HEADERS_TIMEOUT') {
    return new Error(
      `${who} did not answer in time. They may still be deciding whether to allow your message: ask them, then send again.`
    )
  }
  return new Error(
    `Could not reach ${who} at ${baseUrl}. Check that SKORKA is open on their computer with the Skorka Skynet plugin turned on, that Tailscale is connected on both computers, and that their firewall allowed SKORKA.`
  )
}

/** The receiver's own words for a refusal, when it sent any. */
export async function readRemoteRefusal(response: Response): Promise<string | undefined> {
  const body = await response.text().catch(() => '')
  let reason: string | undefined
  try {
    reason = readJsonString(JSON.parse(body), 'error')
  } catch {
    reason = undefined
  }
  const text = (reason ?? body).trim()
  return text ? text.slice(0, MAX_REMOTE_REASON_CHARS) : undefined
}
