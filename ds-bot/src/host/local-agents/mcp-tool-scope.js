// Names must come from the current Agent's mounted capabilities, never from
// the shared library or the CLI's requested tool name alone.
export function isMountedMcpTool(name, prefixes, denied = () => false) {
  return typeof name === 'string'
    && prefixes.some(prefix => name.startsWith(prefix))
    && !denied(name)
}
