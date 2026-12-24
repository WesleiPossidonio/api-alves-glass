import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import zlib from 'node:zlib'
import express from 'express'
import multer from 'multer'
import jwt from 'jsonwebtoken'
import validator from 'validator'

const require = createRequire(import.meta.url)
const packageJson = require('../../../package.json')

async function listen(app) {
  const server = createServer(app).listen(0, '127.0.0.1')
  await once(server, 'listening')
  return { server, base: `http://127.0.0.1:${server.address().port}` }
}

async function close(server) {
  server.closeAllConnections()
  await new Promise(resolve => server.close(resolve))
}

test('P0 dependency tree is pinned to the corrected versions without vulnerable jws/validator copies', () => {
  assert.equal(packageJson.dependencies.express, '^5.3.0')
  assert.equal(packageJson.dependencies.jsonwebtoken, '^9.0.3')
  assert.equal(packageJson.dependencies.multer, '^2.5.0')
  assert.equal(packageJson.dependencies.sequelize, '^6.37.8')
  assert.equal(packageJson.dependencies.validator, '^13.15.35')
  assert.equal(packageJson.resolutions.jws, '4.0.1')
  assert.equal(packageJson.resolutions.validator, '13.15.35')
  const lock = require('node:fs').readFileSync(new URL('../../../yarn.lock', import.meta.url), 'utf8')
  assert.match(lock, /jws@\^4\.0\.0, jws@\^4\.0\.1:[\s\S]*?version "4\.0\.1"/)
  assert.doesNotMatch(lock, /jws@[^\n]*[\s\S]*?version "3\.2\.2"/)
  assert.match(lock, /validator@\^13\.9\.0:[\s\S]*?version "13\.15\.35"/)
  assert.doesNotMatch(lock, /validator@\^13\.9\.0:[\s\S]*?version "13\.15\.15"/)
})

test('body-parser accepts valid JSON, rejects invalid JSON, and rejects trailing bytes after gzip', async t => {
  const app = express()
  app.use(express.json())
  app.post('/json', (request, response) => response.json(request.body))
  app.use((error, _request, response, _next) => response.status(400).json({ code: error.code || 'invalid_input' }))
  const fixture = await listen(app)
  t.after(() => close(fixture.server))

  const valid = await fetch(`${fixture.base}/json`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ok: true }),
  })
  assert.equal(valid.status, 200)
  assert.deepEqual(await valid.json(), { ok: true })

  const invalid = await fetch(`${fixture.base}/json`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{',
  })
  assert.equal(invalid.status, 400)

  const compressed = zlib.gzipSync(Buffer.from('{"compressed":true}'))
  const compressedValid = await fetch(`${fixture.base}/json`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'content-encoding': 'gzip' },
    body: compressed,
  })
  assert.equal(compressedValid.status, 200)
  assert.deepEqual(await compressedValid.json(), { compressed: true })

  const trailing = await fetch(`${fixture.base}/json`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'content-encoding': 'gzip' },
    body: Buffer.concat([compressed, Buffer.from('TRAILING')]),
  })
  assert.equal(trailing.status, 400)
})

function multipartBody({ field = 'file', filename = 'test.txt', content = 'content', boundary = `----p0-${randomUUID()}` } = {}) {
  const body = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${field}"; filename="${filename}"\r\nContent-Type: text/plain\r\n\r\n${content}\r\n--${boundary}--\r\n`)
  return { body, headers: { 'content-type': `multipart/form-data; boundary=${boundary}`, 'content-length': String(body.length) } }
}

