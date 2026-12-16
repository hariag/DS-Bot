import { build } from 'esbuild'
import { desktopPlaneSources } from '../../desktop-plane-sources.mjs'

export function buildDesktopTest(options) {
  return build(options.bundle ? { ...options, alias: { ...desktopPlaneSources, ...options.alias } } : options)
}
