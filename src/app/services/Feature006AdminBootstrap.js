import validator from 'validator'

export function validateFeature006Bootstrap(env) {
  if (!['development', 'test'].includes(env.NODE_ENV) ||
    env.DB_HOST !== '127.0.0.1' || env.DB_PORT !== '5433' ||
    env.DB_DATABASE !== 'feature006_test' ||
    env.FEATURE006_BOOTSTRAP_ADMIN_APPROVED !== '1') throw new Error('BOOTSTRAP_NOT_AUTHORIZED')
  const name = env.FEATURE006_BOOTSTRAP_ADMIN_NAME?.trim()
  const email = env.FEATURE006_BOOTSTRAP_ADMIN_EMAIL?.trim().toLowerCase()
  const password = env.FEATURE006_BOOTSTRAP_ADMIN_PASSWORD
  if (!name || name.length > 255 || !email || !validator.isEmail(email) ||
    !email.endsWith('@example.test') || typeof password !== 'string' || password.length < 6)
    throw new Error('BOOTSTRAP_CREDENTIALS_INVALID')
  return { name, email, password, role: 'admin' }
}

export async function bootstrapFeature006Admin(env, { findByEmail, registerUser }) {
  const data = validateFeature006Bootstrap(env)
  if (await findByEmail(data.email)) throw new Error('BOOTSTRAP_DUPLICATE')
  try {
    const user = await registerUser(data)
    return { id: user.id, role: user.role }
  } catch (error) {
    if (error.name === 'SequelizeUniqueConstraintError' || error.message === 'Usuário já existe')
      throw new Error('BOOTSTRAP_DUPLICATE')
    throw error
  }
}