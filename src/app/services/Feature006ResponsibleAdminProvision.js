import validator from 'validator'

export const RESPONSIBLE_ADMIN_EMAIL = 'weslwifranca123@gmail.com'
export const RESPONSIBLE_ADMIN_CONFIRMATION = 'PROVISIONAR FEATURE006'

export function assertResponsibleAdminEnvironment(env) {
  if (!['development', 'test'].includes(env.NODE_ENV) || env.DB_HOST !== '127.0.0.1' ||
    env.DB_PORT !== '5433' || env.DB_DATABASE !== 'feature006_test' ||
    env.SCHEDULE_DELIVERY_MODE !== 'local' || env.SCHEDULE_GOOGLE_REMOTE_ENABLED !== '0' ||
    env.SCHEDULE_GOOGLE_REMOTE_APPROVED !== '0' || env.SCHEDULE_GOOGLE_CAMPAIGN_APPROVED !== '0')
    throw new Error('RESPONSIBLE_ADMIN_ENV_DENIED')
}

export function validateResponsibleAdminProvision(env, { confirmation, name, email, password } = {}) {
  assertResponsibleAdminEnvironment(env)
  if (confirmation !== RESPONSIBLE_ADMIN_CONFIRMATION) throw new Error('RESPONSIBLE_ADMIN_CONFIRMATION_REQUIRED')
  const normalizedEmail = typeof email === 'string' ? email.trim().toLowerCase() : ''
  if (normalizedEmail !== RESPONSIBLE_ADMIN_EMAIL || !validator.isEmail(normalizedEmail) ||
    typeof name !== 'string' || !name.trim() || name.trim().length > 255 ||
    typeof password !== 'string' || password.length < 6 || password.length > 1024)
    throw new Error('RESPONSIBLE_ADMIN_INPUT_INVALID')
  return { name: name.trim(), email: normalizedEmail, password, role: 'admin' }
}

export async function provisionResponsibleAdmin(env, input, { findByEmail, registerUser }) {
  const data = validateResponsibleAdminProvision(env, input)
  if (await findByEmail(data.email)) throw new Error('RESPONSIBLE_ADMIN_DUPLICATE')
  try {
    const user = await registerUser(data)
    if (user.role !== 'admin' || user.status_users !== 'active') throw new Error('RESPONSIBLE_ADMIN_INVALID_ACCOUNT')
    return { id: user.id, role: user.role }
  } catch (error) {
    if (error.name === 'SequelizeUniqueConstraintError' || error.message === 'Usuário já existe')
      throw new Error('RESPONSIBLE_ADMIN_DUPLICATE')
    throw error
  }
}