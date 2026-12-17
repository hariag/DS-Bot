export function authenticatedBrowserEntryUrl(ctx, webServer, connection = ctx.connection) {
  const baseUrl = `http://127.0.0.1:${String(webServer.port)}`
  if (typeof connection.authenticatedUrl === 'function') {
    const url = connection.authenticatedUrl(baseUrl)
    if (url !== undefined) return url
  }
  // Harness 0.2.3 moved the loopback token exchange from Connection to the token plugin.
  const entries = []
  ctx.emit(webServer, 'webserver/entry-url', baseUrl, entries)
  const url = entries.find(entry => entry.open)?.url
  if (url === undefined) throw new Error('The profile did not provide an authenticated browser entry URL')
  return url
}
