// Operational entrypoint only: no business requests or message acknowledgement here.
export function supervise({ start, stop, name, processRef = process, logger = console }) {
  let stopping = false
  let shutdownPromise
  const controller = new AbortController()
  // Driver errors may contain credential-bearing URIs; log a fixed operational code.
  const report = phase => logger.error?.(`${name} ${phase}`)
  const shutdown = () => {
    if (shutdownPromise) return shutdownPromise
    stopping = true
    controller.abort()
    shutdownPromise = (async () => {
      try { await stop() }
      catch { report('shutdown failed'); processRef.exitCode = 1 }
    })()
    return shutdownPromise
  }
  processRef.on('SIGTERM', shutdown)
  processRef.on('SIGINT', shutdown)
  const running = (async () => {
    try {
      await start(controller.signal)
      if (!stopping) {
        report('stopped unexpectedly')
        processRef.exitCode = 1
      }
    } catch {
      if (!stopping) { report('startup/loop failed'); processRef.exitCode = 1 }
    } finally {
      await shutdown()
      processRef.removeListener('SIGTERM', shutdown)
      processRef.removeListener('SIGINT', shutdown)
    }
  })()
  return { running, shutdown, get stopping() { return stopping } }
}

export function waitForStop(signal, channel) {
  if (signal.aborted) return Promise.resolve()
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      signal.removeEventListener('abort', onAbort)
      channel?.removeListener('close', onClose)
      channel?.removeListener('error', onError)
    }
    const onAbort = () => { cleanup(); resolve() }
    const onClose = () => { cleanup(); reject(new Error('supervised resource closed')) }
    const onError = () => { cleanup(); reject(new Error('supervised resource failed')) }
    signal.addEventListener('abort', onAbort, { once: true })
    channel?.once('close', onClose)
    channel?.once('error', onError)
    if (signal.aborted) onAbort()
  })
}

export function pauseUntilNextCycle(milliseconds, signal) {
  if (signal?.aborted) return Promise.resolve()
  return new Promise(resolve => {
    const finish = () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', finish)
      resolve()
    }
    const timer = setTimeout(finish, milliseconds)
    signal?.addEventListener('abort', finish, { once: true })
    if (signal?.aborted) finish()
  })
}

// A broker close event means cancel/close can no longer affect the subscription.
// All other failures must still reach the supervisor; never ACK here.
export async function stopConsumerChannel({ channel, consumerTag, channelState, inFlight, connections }) {
  let cancelError
  try {
    if (channel && consumerTag && !channelState?.closed) {
      try { await channel.cancel(consumerTag) }
      catch (error) { if (!channelState?.closed) cancelError = error }
    }
    await Promise.allSettled([...inFlight])
  } finally {
    try { if (channel && !channelState?.closed) await channel.close() }
    finally { await connections?.close?.() }
  }
  if (cancelError) throw cancelError
}