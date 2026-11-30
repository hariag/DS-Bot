// DSH alpha.3 replaced ctx.tools.schemas(scope) with ctx.tools.getAll(scope).
// Keep one compatibility adapter so callers see only model-facing schema fields.
export function hasToolSchemaReader(ctx) {
  return typeof ctx?.tools?.schemas === 'function' || typeof ctx?.tools?.getAll === 'function'
}

export function toolSchemas(ctx, scope) {
  const tools = ctx?.tools
  if (typeof tools?.schemas === 'function') return tools.schemas(scope)
  if (typeof tools?.getAll !== 'function') return []
  return tools.getAll(scope).map(({ deferLoading, name, description, parameters }) => ({
    ...(deferLoading === true ? { deferLoading: true } : {}),
    name,
    description,
    parameters,
  }))
}
