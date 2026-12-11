import { ASK_BRIEF_ROUTES, type AskBriefResponse, type AskBriefSettings } from '../shared/ask-briefs'

export type AskBriefsApi = {
  describe: () => Promise<AskBriefResponse>
  update: (change: Partial<AskBriefSettings>) => Promise<AskBriefResponse>
  retry: () => Promise<AskBriefResponse>
  write: (request: { paneId: string; key: string }) => Promise<void>
}

export function createAskBriefsApi(token: string, fetcher: typeof fetch = fetch): AskBriefsApi {
  const send = async <T,>(route: string, method: string, input?: object): Promise<T> => {
    const response = await fetcher(route, {
      method, credentials: 'same-origin',
      headers: {
        Accept: 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(input ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(input ? { body: JSON.stringify(input) } : {}),
    })
    const body = await response.json().catch(() => ({})) as T & { error?: string }
    if (!response.ok) throw new Error(body.error ?? `Ask briefs request returned ${response.status}`)
    return body
  }
  return {
    describe: () => send(ASK_BRIEF_ROUTES.settings, 'GET'),
    update: (change) => send(ASK_BRIEF_ROUTES.settings, 'PUT', change),
    retry: () => send(ASK_BRIEF_ROUTES.retry, 'POST', {}),
    write: async (request) => { await send(ASK_BRIEF_ROUTES.write, 'POST', request) },
  }
}
