/**
 * Client half: one "effective context limit for this session" row in the
 * model/reasoning menu. Offering 300k / 600k / 1M / custom choices; saving
 * writes the per-session limit through the Host plugin's authenticated HTTP
 * route and clearing restores the model window.
 */
window.__ModuleLoader__.load({
  id: 'dsh-session-context-limit',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useState, useEffect, useCallback } = React

    const API = 'api/session-context-limit'
    /** Bound remote command runner, when the Web client exposes one. */
    let commands = null
    const PRESETS = [
      { value: 300000, label: '300K', name: '300,000 tokens' },
      { value: 600000, label: '600K', name: '600,000 tokens' },
      { value: 1000000, label: '1M', name: '1,000,000 tokens' },
    ]
    const OUTPUT_PRESETS = [
      { value: 128000, label: '128K', name: '128,000 tokens' },
      { value: 256000, label: '256K', name: '256,000 tokens' },
    ]

    async function readLimit(sessionId) {
      const response = await fetch(`${API}?sessionId=${encodeURIComponent(sessionId)}`, {
        headers: { accept: 'application/json' },
      })
      if (!response.ok) throw new Error(`读取失败 (HTTP ${response.status})`)
      return response.json()
    }

    async function writeLimit(sessionId, patch) {
      const response = await fetch(API, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ sessionId, ...patch }),
      })
      const value = await response.json().catch(() => undefined)
      if (!response.ok) {
        throw new Error(value && typeof value.error === 'string' ? value.error : `保存失败 (HTTP ${response.status})`)
      }
      return value
    }

    const formatTokens = (value) => Number.isInteger(value) ? value.toLocaleString() : ''
    const compactTokens = (value) => {
      if (!Number.isInteger(value)) return ''
      if (value >= 1000000 && value % 1000000 === 0) return `${value / 1000000}M`
      if (value >= 1000 && value % 1000 === 0) return `${value / 1000}K`
      return value.toLocaleString()
    }

    function SessionContextLimit(props) {
      const { sessionId, locked, reportFailure, dismiss } = props
      const [value, setValue] = useState('')
      const [current, setCurrent] = useState(null)
      const [modelWindow, setModelWindow] = useState(null)
      const [defaultLimit, setDefaultLimit] = useState(null)
      const [effectiveWindow, setEffectiveWindow] = useState(null)
      const [thresholdTokens, setThresholdTokens] = useState(null)
      const [minimumLimit, setMinimumLimit] = useState(null)
      const [limitInvalid, setLimitInvalid] = useState(false)
      const [totalTokens, setTotalTokens] = useState(null)
      const [needsCompression, setNeedsCompression] = useState(false)
      const [agentStatus, setAgentStatus] = useState(null)
      const [autoCompaction, setAutoCompaction] = useState(true)
      const [hasEngine, setHasEngine] = useState(true)
      const [compacting, setCompacting] = useState(false)
      const [pending, setPending] = useState(false)
      const [message, setMessage] = useState('')
      const [customOpen, setCustomOpen] = useState(false)
      const [outputValue, setOutputValue] = useState('')
      const [currentOutput, setCurrentOutput] = useState(null)
      const [outputDefault, setOutputDefault] = useState(null)
      const [reservedOutput, setReservedOutput] = useState(null)
      const [outputCustomOpen, setOutputCustomOpen] = useState(false)

      const applyInfo = useCallback((info) => {
        setCurrent(Number.isInteger(info.limit) ? info.limit : null)
        setCurrentOutput(Number.isInteger(info.outputLimit) ? info.outputLimit : null)
        setOutputDefault(Number.isInteger(info.defaultOutputLimit) ? info.defaultOutputLimit : null)
        setReservedOutput(Number.isInteger(info.reservedOutput) ? info.reservedOutput : null)
        setOutputValue(Number.isInteger(info.outputLimit) ? String(info.outputLimit) : '')
        setModelWindow(Number.isInteger(info.modelWindow) ? info.modelWindow : null)
        setDefaultLimit(Number.isInteger(info.defaultLimit) ? info.defaultLimit : null)
        setEffectiveWindow(Number.isInteger(info.effectiveWindow) ? info.effectiveWindow : null)
        setThresholdTokens(Number.isInteger(info.thresholdTokens) ? info.thresholdTokens : null)
        setMinimumLimit(Number.isInteger(info.minimumLimit) ? info.minimumLimit : null)
        setLimitInvalid(info.limitInvalid === true)
        setTotalTokens(Number.isInteger(info.totalTokens) ? info.totalTokens : null)
        setNeedsCompression(info.needsCompression === true)
        setAgentStatus(typeof info.agentStatus === 'string' ? info.agentStatus : null)
        setAutoCompaction(info.autoCompaction !== false)
        setHasEngine(info.hasEngine !== false)
        setValue(Number.isInteger(info.limit) ? String(info.limit) : '')
      }, [])

      useEffect(() => {
        let alive = true
        readLimit(sessionId).then((info) => {
          if (alive) applyInfo(info)
        }, (error) => {
          if (alive) setMessage(error instanceof Error ? error.message : String(error))
        })
        return () => { alive = false }
      }, [sessionId, applyInfo])

      const refresh = useCallback(() => readLimit(sessionId).then(applyInfo), [sessionId, applyInfo])

      const compact = async () => {
        if (compacting || locked) return
        if (commands === null) {
          setMessage('当前界面不支持一键压缩，请打开输入框输入 /compact 触发压缩')
          return
        }
        setCompacting(true)
        setMessage('')
        try {
          const result = await commands.execute(sessionId, '/compact', [])
          if (!result?.ok) {
            reportFailure(`压缩失败：${result?.error?.message ?? '未知错误'}`)
            return
          }
          const outcome = result.value?.result
          if (outcome?.kind === 'error') {
            reportFailure(outcome.text || '压缩失败')
            return
          }
          setMessage(outcome?.text ? `已压缩：${outcome.text}` : '压缩完成，可使用所选上限')
        } catch (error) {
          reportFailure(error instanceof Error ? error.message : String(error))
        } finally {
          setCompacting(false)
          refresh().catch(() => {})
        }
      }

      const blocked = pending || locked
      const save = () => {
        if (blocked) return
        const text = value.trim().replace(/[,_\s]/g, '')
        if (text === '') {
          reportFailure('请输入有效的上下文上限（token 数）')
          return
        }
        const limit = Number(text)
        if (!Number.isInteger(limit) || limit <= 0) {
          reportFailure('上下文上限必须是正整数')
          return
        }
        setPending(true)
        setMessage('')
        writeLimit(sessionId, { limit }).then((info) => {
          applyInfo(info)
          setMessage(info.needsCompression === true
            ? '已保存所选上限；需先压缩，见下方提示'
            : '已保存，本轮下一次请求前生效')
          setCustomOpen(false)
        }, (error) => {
          reportFailure(error instanceof Error ? error.message : String(error))
        }).finally(() => { setPending(false) })
      }

      const applyPreset = (preset) => {
        if (blocked) return
        // Clearing restores the published default window, which may be lower
        // than the model's native window. Equal-to-default is therefore a
        // clear, while 1M on a 1M model stays an explicit full-window choice.
        const isDefault = defaultLimit !== null && preset.value === defaultLimit
        setPending(true)
        setMessage('')
        writeLimit(sessionId, { limit: isDefault ? null : preset.value }).then((info) => {
          applyInfo(info)
          setMessage(isDefault
            ? `已恢复为默认上下文窗口（${formatTokens(preset.value)}）`
            : info.needsCompression === true
              ? `已设为 ${preset.name}；需先压缩，见下方提示`
              : `已设为 ${preset.name}，本轮下一次请求前生效`)
          setCustomOpen(false)
        }, (error) => {
          reportFailure(error instanceof Error ? error.message : String(error))
        }).finally(() => { setPending(false) })
      }

      const clear = () => {
        if (blocked) return
        setPending(true)
        setMessage('')
        writeLimit(sessionId, { limit: null }).then((info) => {
          applyInfo(info)
          setMessage('已恢复为默认上下文窗口')
        }, (error) => {
          reportFailure(error instanceof Error ? error.message : String(error))
        }).finally(() => { setPending(false) })
      }

      const saveOutput = () => {
        if (blocked) return
        const text = outputValue.trim().replace(/[,_\s]/g, '')
        if (text === '') {
          reportFailure('请输入有效的输出上限（token 数）')
          return
        }
        const outputLimit = Number(text)
        if (!Number.isInteger(outputLimit) || outputLimit <= 0) {
          reportFailure('输出上限必须是正整数')
          return
        }
        setPending(true)
        setMessage('')
        writeLimit(sessionId, { outputLimit }).then((info) => {
          applyInfo(info)
          setMessage(`已设为输出上限 ${formatTokens(outputLimit)} tokens，下一轮请求起生效`)
          setOutputCustomOpen(false)
        }, (error) => {
          reportFailure(error instanceof Error ? error.message : String(error))
        }).finally(() => { setPending(false) })
      }

      const applyOutputPreset = (preset) => {
        if (blocked) return
        setPending(true)
        setMessage('')
        writeLimit(sessionId, { outputLimit: preset.value }).then((info) => {
          applyInfo(info)
          setMessage(`已设为输出上限 ${preset.name}，下一轮请求起生效`)
          setOutputCustomOpen(false)
        }, (error) => {
          reportFailure(error instanceof Error ? error.message : String(error))
        }).finally(() => { setPending(false) })
      }

      const clearOutput = () => {
        if (blocked) return
        setPending(true)
        setMessage('')
        writeLimit(sessionId, { outputLimit: null }).then((info) => {
          applyInfo(info)
          setMessage('已恢复为模型默认输出上限')
          setOutputCustomOpen(false)
        }, (error) => {
          reportFailure(error instanceof Error ? error.message : String(error))
        }).finally(() => { setPending(false) })
      }

      const rootStyle = {
        // The host settings menu is 240px wide (with 4px menu padding); stay
        // within it and allow text to wrap instead of forcing horizontal scroll.
        padding: '6px 8px 8px', display: 'flex', flexDirection: 'column',
        gap: 8, width: '100%', maxWidth: '100%', minWidth: 0, boxSizing: 'border-box',
        overflowX: 'hidden', color: 'var(--dsw-alias-label-primary)',
      }
      const headingRowStyle = { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, minWidth: 0 }
      const titleStyle = { fontSize: 13, lineHeight: '20px', fontWeight: 500, whiteSpace: 'nowrap' }
      const resetButtonStyle = {
        padding: 0, border: 'none', background: 'transparent',
        color: 'var(--dsw-alias-label-tertiary)', fontSize: 11, lineHeight: '16px',
        cursor: blocked || current === null ? 'default' : 'pointer',
        opacity: current === null ? 0.45 : 1,
      }
      const captionStyle = { color: 'var(--dsw-alias-label-tertiary)', fontSize: 11, lineHeight: '16px' }
      const segmentStyle = {
        display: 'grid', gridTemplateColumns: 'repeat(4, minmax(0, 1fr))', gap: 2,
        width: '100%', minWidth: 0, boxSizing: 'border-box',
        padding: 2, borderRadius: 'var(--dsw-radius-md)',
        background: 'var(--dsw-alias-bg-module-platform, var(--dsw-alias-bg-subtle, transparent))',
        border: '1px solid var(--dsw-alias-border-l2, transparent)',
      }
      const segmentBase = {
        position: 'relative', zIndex: 1,
        height: 28, padding: 0, border: 'none', borderRadius: 'var(--dsw-radius-sm, 4px)',
        background: 'transparent', color: 'var(--dsw-alias-label-secondary)',
        font: 'inherit', fontSize: 11, lineHeight: '20px', cursor: blocked ? 'default' : 'pointer',
        whiteSpace: 'nowrap', outline: 'none', transition: 'color 160ms ease, font-weight 160ms ease',
        minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis',
      }
      const segmentActive = {
        color: 'var(--dsw-alias-label-primary)', fontWeight: 600,
      }
      const segmentIndicatorStyle = {
        position: 'absolute', top: 2, bottom: 2, left: 2, zIndex: 0,
        width: 'calc((100% - 10px) / 4)', pointerEvents: 'none',
        borderRadius: 'var(--dsw-radius-sm, 4px)',
        background: 'var(--dsw-alias-bg-layer-2, var(--dsw-alias-interactive-bg-hover, transparent))',
        boxShadow: '0 1px 2px color-mix(in srgb, var(--dsw-alias-border-l2, #000) 35%, transparent)',
        transition: 'transform 280ms cubic-bezier(0.22, 1, 0.36, 1), opacity 180ms ease',
      }
      const customRowStyle = { display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }
      const inputStyle = {
        flex: '1 1 auto', minWidth: 0, height: 28, padding: '0 8px', boxSizing: 'border-box',
        font: 'inherit', fontSize: 12, color: 'var(--dsw-alias-label-primary)',
        background: 'var(--dsw-alias-bg-layer-1, transparent)',
        border: '1px solid var(--dsw-alias-border-l2, currentColor)',
        borderRadius: 'var(--dsw-radius-sm, 4px)', outline: 'none',
      }
      const applyButtonStyle = {
        flex: '0 0 auto', height: 28, padding: '0 10px', border: 'none',
        borderRadius: 'var(--dsw-radius-sm, 4px)',
        background: 'var(--dsw-alias-button-primary-fill, var(--dsw-alias-brand-primary, #4d6bfe))',
        color: 'var(--dsw-alias-label-primary-foreground, #fff)',
        font: 'inherit', fontSize: 12, lineHeight: '20px', fontWeight: 500,
        cursor: blocked ? 'default' : 'pointer', opacity: blocked ? 0.6 : 1,
        whiteSpace: 'nowrap',
      }
      const infoStyle = { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, minWidth: 0, ...captionStyle }
      const infoItemStyle = { minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }
      const hintStyle = {
        padding: '5px 7px', borderRadius: 'var(--dsw-radius-sm, 4px)',
        minWidth: 0, overflowWrap: 'anywhere',
        background: 'var(--dsw-alias-bg-module-platform, var(--dsw-alias-bg-subtle, transparent))',
        color: 'var(--dsw-alias-label-tertiary)', fontSize: 11, lineHeight: '16px',
      }
      const warningStyle = {
        display: 'flex', alignItems: 'flex-start', gap: 6, padding: '6px 7px',
        minWidth: 0, overflowWrap: 'anywhere',
        borderRadius: 'var(--dsw-radius-md)', fontSize: 11, lineHeight: '16px',
        background: 'var(--dsw-alias-interactive-bg-hover-danger, var(--dsw-alias-bg-subtle, transparent))',
        color: 'var(--dsw-alias-state-error-primary, #d9534f)',
      }
      const messageStyle = { ...captionStyle, paddingLeft: 2 }

      const selectedPresetValue = current ?? (defaultLimit ?? modelWindow ?? null)
      const isCustomValue = current !== null && !PRESETS.some(p => p.value === current)
      const customSelected = customOpen || isCustomValue

      const presetUnavailable = (preset) => {
        if (modelWindow === null) return null
        if (preset.value > modelWindow) return '高于当前模型窗口'
        if (preset.value < modelWindow && minimumLimit !== null && preset.value < minimumLimit) {
          return `低于当前模型最小可用上限 ${formatTokens(minimumLimit)}`
        }
        return null
      }

      const selectedOutputValue = currentOutput ?? reservedOutput ?? outputDefault ?? null
      const outputIsCustom = currentOutput !== null && !OUTPUT_PRESETS.some(p => p.value === currentOutput)
      const outputCustomSelected = outputCustomOpen || outputIsCustom
      const outputActivePreset = OUTPUT_PRESETS.findIndex(p => p.value === selectedOutputValue)
      const outputIndicatorIndex = outputCustomSelected ? OUTPUT_PRESETS.length : outputActivePreset

      const activePresetIndex = PRESETS.findIndex(p => p.value === selectedPresetValue)
      const indicatorIndex = customSelected ? 3 : activePresetIndex
      const indicatorMuted = customSelected
        ? limitInvalid
        : indicatorIndex >= 0 && presetUnavailable(PRESETS[indicatorIndex]) !== null

      const presetButton = (preset) => {
        const active = selectedPresetValue === preset.value
        const unavailable = presetUnavailable(preset)
        const presetDisabled = locked || unavailable !== null
        return h('button', {
          key: preset.value, type: 'button', disabled: presetDisabled,
          'aria-pressed': active,
          title: unavailable === null ? preset.name : `${preset.name}：${unavailable}`,
          style: {
            ...segmentBase, ...(active && unavailable === null ? segmentActive : {}),
            cursor: presetDisabled ? 'default' : 'pointer',
            opacity: unavailable === null ? 1 : 0.4,
          },
          onClick: (event) => { event.stopPropagation(); applyPreset(preset) },
        }, preset.label)
      }

      return h('div', {
        style: rootStyle,
      },
        h('div', { style: headingRowStyle },
          h('span', { style: titleStyle }, '本次会话上下文上限'),
          current === null
            ? null
            : h('button', {
              type: 'button', disabled: locked, style: resetButtonStyle,
              title: '恢复为默认上下文窗口',
              onClick: (event) => { event.stopPropagation(); clear() },
            }, '恢复默认'),
        ),

        h('div', {
          role: 'group', 'aria-label': '本次会话上下文上限预设',
          style: { ...segmentStyle, position: 'relative' },
        },
          indicatorIndex < 0
            ? null
            : h('div', {
              'aria-hidden': true,
              style: {
                ...segmentIndicatorStyle,
                display: 'block',
                transform: `translateX(calc(${indicatorIndex} * (100% + 2px)))`,
                opacity: indicatorMuted ? 0.35 : 1,
              },
            }),
          PRESETS.map(presetButton),
          h('button', {
            type: 'button', disabled: locked,
            'aria-pressed': customSelected,
            title: '自定义上限',
            style: {
              ...segmentBase, ...(customSelected ? segmentActive : {}),
            },
            onClick: (event) => {
              event.stopPropagation()
              setCustomOpen(open => !open)
            },
          }, '自定义'),
        ),

        customOpen || isCustomValue
          ? h('div', { style: customRowStyle },
            h('input', {
              type: 'text', inputMode: 'numeric', value, disabled: locked, readOnly: pending,
              placeholder: minimumLimit === null ? '输入 token 数' : `≥ ${formatTokens(minimumLimit)}`,
              'aria-label': '本次会话上下文上限（tokens）',
              'aria-invalid': limitInvalid,
              style: inputStyle,
              onChange: event => setValue(event.target.value),
              onKeyDown: (event) => {
                if (event.key === 'Enter') {
                  event.preventDefault()
                  save()
                }
                if (event.key === 'Escape') {
                  event.preventDefault()
                  dismiss()
                }
              },
            }),
            h('button', {
              type: 'button', disabled: locked, style: applyButtonStyle,
              onClick: (event) => { event.stopPropagation(); save() },
            }, '应用'),
          )
          : null,

        h('div', { style: headingRowStyle },
          h('span', { style: titleStyle }, '本次会话输出上限'),
          currentOutput === null
            ? null
            : h('button', {
              type: 'button', disabled: locked, style: resetButtonStyle,
              title: '恢复为模型默认输出上限',
              onClick: (event) => { event.stopPropagation(); clearOutput() },
            }, '恢复默认'),
        ),

        h('div', {
          role: 'group', 'aria-label': '本次会话输出上限预设',
          style: { ...segmentStyle, position: 'relative', gridTemplateColumns: 'repeat(3, minmax(0, 1fr))' },
        },
          outputIndicatorIndex < 0
            ? null
            : h('div', {
              'aria-hidden': true,
              style: {
                ...segmentIndicatorStyle,
                display: 'block',
                width: 'calc((100% - 10px) / 3)',
                transform: `translateX(calc(${outputIndicatorIndex} * (100% + 2px)))`,
                opacity: 1,
              },
            }),
          OUTPUT_PRESETS.map(preset => h('button', {
            key: preset.value, type: 'button', disabled: locked,
            'aria-pressed': selectedOutputValue === preset.value,
            title: preset.name,
            style: {
              ...segmentBase,
              ...(selectedOutputValue === preset.value ? segmentActive : {}),
            },
            onClick: (event) => { event.stopPropagation(); applyOutputPreset(preset) },
          }, preset.label)),
          h('button', {
            type: 'button', disabled: locked,
            'aria-pressed': outputCustomSelected,
            title: '自定义上限',
            style: {
              ...segmentBase, ...(outputCustomSelected ? segmentActive : {}),
            },
            onClick: (event) => {
              event.stopPropagation()
              setOutputCustomOpen(open => !open)
            },
          }, '自定义'),
        ),

        outputCustomOpen || outputIsCustom
          ? h('div', { style: customRowStyle },
            h('input', {
              type: 'text', inputMode: 'numeric', value: outputValue, disabled: locked, readOnly: pending,
              placeholder: outputDefault === null ? '输入 token 数' : `默认 ${formatTokens(outputDefault)}`,
              'aria-label': '本次会话输出上限（tokens）',
              style: inputStyle,
              onChange: event => setOutputValue(event.target.value),
              onKeyDown: (event) => {
                if (event.key === 'Enter') {
                  event.preventDefault()
                  saveOutput()
                }
                if (event.key === 'Escape') {
                  event.preventDefault()
                  dismiss()
                }
              },
            }),
            h('button', {
              type: 'button', disabled: locked, style: applyButtonStyle,
              onClick: (event) => { event.stopPropagation(); saveOutput() },
            }, '应用'),
          )
          : null,

        h('div', { style: infoStyle },
          h('span', {
            title: thresholdTokens === null ? undefined : '按默认压缩公式计算的触发阈值',
            style: infoItemStyle,
          }, thresholdTokens === null
            ? (modelWindow === null ? '仅影响当前会话' : `上下文 ${formatTokens(modelWindow)}`)
            : `阈值 ${formatTokens(thresholdTokens)}`),
          totalTokens === null
            ? null
            : h('span', { style: infoItemStyle }, `当前 ${compactTokens(totalTokens)}`),
        ),

        h('div', { style: infoStyle },
          h('span', {
            title: '本次请求实际携带的输出预留（max_tokens）',
            style: infoItemStyle,
          }, `输出 ${compactTokens(selectedOutputValue)}`),
          outputDefault === null
            ? null
            : h('span', { style: infoItemStyle }, `默认为 ${compactTokens(outputDefault)}`),
        ),

        limitInvalid
          ? h('div', { role: 'alert', style: warningStyle },
            h('span', null,
              '此上限暂不可用，仍按默认窗口运行'
              + (minimumLimit === null ? '' : `；最小可用值 ${formatTokens(minimumLimit)}`)))
          : null,

        needsCompression
          ? h('div', { role: 'alert', style: { ...warningStyle, flexDirection: 'column', gap: 6 } },
            h('span', { style: { fontWeight: 500 } },
              '所选上限低于当前上下文用量，需先触发压缩'),
            h('span', null,
              !hasEngine || !autoCompaction
                ? '当前会话未启用自动压缩：请先手动执行 /compact 压缩历史，再按所选上限继续。'
                : agentStatus === 'running'
                  ? '当前会话正在运行：发送下一条消息前会自动压缩；也可在会话空闲后输入 /compact 立即压缩。'
                  : '发送下一条消息前会自动压缩；也可以现在压缩历史，然后按所选上限继续。'),
            agentStatus === 'running' || !hasEngine || !autoCompaction
              ? null
              : h('button', {
                type: 'button', disabled: locked,
                'aria-busy': compacting,
                style: {
                  alignSelf: 'flex-start', height: 24, padding: '0 9px',
                  border: '1px solid var(--dsw-alias-border-l2, currentColor)',
                  borderRadius: 'var(--dsw-radius-sm, 4px)',
                  background: 'transparent', color: 'inherit',
                  font: 'inherit', fontSize: 11, lineHeight: '20px',
                  cursor: locked ? 'default' : 'pointer', opacity: compacting ? 0.6 : 1,
                },
                onClick: (event) => { event.stopPropagation(); compact() },
              }, compacting ? '压缩中…' : '立即压缩'),
          )
          : null,

        message === ''
          ? null
          : h('div', { style: { ...hintStyle, display: 'flex', alignItems: 'center', gap: 6 } },
            h('span', { style: { flex: '1 1 auto' } }, message),
          ),

        h('div', { style: messageStyle },
          h('span', null,
            '两项均仅影响当前会话并持久保存；输出上限从下一轮请求起生效，自动压缩仍沿用默认阈值公式。')),
      )
    }

    return {
      inject: ['slots', 'remote', 'remote.commands'],
      apply(ctx) {
        commands = ctx.remote?.commands ?? null
        ctx.effect(() => () => { commands = null }, 'session-context-limit: commands')
        ctx.slots.inject('conversation.input.model.options', () => ctx.slots.register({
          name: 'conversation.input.model.options', id: 'session-context-limit', order: 90,
        }, SessionContextLimit))
      },
    }
  },
})
