import dotenv from 'dotenv'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { readHiddenPassword } from './feature006-provision-responsible-admin.js'
import { assertFeature006SessionEnvironment, FEATURE006_ADMIN_EMAIL,
  withFeature006AdminHttpSession } from '../src/app/services/Feature006InteractiveAdminSession.js'

export async function checkFeature006AdminSession(env, password) {
  assertFeature006SessionEnvironment(env)
  const [{ default: Database }, { default: app }] = await Promise.all([
    import('../src/database/index.js'), import('../src/app.js'),
  ])
  let server
  try {
    await Database.connection.authenticate()
    const [version] = await Database.connection.query('SHOW server_version')
    if (!String(version[0]?.server_version).startsWith('17.')) throw new Error('FEATURE006_POSTGRES_DENIED')
    const user = await Database.models.User.findOne({ where: { email: FEATURE006_ADMIN_EMAIL } })
    if (!user || user.role !== 'admin' || user.status_users !== 'active')
      throw new Error('FEATURE006_IDENTITY_DENIED')
    server = app.listen(0, '127.0.0.1')
    await new Promise((resolve, reject) => { server.once('listening', resolve); server.once('error', reject) })
    const base = `http://127.0.0.1:${server.address().port}`
    return await withFeature006AdminHttpSession({ base, password, expectedUserId: user.id,
      run: async ({ userId }) => ({ loginHttp: true, userId }) })
  } finally {
    if (server) await new Promise(resolve => server.close(resolve))
    await Database.connection.close()
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    if (!process.stdin.isTTY || !process.stdout.isTTY || typeof process.stdin.setRawMode !== 'function')
      throw new Error('FEATURE006_TTY_REQUIRED')
    const env = dotenv.parse(readFileSync(new URL('../.env', import.meta.url)))
    assertFeature006SessionEnvironment(env)
    Object.assign(process.env, env)
    const password = await readHiddenPassword()
    const result = await checkFeature006AdminSession(env, password)
    console.log(JSON.stringify({ event: 'feature006.session.checked', loginHttp: result.loginHttp,
      logoutHttp: true, userId: result.userId }))
  } catch (error) {
    const allowed = ['FEATURE006_TTY_REQUIRED', 'FEATURE006_SESSION_ENV_DENIED',
      'FEATURE006_POSTGRES_DENIED', 'FEATURE006_IDENTITY_DENIED', 'FEATURE006_LOGIN_DENIED',
      'FEATURE006_LOGOUT_UNCONFIRMED', 'RESPONSIBLE_ADMIN_INPUT_CANCELLED']
    console.error(JSON.stringify({ event: 'feature006.session.rejected',
      code: allowed.includes(error.message) ? error.message : 'FEATURE006_SESSION_FAILED' }))
    process.exitCode = 1
  }
}