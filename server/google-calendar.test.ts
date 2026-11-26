import assert from 'node:assert/strict'
import test from 'node:test'
import { appointmentKinds, eventFor, freeSlots, localTime, weekdayOf } from './google-calendar.js'

const periods = [{ start: '08:00', end: '12:00' }, { start: '14:00', end: '18:00' }]
const at = (hhmm: string) => localTime('2026-12-01', hhmm)
const hours = (slots: string[]) => slots.map((slot) => new Date(new Date(slot).getTime() - 3 * 3_600_000).toISOString().slice(11, 16))

test('horário de Brasília (UTC-3) e dia da semana sem depender do servidor', () => {
  assert.equal(at('09:00').toISOString(), '2026-12-01T12:00:00.000Z')
  assert.equal(weekdayOf('2026-12-01'), 2) // terça
  assert.equal(weekdayOf('2026-11-29'), 0) // domingo
})

test('horários livres seguem o expediente, com intervalo de almoço', () => {
  const slots = freeSlots({ date: '2026-12-01', periods, durationMin: 60, busy: [], now: new Date('2026-11-30T12:00:00Z') })
  assert.deepEqual(hours(slots), ['08:00', '09:00', '10:00', '11:00', '14:00', '15:00', '16:00', '17:00'])
})

test('compromissos já marcados (no CRM ou no Google) escondem os horários que cruzam', () => {
  const busy = [{ start: at('09:30'), end: at('10:30') }, { start: at('14:00'), end: at('18:00') }]
  const slots = freeSlots({ date: '2026-12-01', periods, durationMin: 60, stepMin: 30, busy, now: new Date('2026-11-30T12:00:00Z') })
  // 09:00 (dura até 10:00) cruza com o compromisso das 09:30, então não aparece
  assert.deepEqual(hours(slots), ['08:00', '08:30', '10:30', '11:00'])
})

test('não oferece horário no passado nem em cima da hora', () => {
  const now = at('09:10') // 12:10 UTC
  const slots = freeSlots({ date: '2026-12-01', periods, durationMin: 30, busy: [], now, leadMin: 30 })
  assert.equal(hours(slots)[0], '10:00') // 09:30 já está a menos de 30 min de agora
})

test('dia sem expediente não tem horário', () => {
  assert.deepEqual(freeSlots({ date: '2026-12-01', periods: [], durationMin: 30, busy: [] }), [])
})

test('evento do Google leva nome, telefone e observação', () => {
  const event = eventFor({ kind: 'exame', contactName: 'Maria Souza', phone: '5585999998888', notes: 'Trazer pedido médico', start: at('10:00'), durationMin: 45, crmUrl: 'https://crm.exemplo.com' })
  assert.equal(event.summary, 'Exame: Maria Souza')
  assert.match(event.description, /WhatsApp: \+5585999998888/)
  assert.match(event.description, /Trazer pedido médico/)
  assert.equal(event.end.getTime() - event.start.getTime(), 45 * 60_000)
  assert.equal(eventFor({ kind: 'outro', contactName: null, phone: null, title: 'Retorno da Ana', start: at('08:00'), durationMin: 30 }).summary, 'Retorno da Ana')
  assert.deepEqual(Object.keys(appointmentKinds), ['consulta', 'exame', 'reuniao', 'outro'])
})
