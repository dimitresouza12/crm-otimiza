import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { createEvolutionInstance, evolutionLogout, evolutionQr, evolutionSendText, evolutionState, ensureEvolutionLeanSettings, setEvolutionWebhook } from './evolution.js'

const originalFetch = globalThis.fetch
const originalUrl = process.env.EVOLUTION_API_URL
const originalKey = process.env.EVOLUTION_API_KEY

after(() => {
  globalThis.fetch = originalFetch
  if (originalUrl === undefined) delete process.env.EVOLUTION_API_URL
  else process.env.EVOLUTION_API_URL = originalUrl
  if (originalKey === undefined) delete process.env.EVOLUTION_API_KEY
  else process.env.EVOLUTION_API_KEY = originalKey
})

test('cria instância isolada, configura eventos, gera QR local e consulta estado', async () => {
  process.env.EVOLUTION_API_URL = 'https://evolution.test'
  process.env.EVOLUTION_API_KEY = 'global-test-key'
  const calls: Array<{ url: string; method: string; apikey: string; body: Record<string, unknown> | null }> = []
  globalThis.fetch = async (input, init) => {
    const url = String(input)
    const headers = new Headers(init?.headers)
    calls.push({ url, method: init?.method ?? 'GET', apikey: headers.get('apikey') ?? '', body: init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : null })
    if (url.endsWith('/instance/connectionState/canal-1')) return Response.json({ instance: { state: 'open' } })
    if (url.endsWith('/instance/connect/canal-1')) return Response.json({ code: '2@codigo-de-pareamento' })
    return Response.json({ ok: true })
  }

  await createEvolutionInstance('canal-1', 'token-do-canal')
  await setEvolutionWebhook('canal-1', 'token-do-canal', 'https://crm.test/webhooks/evolution/id?secret=segredo')
  assert.equal(await evolutionState('canal-1', 'token-do-canal'), 'open')
  assert.match(await evolutionQr('canal-1', 'token-do-canal'), /^data:image\/png;base64,/)
  await evolutionSendText('canal-1', 'token-do-canal', '5585999999999', 'Olá')
  await evolutionLogout('canal-1', 'token-do-canal')

  assert.equal(calls[0].apikey, 'global-test-key')
  assert.deepEqual(calls[0].body, { instanceName: 'canal-1', integration: 'WHATSAPP-BAILEYS', token: 'token-do-canal', qrcode: true })
  assert.equal(calls[1].apikey, 'token-do-canal')
  assert.deepEqual((calls[1].body?.webhook as Record<string, unknown>)?.events, ['MESSAGES_UPSERT', 'MESSAGES_UPDATE', 'CONNECTION_UPDATE', 'QRCODE_UPDATED'])
  assert.deepEqual(calls[4].body, { number: '5585999999999', text: 'Olá' })
  assert.equal(calls[5].url, 'https://evolution.test/instance/logout/canal-1')
  assert.equal(calls[5].method, 'DELETE')
})

test('deixa a instância enxuta: ignora grupos, desliga o histórico completo e preserva as outras opções', async () => {
  process.env.EVOLUTION_API_URL = 'https://evolution.test'
  process.env.EVOLUTION_API_KEY = 'global-test-key'
  const calls: Array<{ url: string; method: string; body: Record<string, unknown> | null }> = []
  let current: Record<string, unknown> = { rejectCall: true, msgCall: 'Sem ligações', groupsIgnore: false, alwaysOnline: false, readMessages: true, readStatus: false, syncFullHistory: true }
  globalThis.fetch = async (input, init) => {
    const url = String(input)
    calls.push({ url, method: init?.method ?? 'GET', body: init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : null })
    if (url.includes('/settings/find/')) return Response.json(current)
    current = { ...current, ...(JSON.parse(String(init?.body)) as Record<string, unknown>) }
    return Response.json({ ok: true })
  }
  assert.equal(await ensureEvolutionLeanSettings('canal-1', 'token-do-canal'), true)
  const set = calls.find((call) => call.url.includes('/settings/set/'))
  assert.deepEqual(set?.body, { rejectCall: true, msgCall: 'Sem ligações', groupsIgnore: true, alwaysOnline: false, readMessages: true, readStatus: false, syncFullHistory: false })
  // Segunda chamada: já está enxuta, não grava de novo.
  const before = calls.length
  assert.equal(await ensureEvolutionLeanSettings('canal-1', 'token-do-canal'), false)
  assert.equal(calls.length, before + 1)
})
