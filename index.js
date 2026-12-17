/**
 * Per-session effective context limit for DeepSeek Harness (Web).
 *
 * Host half:
 * - persists each Session's effective context window limit in a storage domain
 * - exposes GET/POST /api/session-context-limit for the Web model menu control
 * - before each agent step, when a limit is set, recomputes the shipped
 *   compaction threshold formula with W replaced by min(model window, limit)
 *   and compacts through the session's own compaction engine if needed
 *
 * The default threshold formula is read from the active compaction engine's
 * resolved config: floor(min(W * thresholdRatio, W - O - headroomTokens)),
 * with O = effective request output reservation and retention from
 * retainRatio/retainTokens. Only W is substituted; all other policy values
 * keep their configured defaults or per-model overrides.
 */

const DOMAIN = 'session_context_limit'
const ROUTE = '/api/session-context-limit'
const DEFAULT_THRESHOLD_RATIO = 0.8
const DEFAULT_HEADROOM_TOKENS = 65536
const DEFAULT_RETAIN_RATIO = 0.16

/** Validate one stored limit record. */
const limitSchema = {
  parse(value) {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error('session-context-limit record must be an object')
    }
    const limit = value.limit
    if (!Number.isInteger(limit) || limit <= 0) {
      throw new Error('session-context-limit record limit must be a positive integer')
    }
    return { limit }
  },
}

/** Minimal DomainSpec shape understood by ctx.storageDomain.open. */
const domainSpec = {
  name: DOMAIN,
  version: 1,
  tables: { limits: { valueSchema: limitSchema } },
}

const json = (value, status = 200) => new Response(JSON.stringify(value), {
  status,
  headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
})

/** Parse a durable session key; returns undefined when malformed. */
function readSessionId(input) {
  return typeof input === 'string' && input.length > 0 ? input : undefined
}

async function readJson(request) {
  try {
    return await request.json()
  } catch {
    return undefined
  }
}

/** Resolve one provider/model policy with the same override merge as the default backend. */
function resolvePolicy(config, target) {
  const override = Array.isArray(config.modelPolicies)
    ? config.modelPolicies.find(p => p !== null && typeof p === 'object'
      && p.provider === target.provider && p.model === target.model)
    : undefined
  const pick = (field) => override?.[field] !== undefined ? override[field] : config[field]
  let retention
  if (override?.retainTokens !== undefined) retention = { retainTokens: override.retainTokens }
  else if (override?.retainRatio !== undefined) retention = { retainRatio: override.retainRatio }
  else if (config.retainTokens !== undefined) retention = { retainTokens: config.retainTokens }
  else retention = { retainRatio: config.retainRatio ?? DEFAULT_RETAIN_RATIO }
  return {
    thresholdRatio: pick('thresholdRatio') ?? DEFAULT_THRESHOLD_RATIO,
    headroomTokens: pick('headroomTokens') ?? DEFAULT_HEADROOM_TOKENS,
    compactionRetries: pick('compactionRetries') ?? 1,
    ...retention,
  }
}

/** Compute the default-formula threshold for an effective window. */
function computeThreshold(policy, window, reservedOutput) {
  const messageBudget = window - reservedOutput
  const pressureBudget = messageBudget - policy.headroomTokens
  if (messageBudget <= 0 || pressureBudget <= 0) return undefined
  return {
    thresholdTokens: Math.floor(Math.min(window * policy.thresholdRatio, pressureBudget)),
    retainTokens: policy.retainTokens !== undefined
      ? policy.retainTokens
      : Math.floor(messageBudget * policy.retainRatio),
    messageBudget,
  }
}

/** Smallest effective window where the default formula still has pressure above retention. */
function minimumFeasibleWindow(policy, reservedOutput, modelWindow) {
  const feasible = (window) => {
    const spec = computeThreshold(policy, window, reservedOutput)
    return spec !== undefined && spec.retainTokens < spec.thresholdTokens
  }
  if (!feasible(modelWindow)) return undefined
  let low = reservedOutput + policy.headroomTokens + 1
  let high = modelWindow
  while (low < high) {
    const mid = Math.floor((low + high) / 2)
    if (feasible(mid)) high = mid
    else low = mid + 1
  }
  return low
}