test('multer preserves memoryStorage and rejects oversized files without weakening the limit', async t => {
  const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 16, fields: 10, files: 1, parts: 12 } })
  const app = express()
  app.post('/upload', upload.single('file'), (request, response) => response.json({ size: request.file.size }))
  app.use((error, _request, response, _next) => response.status(413).json({ code: error.code }))
  const fixture = await listen(app)
  t.after(() => close(fixture.server))

  const valid = multipartBody({ content: 'small' })
  const validResponse = await fetch(`${fixture.base}/upload`, { method: 'POST', headers: valid.headers, body: valid.body })
  assert.equal(validResponse.status, 200)
  assert.deepEqual(await validResponse.json(), { size: 5 })

  const oversized = multipartBody({ content: '0123456789abcdefX' })
  const oversizedResponse = await fetch(`${fixture.base}/upload`, { method: 'POST', headers: oversized.headers, body: oversized.body })
  assert.equal(oversizedResponse.status, 413)
  assert.deepEqual(await oversizedResponse.json(), { code: 'LIMIT_FILE_SIZE' })
})

test('multer handles a huge multipart array index without crashing the server', async t => {
  const upload = multer({ storage: multer.memoryStorage(), limits: { fields: 10, files: 1, parts: 12 } })
  const app = express()
  app.post('/upload', upload.single('file'), (_request, response) => response.json({ ok: true }))
  app.get('/health', (_request, response) => response.json({ ok: true }))
  app.use((error, _request, response, _next) => response.status(400).json({ code: error.code || 'invalid_multipart' }))
  const fixture = await listen(app)
  t.after(() => close(fixture.server))

  const boundary = `----p0-${randomUUID()}`
  const body = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="field[999999999999999999999999999999]"\r\n\r\nvalue\r\n--${boundary}--\r\n`)
  const response = await fetch(`${fixture.base}/upload`, {
    method: 'POST',
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}`, 'content-length': String(body.length) },
    body,
  })
  assert.equal(response.status, 200)
  const health = await fetch(`${fixture.base}/health`)
  assert.equal(health.status, 200)
  assert.deepEqual(await health.json(), { ok: true })
})

test('multer survives an interrupted upload and continues serving requests', async t => {
  const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 1024 * 1024, files: 1, parts: 4 } })
  const app = express()
  app.post('/upload', upload.single('file'), (_request, response) => response.json({ ok: true }))
  app.get('/health', (_request, response) => response.json({ ok: true }))
  const fixture = await listen(app)
  t.after(() => close(fixture.server))

  const request = createServer().listen(0, '127.0.0.1')
  await close(request)
  const socket = (await import('node:net')).connect(fixture.server.address().port, '127.0.0.1')
  await once(socket, 'connect')
  socket.write('POST /upload HTTP/1.1\r\nHost: localhost\r\nContent-Type: multipart/form-data; boundary=abort\r\nContent-Length: 1000000\r\nConnection: close\r\n\r\n--abort\r\nContent-Disposition: form-data; name="file"; filename="x"\r\n\r\npartial')
  socket.destroy()
  await new Promise(resolve => setTimeout(resolve, 50))
  const health = await fetch(`${fixture.base}/health`)
  assert.equal(health.status, 200)
})

test('JWT keeps valid sessions valid and rejects invalid, expired, and unexpected algorithms', () => {
  const secret = 'p0-test-secret-that-is-long-enough-for-hmac'
  const claims = { sub: 'user-1', sid: 'session-1', actor_type: 'user', role: 'admin' }
  const token = jwt.sign(claims, secret, { algorithm: 'HS256', expiresIn: 60 })
  assert.deepEqual(jwt.verify(token, secret, { algorithms: ['HS256'] }).sub, 'user-1')
  assert.throws(() => jwt.verify(`${token}tampered`, secret, { algorithms: ['HS256'] }))
  const expired = jwt.sign(claims, secret, { algorithm: 'HS256', expiresIn: -1 })
  assert.throws(() => jwt.verify(expired, secret, { algorithms: ['HS256'] }), /jwt expired/)
  const none = `${Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url')}.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.`
  assert.throws(() => jwt.verify(none, secret, { algorithms: ['HS256'] }))
})

test('validator escaping preserves input validation safety for special elements', () => {
  const input = `<script>alert("x")</script> & "quoted"`
  const escaped = validator.escape(input)
  assert.equal(escaped, '&lt;script&gt;alert(&quot;x&quot;)&lt;&#x2F;script&gt; &amp; &quot;quoted&quot;')
  assert.notEqual(escaped, input)
})