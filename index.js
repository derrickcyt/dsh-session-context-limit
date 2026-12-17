/**
 * Per-session effective context limit and output-token cap for DeepSeek Harness (Web).
 *
 * Host half:
 * - persists each Session's effective context window limit and output cap in a
 *   storage domain
 * - exposes GET/POST /api/session-context-limit for the Web model menu control
 * - before each agent step, when a context limit is set, recomputes the shipped
 *   compaction threshold formula with W replaced by min(model window, limit)
 *   and compacts through the session's own compaction engine if needed
 * - applies the session's output cap to each prepared request (and therefore
 *   to the request header consumed by built-in compaction on the next step)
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

/** Validate one stored limit record. Both controls are optional and independent. */
const limitSchema = {
  parse(value) {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error('session-context-limit record must be an object')
    }
    const record = {}
    for (const field of ['limit', 'outputLimit']) {
      const candidate = value[field]
      if (candidate === undefined) continue
      if (!Number.isInteger(candidate) || candidate <= 0) {
        throw new Error(`session-context-limit record ${field} must be a positive integer`)
      }
      record[field] = candidate
    }
    if (record.limit === undefined && record.outputLimit === undefined) {
      throw new Error('session-context-limit record needs limit or outputLimit')
    }
    return record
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

/** Services required by the host plugin before it may touch session controls. */
export const inject = ['storageDomain', 'connection', 'llm', 'agents', 'tokenMeter']

/**
 * Host plugin entry.
 * @param ctx Host context.
 */
export async function apply(ctx, config) {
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

  /** Read the current session's control record, or undefined. */
  const recordOf = (sessionId) => limits.get(sessionId)
  const limitOf = (sessionId) => recordOf(sessionId)?.limit
  const outputLimitOf = (sessionId) => recordOf(sessionId)?.outputLimit

  /** Model capability defaults owned by this plugin's configuration. */
  const modelOverrides = new Map()
  const rememberModelOverrides = (config) => {
    modelOverrides.clear()
    for (const entry of Array.isArray(config?.modelDefaults) ? config.modelDefaults : []) {
      if (entry === null || typeof entry !== 'object') continue
      if (typeof entry.provider !== 'string' || typeof entry.model !== 'string') continue
      const override = {}
      if (Number.isInteger(entry.contextWindow) && entry.contextWindow > 0) override.contextWindow = entry.contextWindow
      if (Number.isInteger(entry.defaultContextLimit) && entry.defaultContextLimit > 0) override.defaultContextLimit = entry.defaultContextLimit
      if (Number.isInteger(entry.outputLimit) && entry.outputLimit > 0) override.outputLimit = entry.outputLimit
      if (Object.keys(override).length > 0) modelOverrides.set(`${entry.provider}\u0000${entry.model}`, override)
    }
  }
  rememberModelOverrides(config)
  const readModelOverride = (provider, model) => modelOverrides.get(`${provider}\u0000${model}`)

  /** Capability defaults only declare (never raise) the model's native window. */
  const declaredModelWindow = (provider, model, info) => {
    const override = readModelOverride(provider, model)
    const currentWindow = info?.context?.contextWindow
    if (override?.contextWindow === undefined) return currentWindow
    return Number.isInteger(currentWindow)
      ? Math.min(currentWindow, override.contextWindow)
      : override.contextWindow
  }

  /**
   * Configured default per-session context limit, if one applies below the
   * declared model window. A default equal to or above the model window is
   * meaningless as an override and is ignored.
   */
  const configuredDefaultLimit = (provider, model, info) => {
    const override = readModelOverride(provider, model)
    const window = declaredModelWindow(provider, model, info)
    const value = override?.defaultContextLimit
    return Number.isInteger(value) && Number.isInteger(window) && value < window ? value : undefined
  }

  /** Default context limit for display: configured default, else model window. */
  const defaultContextLimitFor = (provider, model, info) => (
    configuredDefaultLimit(provider, model, info) ?? declaredModelWindow(provider, model, info)
  )

  /**
   * Resolve the output reservation for a session. An explicit per-session cap
   * wins; otherwise use the request header, then the model's effective default.
   * A session cap is also applied to request preparation, so this value matches
   * what the next request will carry.
   */
  const effectiveOutputFor = (target, header, info, options) => {
    const override = readModelOverride(target.provider, target.model)
    const headerValue = header?.config.maxTokens
    // Explicit controls outrank a capability default: a non-default request
    // header and an agent's configured maxTokens are caller decisions. A header
    // marked adapter-derived was merely the default in force when that request
    // ran, so a newly declared model default supersedes it.
    const explicitHeader = headerValue !== undefined && header?.adapterDefaults?.maxTokens !== true
    if (explicitHeader) return headerValue
    if (options?.maxTokens !== undefined) return options.maxTokens
    if (override?.outputLimit !== undefined) return override.outputLimit
    return info?.defaultMaxTokens
  }

  const outputLimitFor = (agent, header, info) => {
    const explicit = outputLimitOf(agent.session.id)
    if (explicit !== undefined) return explicit
    const target = {
      provider: info?.provider ?? header?.config.provider,
      model: info?.id ?? header?.config.model,
    }
    return effectiveOutputFor(target, header, info, agent.options)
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
    const defaultContextLimit = defaultContextLimitFor(target.provider, target.model, info)
    const configuredDefault = configuredDefaultLimit(target.provider, target.model, info)
    const limit = limitOf(session.id)
    const reservedOutput = outputLimitFor(agent, header, info) ?? 0
    // An explicit session limit (or an advertised default) takes effect only
    // when the default formula can still form a pressure threshold above the
    // retention target. Explicit 1M on a 1M model is allowed and means "use the
    // model's full native window", distinct from clearing back to the default.
    // When an explicit limit is invalid, fall back to the configured default
    // when it is workable, so "仍按默认窗口运行" names the real fallback.
    let effectiveWindow = modelWindow
    if (configuredDefault !== undefined) {
      const fallback = computeThreshold(policy, configuredDefault, reservedOutput)
      if (fallback !== undefined && fallback.retainTokens < fallback.thresholdTokens) {
        effectiveWindow = configuredDefault
      }
    }
    let limitInvalid = false
    const selectedLimit = limit ?? configuredDefault
    if (selectedLimit !== undefined) {
      if (limit !== undefined && limit > modelWindow) {
        limitInvalid = true
      } else {
        const candidate = computeThreshold(policy, selectedLimit, reservedOutput)
        if (candidate === undefined || candidate.retainTokens >= candidate.thresholdTokens) {
          limitInvalid = true
        } else {
          effectiveWindow = selectedLimit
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
    const needsCompression = selectedLimit !== undefined
      && totalTokens !== undefined
      && selectedLimit < modelWindow
      && !limitInvalid
      && totalTokens > selectedLimit
    return {
      modelWindow,
      defaultLimit: defaultContextLimit,
      configuredDefaultLimit: configuredDefault ?? null,
      effectiveWindow,
      reservedOutput,
      defaultOutputLimit: info?.defaultMaxTokens,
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
    const session = agent.session
    const header = session.requestHeader()
    if (header === undefined) return
    const target = { provider: header.config.provider, model: header.config.model }
    const engine = engineFor(agent)
    if (engine === undefined || typeof engine.compactRegion !== 'function') {
      if (limitOf(agent.session.id) !== undefined) {
        ctx.logger.warn('session-context-limit: no compaction engine available for this session; limit ignored')
      }
      return
    }
    if (engine.config?.auto === false) return
    const policy = resolvePolicy(engine.config ?? {}, target)
    const info = await services.llm.resolveModelInfo(target.provider, target.model, signal)
    const modelWindow = info?.context?.contextWindow
    if (!Number.isInteger(modelWindow) || modelWindow <= 0) return
    const limit = limitOf(agent.session.id)
      ?? configuredDefaultLimit(target.provider, target.model, info)
    if (limit === undefined) return
    const effectiveWindow = Math.min(modelWindow, limit)
    const reservedOutput = outputLimitFor(agent, header, info) ?? 0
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

  // Per-session output cap: reapply it to every request proposal so later
  // steps cannot fall back to a previous header's value or the adapter default.
  // This is a request control only; the routed provider, model, and reasoning
  // effort are left untouched.
  ctx.on('agent/request', async ({ agent }, next) => {
    const config = await next()
    const outputLimit = outputLimitOf(agent.session.id)
    if (outputLimit !== undefined) {
      return config.maxTokens === outputLimit ? config : { ...config, maxTokens: outputLimit }
    }
    return config
  }, { prepend: true })

  // Model capability defaults declared by this plugin's config. They apply to
  // exact provider/model routes and never change the routed model identity.
  // All metadata readers and request preparation see the same defaults:
  // resolveModelInfo() for the selector/compaction and prepareCall() for the
  // actual request (maxTokens is only defaulted when the caller omitted it).
  const llm = services.llm
  const modelOverridesFor = (provider, model) => {
    const entry = readModelOverride(provider, model)
    if (entry === undefined) return undefined
    const contextWindow = entry.contextWindow
    const defaultContextLimit = entry.defaultContextLimit
    const defaultMaxTokens = entry.outputLimit
    return { contextWindow, defaultContextLimit, defaultMaxTokens }
  }
  if (llm !== undefined) {
    const wrap = (name, make) => {
      const original = llm[name]
      if (typeof original !== 'function') return
      const wrapped = make(original)
      try {
        const previousDescriptor = Object.getOwnPropertyDescriptor(llm, name)
        Object.defineProperty(llm, name, { value: wrapped, configurable: true, writable: true })
        ctx.effect(() => () => {
          try {
            if (llm[name] !== wrapped) return
            if (previousDescriptor === undefined) delete llm[name]
            else Object.defineProperty(llm, name, previousDescriptor)
          } catch {
            // The service may already be disposed with the process.
          }
        }, `session-context-limit: ${name} capability defaults`)
      } catch (error) {
        ctx.logger.warn(`session-context-limit: could not override llm.${name}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    wrap('resolveModelInfo', (original) => async function (provider, model, signal) {
      const info = await original.call(this, provider, model, signal)
      const override = modelOverridesFor(provider, model)
      if (override === undefined) return info
      const currentWindow = info?.context?.contextWindow
      const contextWindow = override.contextWindow === undefined
        ? currentWindow
        : Number.isInteger(currentWindow)
          ? Math.min(currentWindow, override.contextWindow)
          : override.contextWindow
      return {
        ...info,
        ...contextWindow === undefined ? {} : { context: { ...info.context, contextWindow } },
        ...override.defaultMaxTokens === undefined ? {} : { defaultMaxTokens: override.defaultMaxTokens },
      }
    })
    wrap('resolveCallConfig', (original) => async function (config, signal) {
      const override = config === null || typeof config !== 'object' ? undefined : modelOverridesFor(config.provider, config.model)
      if (override === undefined || config.maxTokens !== undefined) return original.call(this, config, signal)
      const base = await original.call(this, config, signal)
      // Materialize this plugin's declared output default exactly as the
      // adapter's own default would be resolved, while preserving validation
      // of the rest of the call configuration.
      if (override.defaultMaxTokens === undefined || base.maxTokens === config.maxTokens) return base
      return { ...base, maxTokens: override.defaultMaxTokens }
    })
    wrap('prepareCall', (original) => async function (config, signal, configure) {
      const override = config === null || typeof config !== 'object' ? undefined : modelOverridesFor(config.provider, config.model)
      // True only when this wrapper materializes the declared model default,
      // not when the caller or its configure callback selected an output.
      let injectedModelDefault = false
      // ConfigureCallback sees the overridden capability metadata, so it can
      // still select target-aware controls. The declared output default is a
      // real proposal control, so normal defaulting and validation still run.
      const adjusted = override === undefined
        ? configure
        : (controls, info) => {
          const currentWindow = info?.context?.contextWindow
          const contextWindow = override.contextWindow === undefined
            ? currentWindow
            : Number.isInteger(currentWindow)
              ? Math.min(currentWindow, override.contextWindow)
              : override.contextWindow
          const effectiveInfo = {
            ...info,
            ...contextWindow === undefined ? {} : { context: { ...info.context, contextWindow } },
            ...override.defaultMaxTokens === undefined ? {} : { defaultMaxTokens: override.defaultMaxTokens },
          }
          const selected = typeof configure === 'function' ? configure(controls, effectiveInfo) : controls
          if (override.defaultMaxTokens !== undefined && selected.maxTokens === undefined) {
            injectedModelDefault = true
            return { ...selected, maxTokens: override.defaultMaxTokens }
          }
          return selected
        }
      const prepared = await original.call(this, config, signal, adjusted)
      // A model capability override may only lower a window. Keep lowering it
      // for a per-session limit even when this model has no configured override.
      let window = prepared?.context?.contextWindow
      if (override?.contextWindow !== undefined && Number.isInteger(window) && override.contextWindow < window) {
        window = override.contextWindow
      }
      // A per-session context limit only lowers the window when the default
      // formula still leaves a pressure threshold above the retention target.
      try {
        const agent = services.agents?.currentInitiator?.()
        const explicitLimit = agent === undefined ? undefined : limitOf(agent.session.id)
        const configuredLimit = override?.defaultContextLimit !== undefined
          && Number.isInteger(window)
          && override.defaultContextLimit < window
          ? override.defaultContextLimit
          : undefined
        const limit = explicitLimit ?? configuredLimit
        if (limit !== undefined && Number.isInteger(window) && window >= limit) {
          const engine = engineFor(agent)
          const policy = resolvePolicy(engine?.config ?? {}, {
            provider: prepared?.config?.provider ?? config.provider,
            model: prepared?.config?.model ?? config.model,
          })
          const reservedOutput = prepared?.config?.maxTokens ?? 0
          const spec = computeThreshold(policy, limit, reservedOutput)
          if (spec !== undefined && spec.retainTokens < spec.thresholdTokens) window = limit
        }
      } catch {
        // Display metadata only; never break request preparation.
      }
      let result = prepared
      if (window !== prepared?.context?.contextWindow && prepared?.context !== undefined) {
        result = {
          ...result,
          context: { ...result.context, contextWindow: window },
        }
      }
      // Output controls owned by this plugin (a declared model default or a
      // per-session cap) must not become sticky caller-explicit values. Without
      // this marker the next request proposal preserves the materialized value
      // forever, so clearing the session cap or changing the model default could
      // not take effect. Marker only when the final value is exactly the one
      // this plugin supplied; explicit caller and configure values stay
      // explicit.
      let sessionOutput
      try {
        const agent = services.agents?.currentInitiator?.()
        if (agent !== undefined) sessionOutput = outputLimitOf(agent.session.id)
      } catch {
        // No initiator (or no readable store) means no session-owned output.
      }
      const pluginOwnsOutput = injectedModelDefault
        || (sessionOutput !== undefined && prepared?.config?.maxTokens === sessionOutput)
      if (pluginOwnsOutput && result?.adapterDefaults?.maxTokens !== true && result?.config?.maxTokens !== undefined) {
        result = {
          ...result,
          adapterDefaults: { ...result.adapterDefaults, maxTokens: true },
        }
      }
      return result
    })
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
        return respondFor(sessionId)
      }
      const body = await readJson(request)
      const sessionId = readSessionId(body?.sessionId)
      if (sessionId === undefined) return json({ error: 'missing sessionId' }, 400)
      const current = recordOf(sessionId) ?? {}
      const next = { ...current }
      let changed = false

      if (body && Object.hasOwn(body, 'limit')) {
        const rawLimit = body.limit
        if (rawLimit === null) {
          delete next.limit
        } else {
          if (!Number.isInteger(rawLimit) || rawLimit <= 0) {
            return json({ error: 'limit must be a positive integer or null' }, 400)
          }
          const validation = await validateLimit(sessionId, rawLimit)
          if (validation !== undefined) return json({ error: validation }, 400)
          next.limit = rawLimit
        }
        changed = true
      }

      if (body && Object.hasOwn(body, 'outputLimit')) {
        const rawOutput = body.outputLimit
        if (rawOutput === null) {
          delete next.outputLimit
        } else {
          if (!Number.isInteger(rawOutput) || rawOutput <= 0) {
            return json({ error: 'outputLimit must be a positive integer or null' }, 400)
          }
          next.outputLimit = rawOutput
        }
        changed = true
      }

      if (!changed) return json({ error: 'provide limit or outputLimit' }, 400)
      if (next.limit === undefined && next.outputLimit === undefined) {
        await limits.delete(sessionId)
      } else {
        // If a contextual limit is already stored, re-check it with the new
        // output reservation: a larger output reservation can make it invalid.
        if (next.limit !== undefined && Object.hasOwn(body, 'outputLimit')) {
          const output = next.outputLimit ?? defaultOutputFor(sessionId)
          const validation = await validateLimit(sessionId, next.limit, output)
          if (validation !== undefined) return json({ error: validation }, 400)
        }
        await limits.put(sessionId, next)
      }
      return respondFor(sessionId)
    },
  }), 'session-context-limit: HTTP route')

  /** Build the API response for one session, including live policy details. */
  async function respondFor(sessionId) {
    const agent = agentOf(sessionId)
    let details = {}
    if (agent !== undefined) {
      try {
        details = await describe(agent)
      } catch (error) {
        ctx.logger.warn(`session-context-limit: describe failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    return json({
      sessionId,
      limit: limitOf(sessionId) ?? null,
      outputLimit: outputLimitOf(sessionId) ?? null,
      ...details,
    })
  }

  /** Output reservation used when a session output override is not present. */
  async function defaultOutputFor(sessionId) {
    const agent = agentOf(sessionId)
    if (agent === undefined) return undefined
    const resolved = resolveTarget(agent)
    if (resolved === undefined) return undefined
    const info = await services.llm.resolveModelInfo(resolved.target.provider, resolved.target.model)
    return effectiveOutputFor(resolved.target, resolved.header, info, agent.options)
  }

  /** Validate a context limit against the routed model and effective output. */
  async function validateLimit(sessionId, rawLimit, explicitOutput) {
    const agent = agentOf(sessionId)
    if (agent === undefined) return undefined
    const resolved = resolveTarget(agent)
    if (resolved === undefined) return undefined
    const { header, target } = resolved
    const info = await services.llm.resolveModelInfo(target.provider, target.model)
    const modelWindow = info?.context?.contextWindow
    if (Number.isInteger(modelWindow) && rawLimit > modelWindow) {
      return `limit must not exceed the model window (${modelWindow})`
    }
    const engine = engineFor(agent)
    const policy = resolvePolicy(engine?.config ?? {}, target)
    const reservedOutput = explicitOutput
      ?? outputLimitOf(sessionId)
      ?? effectiveOutputFor(target, header, info, agent.options)
      ?? 0
    const effectiveWindow = Number.isInteger(modelWindow) ? Math.min(modelWindow, rawLimit) : rawLimit
    const spec = computeThreshold(policy, effectiveWindow, reservedOutput)
    const minimum = minimumFeasibleWindow(policy, reservedOutput, Number.isInteger(modelWindow) ? modelWindow : rawLimit)
    const suggestion = minimum === undefined ? '' : ` (smallest workable limit: ${minimum})`
    if (spec === undefined) {
      return `limit is too low: after ${reservedOutput} reserved output and ${policy.headroomTokens} headroom tokens it leaves no compaction pressure budget${suggestion}`
    }
    if (spec.retainTokens >= spec.thresholdTokens) {
      return `limit is too low for the default retention policy: retained ${spec.retainTokens} must be below threshold ${spec.thresholdTokens}${suggestion}; choose a higher limit`
    }
    return undefined
  }


}