/** Reproduce the shipped tool-pairing balanced cuts over the current surface. */
function balancedCuts(session) {
  const seqs = session.surface.nodes
  const cuts = [true]
  let balance = 0
  for (const seq of seqs) {
    const event = session.eventAt(seq)
    if (event?.type === 'assistant/message') {
      balance += event.data.message.content.filter(block => block.type === 'tool-call').length
    } else if (event?.type === 'tool/result') {
      balance -= 1
      if (balance < 0) return undefined
    }
    cuts.push(balance === 0)
  }
  return cuts
}

/** Port of the default backend's range selection (first non-system node .. balanced cut). */
function selectCompactableRange(session, measurement, retainTokens) {
  const nodes = measurement.nodes
  const surfaceNodes = session.surface.nodes
  if (!Array.isArray(nodes) || nodes.length !== surfaceNodes.length) return null
  for (let index = 0; index < nodes.length; index += 1) {
    if (nodes[index].seq !== surfaceNodes[index]) return null
  }
  if (nodes.length === 0) return null
  const firstEvent = session.eventAt(surfaceNodes[0])
  const firstIdx = firstEvent?.type === 'system/message' ? 1 : 0
  const cuts = balancedCuts(session)
  if (cuts === undefined) return null
  let accumulated = 0
  let keepFromIdx = nodes.length
  for (let index = nodes.length - 1; index >= 0; index -= 1) {
    accumulated += nodes[index].tokens
    keepFromIdx = index
    if (accumulated >= retainTokens) break
  }
  if (keepFromIdx <= firstIdx) return null
  while (keepFromIdx > firstIdx && !cuts[keepFromIdx]) keepFromIdx -= 1
  if (keepFromIdx <= firstIdx) return null
  return { start: surfaceNodes[firstIdx], end: surfaceNodes[keepFromIdx - 1] }
}

/**
 * Host plugin entry.
 * @param ctx Host context.
 */
