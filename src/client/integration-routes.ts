import { discoverHarnesses, githubAuthStatus, ProviderKeyStore, startGithubLogin } from './integrations.ts'

export function createIntegrationRoutes(keys: ProviderKeyStore, configured: string[] = []) {
  return async (request: Request): Promise<Response | undefined> => {
    const url = new URL(request.url)
    if (!url.pathname.startsWith('/api/integrations/')) return undefined
    const json = (value: unknown, status = 200) => Response.json(value, { status, headers: { 'cache-control': 'no-store' } })
    try {
      if (url.pathname === '/api/integrations/harnesses' && request.method === 'GET') return json({ harnesses: await discoverHarnesses(configured) })
      if (url.pathname === '/api/integrations/github' && request.method === 'GET') return json(await githubAuthStatus())
      if (url.pathname === '/api/integrations/github/login' && request.method === 'POST') return json(await startGithubLogin(), 202)
      if (url.pathname === '/api/integrations/providers' && request.method === 'GET') return json({ providers: keys.list() })
      const match = /^\/api\/integrations\/providers\/([a-z][a-z0-9_-]{0,31})$/.exec(url.pathname)
      if (match && request.method === 'DELETE') return json({ deleted: keys.delete(match[1]!) })
      if (url.pathname === '/api/integrations/providers' && request.method === 'POST') {
        const body = await request.json() as Record<string, unknown>
        if (Object.keys(body).some(key => !['provider', 'key', 'model'].includes(key)) || typeof body.provider !== 'string' || typeof body.key !== 'string' || (body.model !== undefined && typeof body.model !== 'string')) return json({ error: 'Invalid provider configuration.' }, 400)
        return json(keys.set(body.provider, body.key, body.model as string | undefined), 201)
      }
      return json({ error: 'Integration route not found.' }, 404)
    } catch (error) { return json({ error: error instanceof Error ? error.message : 'Integration request failed.' }, 400) }
  }
}
