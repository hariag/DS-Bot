function sessionError(code, message) {
  return Object.assign(new Error(message), { code: `bot/${code}` })
}

export function install(rt) {
  const { ctx, state } = rt

  function sessionKey(id) {
    if (typeof id !== 'string' || id === '' || id.length > 256) return undefined
    const room = rt.roomOf(id)
    if (room !== undefined) return `room:${room.id}`
    const bot = rt.botOf(id)
    if (bot !== undefined) return `bot:${bot.id}`
    const owner = rt.chatOwners.get(id)
    if (owner !== undefined && rt.chatOf(owner) === id) return `bot:${owner}`
    if (rt.agentOf(id) !== undefined) return `classic:${id}`
    return undefined
  }

  function selectedProject(key, settings) {
    const saved = state.planeSessionProjects?.[key]
    if (saved === undefined || saved.baseUrl !== settings.baseUrl || saved.workspace !== settings.workspace) return undefined
    return settings.boundProjects.find(project => project.id === saved.id)
  }

  function savedProject(key) {
    if (state.planeSessionProjects?.[key] === undefined) return undefined
    try { return selectedProject(key, rt.planeSettings.read()) } catch { return undefined }
  }

  rt.planeRoomProjectId = roomId => savedProject(`room:${roomId}`)?.id
  rt.hasPlaneBoardAssociation = roomId => state.planeSessionProjects?.[`room:${roomId}`] !== undefined

  rt.planeBoardBinding = roomId => {
    const key = `room:${roomId}`
    if (!rt.hasPlaneBoardAssociation(roomId)) return undefined
    const settings = rt.planeSettings.read()
    const project = selectedProject(key, settings)
    const connection = rt.planeSettings.runtimeConfig().projects.find(item => item.id === project?.id)
    if (connection === undefined) throw sessionError('refused', 'Bind the group’s Plane project again or clear its group association.')
    return { ...project, baseUrl: connection.baseUrl, tokenName: connection.tokenName, legacy: connection.legacy === true,
      ...(connection.roles === undefined ? {} : { roles: connection.roles }) }
  }

  rt.planeSessionContext = async body => {
    const key = sessionKey(body.sessionId)
    if (key === undefined) throw sessionError('not-found', 'Plane project selection is unavailable for this session.')
    let settings = rt.planeSettings.read()
    if (Object.hasOwn(body, 'projectId')) {
      const { projectId } = body
      if (projectId !== null && !settings.boundProjects.some(project => project.id === projectId)) {
        throw sessionError('invalid', 'Select one of the bound Plane projects.')
      }
      const selection = { id: projectId, baseUrl: settings.baseUrl, workspace: settings.workspace }
      const apply = () => {
        const previous = state.planeSessionProjects
        const next = { ...previous }
        if (projectId === null) delete next[key]
        else next[key] = selection
        state.planeSessionProjects = next
        return () => { state.planeSessionProjects = previous }
      }
      await rt.save({ required: true, stage: apply, commit: apply })
      settings = rt.planeSettings.read()
    }
    const project = selectedProject(key, settings)
    return {
      projectId: project?.id ?? null, projects: settings.boundProjects,
      ...(project === undefined && state.planeSessionProjects?.[key] !== undefined ? { unavailable: true } : {}),
    }
  }

  rt.resolvePlaneDispatchTarget = (project, card) => {
    const bot = rt.findBot(card.target)
    if (bot === undefined) return { reason: 'missing-bot' }
    const sessionId = rt.chatOf(bot.id)
    if (typeof sessionId !== 'string' || sessionId === '') return { reason: 'missing-session' }
    const selected = savedProject(`bot:${bot.id}`)
    if (selected !== undefined && selected.id !== (project.projectId ?? project.id)) return { reason: 'session-project-mismatch' }
    return { bot, sessionId }
  }

  function promptFor(id) {
    const member = rt.groupOwners.get(id)
    const key = member === undefined ? sessionKey(id) : `room:${member.roomId}`
    const project = key === undefined ? undefined : savedProject(key)
    if (project === undefined) return ''
    const { workspace, identifier, id: projectId } = project
    const isIdentifier = value => typeof value === 'string' && /^[a-z\d_\-]{1,128}$/i.test(value)
    if (!isIdentifier(workspace) || !isIdentifier(projectId)) return ''
    const label = isIdentifier(identifier) ? `${identifier} (ID ${projectId})` : projectId
    return `# Plane project\nThe user selected the Plane project ${label} in workspace ${workspace} for this conversation. Use this project for Plane work in this conversation.`
  }

  ctx.effect(() => ctx.systemPrompt.section({
    name: 'bot-plane-project',
    order: 10310,
    interpolate: false,
    text: context => promptFor(context?.agent?.id),
  }), 'ds-bot: Plane session project section')
}
