// Transport only: callers must resolve a trusted recipient and reserve a durable
// attempt before invoking this adapter. Never call it from an HTTP request handler.
const beforeCall = code => Object.assign(new Error(code), { code, submitted: false })
const uncertain = () => Object.assign(new Error('EVOLUTION_RESULT_UNCERTAIN'), {
  code: 'EVOLUTION_RESULT_UNCERTAIN', submitted: true,
})

export class ScheduleEvolutionInviteAdapter {
  constructor({ baseUrl, instance, apiKey, fetchImpl = fetch, timeoutMs = 5000 } = {}) {
    this.baseUrl = baseUrl
    this.instance = instance
    this.apiKey = apiKey
    this.fetchImpl = fetchImpl
    this.timeoutMs = timeoutMs
  }

  async send({ number, link } = {}) {
    // Fail closed until the installation and its REST contract are approved.
    if (!this.baseUrl || !this.instance || !this.apiKey || !Number.isSafeInteger(this.timeoutMs) ||
      this.timeoutMs < 1 || !/^\d{8,15}$/.test(number ?? '') ||
      !/^https:\/\/t\.me\/[A-Za-z0-9_]{5,32}\?start=[A-Za-z0-9_-]{32,128}$/.test(link ?? '')) {
      throw beforeCall('EVOLUTION_SEND_NOT_CONFIGURED')
    }
    let endpoint
    try {
      const base = new URL(this.baseUrl)
      if (base.protocol !== 'https:' || base.username || base.password || base.search || base.hash ||
        !/^[A-Za-z0-9_-]+$/.test(this.instance)) throw new Error('invalid configuration')
      endpoint = new URL(`message/sendText/${encodeURIComponent(this.instance)}`, `${base.href.replace(/\/?$/, '/')}`)
    } catch {
      throw beforeCall('EVOLUTION_SEND_NOT_CONFIGURED')
    }
    try {
      const response = await this.fetchImpl(endpoint, {
        method: 'POST',
        headers: { apikey: this.apiKey, 'content-type': 'application/json' },
        body: JSON.stringify({ number, text: `Para ativar seu acesso ao Telegram, abra: ${link}` }),
        signal: AbortSignal.timeout(this.timeoutMs),
      })
      // A non-success response can still follow a submitted request. Do not retry
      // without independent reconciliation, and never echo provider responses.
      if (!response.ok) throw uncertain()
      return { state: 'ACCEPTED_TECHNICAL', delivered: false }
    } catch {
      throw uncertain()
    }
  }
}