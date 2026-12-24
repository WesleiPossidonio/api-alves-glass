import app from './app.js'
import Database from './database/index.js'
import { supervise, waitForStop } from './operations/lifecycle.js'

let server
supervise({
  name: 'API',
  start: async signal => {
    await new Promise((resolve, reject) => {
      server = app.listen(3000)
      const onError = error => { server.removeListener('listening', onListening); reject(error) }
      const onListening = () => { server.removeListener('error', onError); resolve() }
      server.once('listening', onListening)
      server.once('error', onError)
    })
    await waitForStop(signal, server)
  },
  stop: async () => {
    try {
      if (server?.listening) await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
    } finally { await Database.connection.close() }
  },
})