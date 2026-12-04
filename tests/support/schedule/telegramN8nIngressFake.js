import { createHash, timingSafeEqual } from 'node:crypto'

// Test-only facsimile of the FIRST step of a dedicated n8n activation workflow.
// This module is never imported by the API; a passed check is not Telegram proof.
export async function relayTelegramContact({ headers = {}, update, token, llmOutput, webhookSecret,
  machineKey, apiUrl, fetchImpl = fetch }) {
  const received = headers['x-telegram-bot-api-secret-token']
  const valid = value => typeof value === 'string' && /^[A-Za-z0-9_-]{32,256}$/.test(value)
  if (!valid(webhookSecret) || !valid(received) ||
    !timingSafeEqual(createHash('sha256').update(webhookSecret).digest(),
      createHash('sha256').update(received).digest())) return { status: 403, forwarded: false }
  if (!valid(machineKey)) return { status: 401, forwarded: false }
  // The optional LLM output is deliberately never read. Extract from the original
  // webhook body, not from a transformed conversational or AI node.
  const raw = update?.message
  const identityUpdate = { update_id: update?.update_id, message: {
    message_id: raw?.message_id, from: { id: raw?.from?.id },
    chat: { id: raw?.chat?.id, type: raw?.chat?.type },
    contact: { user_id: raw?.contact?.user_id, phone_number: raw?.contact?.phone_number },
  } }
  const response = await fetchImpl(apiUrl, { method: 'POST', headers: {
    authorization: `Bearer ${machineKey}`, 'content-type': 'application/json',
  }, body: JSON.stringify({ token, update: identityUpdate }) })
  return { status: response.status, forwarded: true }
}