import dotenv from 'dotenv'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import readline from 'node:readline'
import { RESPONSIBLE_ADMIN_EMAIL, RESPONSIBLE_ADMIN_CONFIRMATION,
  assertResponsibleAdminEnvironment, validateResponsibleAdminProvision,
  provisionResponsibleAdmin } from '../src/app/services/Feature006ResponsibleAdminProvision.js'

function requireTerminal() {
  if (!process.stdin.isTTY || !process.stdout.isTTY || typeof process.stdin.setRawMode !== 'function')
    throw new Error('RESPONSIBLE_ADMIN_TTY_REQUIRED')
}

async function confirm() {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout })
  try { return await new Promise(resolve => rl.question(`Digite ${RESPONSIBLE_ADMIN_CONFIRMATION} para autorizar o cadastro e o mapeamento: `, resolve)) }
  finally { rl.close() }
}

// Raw terminal input does not echo, enter the shell history, or touch disk.
export async function readHiddenPassword() {
  requireTerminal()
  process.stdout.write('Senha (mínimo 6 caracteres, sem eco): ')
  return new Promise((resolve, reject) => {
    let password = ''
    let ended = false
    const finish = (error) => {
      if (ended) return
      ended = true
      process.stdin.removeListener('data', onData)
      process.stdin.removeListener('end', onEnd)
      process.stdin.setRawMode(false)
      process.stdin.pause()
      process.stdout.write('\n')
      if (error) reject(error)
      else resolve(password)
    }
    const onEnd = () => finish(new Error('RESPONSIBLE_ADMIN_INPUT_CANCELLED'))
    const onData = chunk => {
      for (const char of chunk.toString('utf8')) {
        if (char === '\u0003' || char === '\u0004') return finish(new Error('RESPONSIBLE_ADMIN_INPUT_CANCELLED'))
        if (char === '\r' || char === '\n') return finish()
        if (char === '\u007f' || char === '\b') password = password.slice(0, -1)
        else if (char >= ' ' && password.length < 1024) password += char
      }
    }
    try {
      process.stdin.setRawMode(true)
      process.stdin.resume()
      process.stdin.on('data', onData)
      process.stdin.on('end', onEnd)
    } catch (error) { finish(error) }
  })
}

export async function runResponsibleAdminProvision(env, { confirmation, password }) {
  const input = { confirmation, name: 'Administrador Feature 006', email: RESPONSIBLE_ADMIN_EMAIL, password }
  validateResponsibleAdminProvision(env, input)
  const [{ default: db }, { default: UserRepository }, { default: UserService },
    { scheduleSectorCalendarMappingService }, { default: app }] = await Promise.all([
    import('../src/database/index.js'), import('../src/app/repositories/UserRepository.js'),
    import('../src/app/services/UserService.js'), import('../src/app/services/ScheduleSectorCalendarMappingService.js'),
    import('../src/app.js'),
  ])
  let server, jar
  try {
    await db.connection.authenticate()
    const sector = await db.models.Sector.findOne({ where: { code: 'VIDRACARIA' } })
    const sectorId = sector?.id
    const calendarId = env.GOOGLE_CALENDAR_ID_VIDRACARIA
    if (!sectorId || !calendarId || !/^[^\s/]{1,255}$/.test(calendarId) ||
      await db.models.ScheduleSectorCalendarMapping.findByPk(sectorId))
      throw new Error('RESPONSIBLE_ADMIN_MAPPING_PRECONDITION_FAILED')
    const created = await provisionResponsibleAdmin(env, input, {
      findByEmail: email => UserRepository.findByEmail(email),
      registerUser: data => UserService.registerUser(data),
    })
    server = app.listen(0, '127.0.0.1')
    await new Promise((resolve, reject) => { server.once('listening', resolve); server.once('error', reject) })
    const base = `http://127.0.0.1:${server.address().port}`
    const login = await fetch(`${base}/session/user`, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: RESPONSIBLE_ADMIN_EMAIL, password }) })
    if (login.status !== 200) throw new Error('RESPONSIBLE_ADMIN_LOGIN_FAILED')
    jar = Object.fromEntries(login.headers.getSetCookie().map(line => line.split(';')[0].split('=')))
    const cookies = Object.entries(jar).map(([key, value]) => `${key}=${value}`).join('; ')
    const check = await fetch(`${base}/check-auth`, { headers: { cookie: cookies } })
    if (check.status !== 200) throw new Error('RESPONSIBLE_ADMIN_LOGIN_FAILED')
    const identity = await check.json()
    if (identity.userId !== created.id || identity.role !== 'admin' || identity.actorType !== 'user')
      throw new Error('RESPONSIBLE_ADMIN_LOGIN_FAILED')
    const mapping = await scheduleSectorCalendarMappingService.put({
      actorId: identity.userId, sectorId, calendarId, version: 0,
    })
    const persisted = await db.models.ScheduleSectorCalendarMapping.findByPk(sectorId)
    const audit = await db.models.ScheduleAudit.findOne({ where: {
      actor_user_id: identity.userId, action: 'SCHEDULE_CALENDAR_MAPPING_PREPARED',
    }, order: [['occurred_at', 'DESC']] })
    if (persisted?.state !== 'PREPARED' || persisted.calendar_id !== calendarId ||
      persisted.updated_by !== identity.userId || !audit || audit.metadata?.sectorId !== sectorId)
      throw new Error('RESPONSIBLE_ADMIN_MAPPING_VERIFY_FAILED')
    return { userId: identity.userId, login: true, mapping: mapping.state, mappingVersion: mapping.version }
  } finally {
    if (server && jar) {
      const base = `http://127.0.0.1:${server.address().port}`
      await fetch(`${base}/session/logout`, { method: 'POST', headers: {
        cookie: Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; '),
        origin: 'http://localhost:5173', 'x-csrf-token': jar.csrf_token,
      } }).catch(() => {})
    }
    if (server) await new Promise(resolve => server.close(resolve))
    await db.connection.close()
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    requireTerminal()
    const env = { ...dotenv.parse(readFileSync(new URL('../.env', import.meta.url))), ...process.env }
    // Environment gates are checked before requesting the password.
    assertResponsibleAdminEnvironment(env)
    const confirmation = await confirm()
    if (confirmation !== RESPONSIBLE_ADMIN_CONFIRMATION) throw new Error('RESPONSIBLE_ADMIN_CONFIRMATION_REQUIRED')
    const password = await readHiddenPassword()
    Object.assign(process.env, env)
    const result = await runResponsibleAdminProvision(env, { confirmation, password })
    console.log(JSON.stringify({ event: 'feature006.responsible_admin.ready', ...result }))
  } catch (error) {
    const known = ['RESPONSIBLE_ADMIN_ENV_DENIED', 'RESPONSIBLE_ADMIN_TTY_REQUIRED',
      'RESPONSIBLE_ADMIN_CONFIRMATION_REQUIRED', 'RESPONSIBLE_ADMIN_INPUT_INVALID',
      'RESPONSIBLE_ADMIN_INPUT_CANCELLED', 'RESPONSIBLE_ADMIN_DUPLICATE',
      'RESPONSIBLE_ADMIN_MAPPING_PRECONDITION_FAILED', 'RESPONSIBLE_ADMIN_LOGIN_FAILED',
      'RESPONSIBLE_ADMIN_MAPPING_VERIFY_FAILED']
    console.error(JSON.stringify({ event: 'feature006.responsible_admin.rejected',
      code: known.includes(error.message) ? error.message : 'RESPONSIBLE_ADMIN_FAILED' }))
    process.exitCode = 1
  }
}