export async function apply(ctx) {
  const services = {
    connection: ctx.get('connection'),
    storageDomain: ctx.get('storageDomain'),
    agents: ctx.get('agents'),
    agentPresets: ctx.get('agentPresets'),
    llm: ctx.get('llm'),
    tokenMeter: ctx.get('tokenMeter'),
    sessions: ctx.get('sessions'),
  }
  if (services.storageDomain === undefined) {
    ctx.logger.warn('session-context-limit: storageDomain unavailable; plugin inactive')
    return
  }
  const domain = await services.storageDomain.open(domainSpec)
  ctx.effect(() => () => domain.close(), 'session-context-limit: domain close')
  const limits = domain.table('limits')

  /** Read the current session's limit, one limit record or undefined. */
  const limitOf = (sessionId) => {
    const record = limits.get(sessionId)
    return record?.limit
  }

  /** Resolve the session's compaction engine (preset-scoped on Web) and host fallbacks. */
  const engineFor = (agent) => {
    try {
      const forPreset = services.agentPresets?.serviceFor?.(agent, 'compaction')
      if (forPreset !== undefined) return forPreset
    } catch {
      // fall through to other lookups
    }
    try {
      const scoped = agent?.ctx?.get?.('compaction')
      if (scoped !== undefined) return scoped
    } catch {
      // fall through to host lookup
    }
    return ctx.get('compaction')
  }

  /**
   * Resolve the session's currently routed target and its request controls.
   * Before the first request there is no request header yet; the selected model
   * and the agent's output control still identify the routed target so limits
   * can be validated (and surfaced) for a brand-new session as well.
   */
  const resolveTarget = (agent) => {
    const session = agent.session
    const header = session.requestHeader()
    const selected = agent.model?.current?.()
    const provider = header?.config.provider ?? selected?.provider
    const model = header?.config.model ?? selected?.model
    if (provider === undefined || model === undefined) return undefined
    return {
      header,
      target: { provider, model },
      reasoningEffort: header?.config.reasoningEffort ?? selected?.reasoningEffort,
    }
  }

  /**
   * Meter a session that has no request header yet. tokenMeter needs an
   * envelope; for a fresh session the current model's default output control
   * is the same reservation the first real request will use.
   */
  const measureTokens = (session, header, info) => {
    try {
      if (header !== undefined) {
        return services.tokenMeter?.measure(session, header)?.totalTokens
      }
      return undefined
    } catch {
      return undefined
    }
  }

  /** Describe the effective policy for one live agent. */
  const describe = async (agent, signal) => {
    const session = agent.session
    const resolved = resolveTarget(agent)
    if (resolved === undefined) return {}
    const { header, target } = resolved
    const engine = engineFor(agent)
    const config = engine?.config ?? {}
    const policy = resolvePolicy(config, target)
    const info = await services.llm?.resolveModelInfo(target.provider, target.model, signal)
    const modelWindow = info?.context?.contextWindow
    if (!Number.isInteger(modelWindow) || modelWindow <= 0) return {}
    const limit = limitOf(session.id)
    const reservedOutput = header?.config.maxTokens
      ?? agent.options?.maxTokens
      ?? info?.defaultMaxTokens
      ?? 0
    // A stored limit only takes effect when the default formula can still form
    // a pressure threshold above the retention target for this routed model.
    // Otherwise ignore it and keep the model window, while reporting why.
    let effectiveWindow = modelWindow
    let limitInvalid = false
    if (limit !== undefined) {
      if (limit >= modelWindow) {
        limitInvalid = true
      } else {
        const candidate = computeThreshold(policy, limit, reservedOutput)
        if (candidate === undefined || candidate.retainTokens >= candidate.thresholdTokens) {
          limitInvalid = true
        } else {
          effectiveWindow = limit
        }
      }
    }
    const spec = computeThreshold(policy, effectiveWindow, reservedOutput)
    const totalTokens = measureTokens(session, header, info)
    const minimumLimit = minimumFeasibleWindow(policy, reservedOutput, modelWindow)
    // A live session whose used context already exceeds the newly selected
    // window cannot apply it until history is compacted: the next request
    // would otherwise be sent with a body larger than the selected window.
    // The pre-step hook compacts to the new default-formula threshold before
    // that request, so report the condition both for the saved limit and for
    // the limit being previewed by the menu.
    const needsCompression = limit !== undefined
      && totalTokens !== undefined
      && limit < modelWindow
      && !limitInvalid
      && totalTokens > limit
    return {
      modelWindow,
      effectiveWindow,
      reservedOutput,
      limit,
      limitInvalid,
      hasEngine: engine !== undefined,
      autoCompaction: engine?.config?.auto !== false,
      agentStatus: agent.status,
      minimumLimit,
      totalTokens,
      needsCompression,
      ...spec,
    }
  }

  /** Trigger the default-formula compaction for a session limit override. */
  const compactForLimit = async (agent, signal) => {
    const limit = limitOf(agent.session.id)
    if (limit === undefined) return
    const session = agent.session
    const header = session.requestHeader()
    if (header === undefined) return
    const target = { provider: header.config.provider, model: header.config.model }
    const engine = engineFor(agent)
    if (engine === undefined || typeof engine.compactRegion !== 'function') {
      ctx.logger.warn('session-context-limit: no compaction engine available for this session; limit ignored')
      return
    }
    if (engine.config?.auto === false) return
    const policy = resolvePolicy(engine.config ?? {}, target)
    const info = await services.llm.resolveModelInfo(target.provider, target.model, signal)
    const modelWindow = info?.context?.contextWindow
    if (!Number.isInteger(modelWindow) || modelWindow <= 0) return
    const effectiveWindow = Math.min(modelWindow, limit)
    const reservedOutput = header.config.maxTokens ?? info.defaultMaxTokens ?? 0
    const spec = computeThreshold(policy, effectiveWindow, reservedOutput)
    if (spec === undefined) return
    if (spec.retainTokens >= spec.thresholdTokens) return
    let measurement = services.tokenMeter.measure(session, header)
    if (measurement.totalTokens < spec.thresholdTokens) return

    let pruner
    try {
      pruner = services.agentPresets?.serviceFor?.(agent, 'toolResultPruner')
    } catch {
      // fall through to agent-scoped lookup
    }
    if (pruner === undefined) pruner = agent.ctx?.get?.('toolResultPruner')
    if (pruner?.pruneSession !== undefined) {
      pruner.pruneSession(session)
      measurement = services.tokenMeter.measure(session, header)
      if (measurement.totalTokens < spec.thresholdTokens) return
    }

    for (let attempt = 0; attempt <= policy.compactionRetries; attempt += 1) {
      const retainTokens = spec.retainTokens
      const range = selectCompactableRange(session, measurement, retainTokens)
      if (range === null) return
      await engine.compactRegion(range.start, range.end, agent, signal)
      measurement = services.tokenMeter.measure(session, header)
      if (measurement.totalTokens < spec.thresholdTokens) return
    }
  }

  // Pre-step waterfall: compact under the session limit before the next request.
  ctx.on('agent/pre-step', async ({ agent, signal }, next) => {
    try {
      await compactForLimit(agent, signal)
    } catch (error) {
      ctx.logger.warn(`session-context-limit: pre-step compaction failed: ${error instanceof Error ? error.message : String(error)}`)
    }
    return next()
  }, { prepend: true })

  // Report the limited window to the rest of the session pipeline. The agent
  // loop logs `request/context.contextWindow` from prepareCall(), and display
  // plugins (for example dsh-context) show that recorded window. prepareCall
  // runs inside the agent's initiator scope, so the current session can be
  // identified and only its resolved window is lowered. This changes metadata,
  // never the routed model's configured window or the request itself.
  const llm = services.llm
  const originalPrepareCall = llm?.prepareCall
  if (typeof originalPrepareCall === 'function') {
    const wrappedPrepareCall = async function (config, signal, configure) {
      const prepared = await originalPrepareCall.call(this, config, signal, configure)
      try {
        const agent = services.agents?.currentInitiator?.()
        const limit = agent === undefined ? undefined : limitOf(agent.session.id)
        const resolvedWindow = prepared?.context?.contextWindow
        if (agent !== undefined && limit !== undefined
          && Number.isInteger(resolvedWindow) && resolvedWindow > limit) {
          const engine = engineFor(agent)
          const policy = resolvePolicy(engine?.config ?? {}, {
            provider: prepared?.config?.provider ?? config.provider,
            model: prepared?.config?.model ?? config.model,
          })
          const reservedOutput = prepared?.config?.maxTokens ?? 0
          const spec = computeThreshold(policy, limit, reservedOutput)
          if (spec !== undefined && spec.retainTokens < spec.thresholdTokens) {
            return {
              ...prepared,
              context: { ...prepared.context, contextWindow: limit },
            }
          }
        }
      } catch {
        // Display metadata only; never break request preparation.
      }
      return prepared
    }
    try {
      const previousDescriptor = Object.getOwnPropertyDescriptor(llm, 'prepareCall')
      Object.defineProperty(llm, 'prepareCall', {
        value: wrappedPrepareCall,
        configurable: true,
        writable: true,
      })
      ctx.effect(() => () => {
        try {
          if (llm.prepareCall !== wrappedPrepareCall) return
          if (previousDescriptor === undefined) delete llm.prepareCall
          else Object.defineProperty(llm, 'prepareCall', previousDescriptor)
        } catch {
          // The service may already be disposed with the process.
        }
      }, 'session-context-limit: prepareCall window')
    } catch (error) {
      ctx.logger.warn(`session-context-limit: could not expose the limited window to session metadata: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  const connection = services.connection
  if (connection?.fetch?.register === undefined) {
    ctx.logger.warn('session-context-limit: connection.fetch unavailable; HTTP control disabled')
    return
  }
  const agentOf = (sessionId) => {
    try {
      return services.agents?.get?.(sessionId)
    } catch {
      return undefined
    }
  }
  ctx.effect(() => connection.fetch.register({
    path: ROUTE,
    methods: ['GET', 'POST'],
    requestBody: 'buffered',
    fetch: async (request) => {
      if (request.method === 'GET') {
        const sessionId = readSessionId(new URL(request.url).searchParams.get('sessionId'))
        if (sessionId === undefined) return json({ error: 'missing sessionId' }, 400)
        const agent = agentOf(sessionId)
        let details = {}
        if (agent !== undefined) {
          try {
            details = await describe(agent)
          } catch (error) {
            ctx.logger.warn(`session-context-limit: describe failed: ${error instanceof Error ? error.message : String(error)}`)
          }
        }
        return json({ sessionId, limit: limitOf(sessionId) ?? null, ...details })
      }
      const body = await readJson(request)
      const sessionId = readSessionId(body?.sessionId)
      if (sessionId === undefined) return json({ error: 'missing sessionId' }, 400)
      const rawLimit = body?.limit
      const respond = async () => {
        const agent = agentOf(sessionId)
        let details = {}
        if (agent !== undefined) {
          try {
            details = await describe(agent)
          } catch (error) {
            ctx.logger.warn(`session-context-limit: describe after write failed: ${error instanceof Error ? error.message : String(error)}`)
          }
        }
        return json({ sessionId, limit: limitOf(sessionId) ?? null, ...details })
      }
      if (rawLimit === null) {
        await limits.delete(sessionId)
        return respond()
      }
      if (!Number.isInteger(rawLimit) || rawLimit <= 0) {
        return json({ error: 'limit must be a positive integer or null' }, 400)
      }
      // Refuse limits at or above the current model window: this control only lowers it.
      // A brand-new session has no request header yet, so resolve the model from the
      // Agent's current selection and the output control from its options instead.
      const agent = agentOf(sessionId)
      if (agent !== undefined) {
        const resolved = resolveTarget(agent)
        if (resolved !== undefined) {
          const header = resolved.header
          const info = await services.llm.resolveModelInfo(resolved.target.provider, resolved.target.model)
          const modelWindow = info?.context?.contextWindow
          if (Number.isInteger(modelWindow) && rawLimit >= modelWindow) {
            return json({ error: `limit must be lower than the model window (${modelWindow})` }, 400)
          }
          const engine = engineFor(agent)
          const policy = resolvePolicy(engine?.config ?? {}, resolved.target)
          const reservedOutput = header?.config.maxTokens
            ?? agent.options?.maxTokens
            ?? info?.defaultMaxTokens
            ?? 0
          const effectiveWindow = Number.isInteger(modelWindow) ? Math.min(modelWindow, rawLimit) : rawLimit
          const spec = computeThreshold(policy, effectiveWindow, reservedOutput)
          const minimum = minimumFeasibleWindow(policy, reservedOutput, Number.isInteger(modelWindow) ? modelWindow : rawLimit)
          const suggestion = minimum === undefined ? '' : ` (smallest workable limit: ${minimum})`
          if (spec === undefined) {
            return json({
              error: `limit is too low: after ${reservedOutput} reserved output and ${policy.headroomTokens} headroom tokens it leaves no compaction pressure budget${suggestion}`,
            }, 400)
          }
          if (spec.retainTokens >= spec.thresholdTokens) {
            return json({
              error: `limit is too low for the default retention policy: retained ${spec.retainTokens} must be below threshold ${spec.thresholdTokens}${suggestion}; choose a higher limit`,
            }, 400)
          }
        }
      }
      await limits.put(sessionId, { limit: rawLimit })
      return respond()
    },
  }), 'session-context-limit: HTTP route')
}
