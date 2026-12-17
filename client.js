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
    const PRESETS = [
      { value: 300000, label: '300K', name: '300,000 tokens' },
      { value: 600000, label: '600K', name: '600,000 tokens' },
      { value: 1000000, label: '1M', name: '1,000,000 tokens' },
    ]

    async function readLimit(sessionId) {
      const response = await fetch(`${API}?sessionId=${encodeURIComponent(sessionId)}`, {
        headers: { accept: 'application/json' },
      })
      if (!response.ok) throw new Error(`读取失败 (HTTP ${response.status})`)
      return response.json()
    }

    async function writeLimit(sessionId, limit) {
      const response = await fetch(API, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ sessionId, limit }),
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
      const [effectiveWindow, setEffectiveWindow] = useState(null)
      const [thresholdTokens, setThresholdTokens] = useState(null)
      const [minimumLimit, setMinimumLimit] = useState(null)
      const [limitInvalid, setLimitInvalid] = useState(false)
      const [totalTokens, setTotalTokens] = useState(null)
      const [pending, setPending] = useState(false)
      const [message, setMessage] = useState('')
      const [customOpen, setCustomOpen] = useState(false)

      const applyInfo = useCallback((info) => {
        setCurrent(Number.isInteger(info.limit) ? info.limit : null)
        setModelWindow(Number.isInteger(info.modelWindow) ? info.modelWindow : null)
        setEffectiveWindow(Number.isInteger(info.effectiveWindow) ? info.effectiveWindow : null)
        setThresholdTokens(Number.isInteger(info.thresholdTokens) ? info.thresholdTokens : null)
        setMinimumLimit(Number.isInteger(info.minimumLimit) ? info.minimumLimit : null)
        setLimitInvalid(info.limitInvalid === true)
        setTotalTokens(Number.isInteger(info.totalTokens) ? info.totalTokens : null)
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
        writeLimit(sessionId, limit).then((info) => {
          applyInfo(info)
          setMessage('已保存，本轮下一次请求前生效')
          setCustomOpen(false)
        }, (error) => {
          reportFailure(error instanceof Error ? error.message : String(error))
        }).finally(() => { setPending(false) })
      }

      const applyPreset = (preset) => {
        if (blocked) return
        // 1M equals the model window and therefore clears the override.
        const limit = preset.value
        setPending(true)
        setMessage('')
        writeLimit(sessionId, limit === modelWindow ? null : limit).then((info) => {
          applyInfo(info)
          setMessage(limit === modelWindow ? '已恢复为模型默认窗口' : `已设为 ${preset.name}，本轮下一次请求前生效`)
          setCustomOpen(false)
        }, (error) => {
          reportFailure(error instanceof Error ? error.message : String(error))
        }).finally(() => { setPending(false) })
      }

      const clear = () => {
        if (blocked) return
        setPending(true)
        setMessage('')
        writeLimit(sessionId, null).then((info) => {
          applyInfo(info)
          setMessage('已恢复为模型默认窗口')
        }, (error) => {
          reportFailure(error instanceof Error ? error.message : String(error))
        }).finally(() => { setPending(false) })
      }

      const rootStyle = {
        padding: '6px 8px 8px', display: 'flex', flexDirection: 'column',
        gap: 8, minWidth: 264, boxSizing: 'border-box',
        color: 'var(--dsw-alias-label-primary)',
      }
      const headingRowStyle = { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }
      const titleStyle = { fontSize: 13, lineHeight: '20px', fontWeight: 500 }
      const resetButtonStyle = {
        padding: 0, border: 'none', background: 'transparent',
        color: 'var(--dsw-alias-label-tertiary)', fontSize: 11, lineHeight: '16px',
        cursor: blocked || current === null ? 'default' : 'pointer',
        opacity: current === null ? 0.45 : 1,
      }
      const captionStyle = { color: 'var(--dsw-alias-label-tertiary)', fontSize: 11, lineHeight: '16px' }
      const segmentStyle = {
        display: 'grid', gridTemplateColumns: 'repeat(4, minmax(0, 1fr))', gap: 2,
        padding: 2, borderRadius: 'var(--dsw-radius-md)',
        background: 'var(--dsw-alias-bg-module-platform, var(--dsw-alias-bg-subtle, transparent))',
        border: '1px solid var(--dsw-alias-border-l2, transparent)',
      }
      const segmentBase = {
        position: 'relative', zIndex: 1,
        height: 28, padding: 0, border: 'none', borderRadius: 'var(--dsw-radius-sm, 4px)',
        background: 'transparent', color: 'var(--dsw-alias-label-secondary)',
        font: 'inherit', fontSize: 12, lineHeight: '20px', cursor: blocked ? 'default' : 'pointer',
        whiteSpace: 'nowrap', outline: 'none', transition: 'color 160ms ease, font-weight 160ms ease',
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
      const customRowStyle = { display: 'flex', alignItems: 'center', gap: 6 }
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
      const infoStyle = { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, ...captionStyle }
      const hintStyle = {
        padding: '5px 7px', borderRadius: 'var(--dsw-radius-sm, 4px)',
        background: 'var(--dsw-alias-bg-module-platform, var(--dsw-alias-bg-subtle, transparent))',
        color: 'var(--dsw-alias-label-tertiary)', fontSize: 11, lineHeight: '16px',
      }
      const warningStyle = {
        display: 'flex', alignItems: 'flex-start', gap: 6, padding: '6px 7px',
        borderRadius: 'var(--dsw-radius-md)', fontSize: 11, lineHeight: '16px',
        background: 'var(--dsw-alias-interactive-bg-hover-danger, var(--dsw-alias-bg-subtle, transparent))',
        color: 'var(--dsw-alias-state-error-primary, #d9534f)',
      }
      const messageStyle = { ...captionStyle, paddingLeft: 2 }

      const selectedPresetValue = current ?? (modelWindow ?? null)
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
              title: '恢复为模型默认上下文窗口',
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

        h('div', { style: infoStyle },
          h('span', {
            title: thresholdTokens === null ? undefined : '按默认压缩公式计算的触发阈值',
            style: { whiteSpace: 'nowrap' },
          }, thresholdTokens === null
            ? (modelWindow === null ? '仅影响当前会话' : `模型默认 ${formatTokens(modelWindow)}`)
            : `阈值 ${formatTokens(thresholdTokens)}`),
          totalTokens === null
            ? null
            : h('span', { style: { whiteSpace: 'nowrap' } }, `当前 ${compactTokens(totalTokens)}`),
        ),

        limitInvalid
          ? h('div', { role: 'alert', style: warningStyle },
            h('span', null,
              '此上限暂不可用，仍按模型默认窗口运行'
              + (minimumLimit === null ? '' : `；最小可用值 ${formatTokens(minimumLimit)}`)))
          : null,

        message === ''
          ? null
          : h('div', { style: { ...hintStyle, display: 'flex', alignItems: 'center', gap: 6 } },
            h('span', { style: { flex: '1 1 auto' } }, message),
          ),

        h('div', { style: messageStyle },
          '仅影响当前会话，持久保存；自动压缩沿用默认阈值公式。'),
      )
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('conversation.input.model.options', () => ctx.slots.register({
          name: 'conversation.input.model.options', id: 'session-context-limit', order: 90,
        }, SessionContextLimit))
      },
    }
  },
})
