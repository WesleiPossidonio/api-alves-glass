import { readFileSync } from 'node:fs'
import dotenv from 'dotenv'
import { fileURLToPath } from 'node:url'
import { validateFeature006Bootstrap, bootstrapFeature006Admin } from '../src/app/services/Feature006AdminBootstrap.js'

export async function runFeature006Bootstrap(env = process.env) {
  // Fail before importing the database or opening a connection.
  validateFeature006Bootstrap(env)
  const [{ default: Database }, { default: UserRepository }, { default: UserService }] = await Promise.all([
    import('../src/database/index.js'), import('../src/app/repositories/UserRepository.js'),
    import('../src/app/services/UserService.js'),
  ])
  try {
    await Database.connection.authenticate()
    return await bootstrapFeature006Admin(env, {
      findByEmail: email => UserRepository.findByEmail(email),
      registerUser: data => UserService.registerUser(data),
    })
  } finally { await Database.connection.close() }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    // Explicit process environment wins over .env; never print credentials or errors from drivers.
    const parsed = dotenv.parse(readFileSync(new URL('../.env', import.meta.url)))
    const env = { ...parsed, ...process.env }
    validateFeature006Bootstrap(env)
    Object.assign(process.env, env)
    const result = await runFeature006Bootstrap(env)
    console.log(JSON.stringify({ event: 'feature006.bootstrap.created', id: result.id, role: result.role }))
  } catch (error) {
    console.error(JSON.stringify({ event: 'feature006.bootstrap.rejected', code:
      ['BOOTSTRAP_NOT_AUTHORIZED', 'BOOTSTRAP_CREDENTIALS_INVALID', 'BOOTSTRAP_DUPLICATE'].includes(error.message)
        ? error.message : 'BOOTSTRAP_FAILED' }))
    process.exitCode = 1
  }
}