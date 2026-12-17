/**
 * Client half: one "effective context limit for this session" row in the
 * model/reasoning menu. Saving writes the per-session limit through the
 * Host plugin's authenticated HTTP route; clearing restores the model window.
 */
window.__ModuleLoader__.load({
  id: 'dsh-session-context-limit',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useState, useEffect, useCallback } = React

    const API = 'api/session-context-limit'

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

      const save = () => {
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
        }, (error) => {
          reportFailure(error instanceof Error ? error.message : String(error))
        }).finally(() => { setPending(false) })
      }

      const clear = () => {
        setPending(true)
        setMessage('')
        writeLimit(sessionId, null).then((info) => {
          applyInfo(info)
          setMessage('已恢复为模型默认窗口')
        }, (error) => {
          reportFailure(error instanceof Error ? error.message : String(error))
        }).finally(() => { setPending(false) })
      }

      const rowStyle = {
        display: 'flex', alignItems: 'center', justifyContent: 'space-between',
        gap: 8, minHeight: 34, padding: '0 8px', borderRadius: 'var(--dsw-radius-md)',
        color: 'var(--dsw-alias-label-primary)', fontSize: 13, lineHeight: '20px',
      }
      const captionStyle = { color: 'var(--dsw-alias-label-caption)', fontSize: 11, lineHeight: '16px' }
      const inputStyle = {
        width: 96, minWidth: 0, padding: '3px 6px', font: 'inherit', fontSize: 12,
        color: 'var(--dsw-alias-label-primary)',
        background: 'var(--dsw-alias-bg-input, transparent)',
        border: '1px solid var(--dsw-alias-border-default, currentColor)',
        borderRadius: 'var(--dsw-radius-sm, 4px)', boxSizing: 'border-box',
      }
      const disabledStyle = (disabled) => disabled ? 'default' : 'pointer'
      const buttonStyle = {
        padding: '3px 8px', font: 'inherit', fontSize: 12, cursor: disabledStyle(pending || locked),
        color: 'var(--dsw-alias-label-primary)',
        background: 'var(--dsw-alias-bg-subtle, transparent)',
        border: '1px solid var(--dsw-alias-border-default, currentColor)',
        borderRadius: 'var(--dsw-radius-sm, 4px)',
        whiteSpace: 'nowrap',
      }

      return h('div', { style: { padding: '2px 0' } },
        h('div', { style: rowStyle },
          h('span', { style: { display: 'inline-flex', flexDirection: 'column', minWidth: 0 } },
            h('span', null, '本次会话上下文上限'),
            h('span', { style: captionStyle },
              (modelWindow === null ? '仅影响当前会话；留空恢复默认' : `模型默认 ${modelWindow.toLocaleString()} tokens`)
                + (effectiveWindow === null || effectiveWindow === modelWindow ? '' : ` · 生效 ${effectiveWindow.toLocaleString()}`)
                + (thresholdTokens === null ? '' : ` · 触发阈值 ${thresholdTokens.toLocaleString()}`)
                + (totalTokens === null ? '' : ` · 当前约 ${totalTokens.toLocaleString()}`)),
          ),
          h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: 6, flex: '0 0 auto' } },
            h('input', {
              type: 'text', inputMode: 'numeric', value, disabled: pending || locked,
              placeholder: modelWindow === null ? 'tokens' : String(modelWindow),
              'aria-label': '本次会话上下文上限（tokens）',
              style: inputStyle,
              onClick: event => event.stopPropagation(),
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
              type: 'button', disabled: pending || locked, style: buttonStyle,
              onClick: event => { event.stopPropagation(); save() },
            }, '应用'),
            current === null
              ? null
              : h('button', {
                type: 'button', disabled: pending || locked, style: buttonStyle,
                title: '恢复为模型默认上下文窗口',
                onClick: event => { event.stopPropagation(); clear() },
              }, '恢复'),
          ),
        ),
        limitInvalid
          ? h('div', { role: 'alert', style: { padding: '0 8px 4px 8px', ...captionStyle, color: 'var(--dsw-alias-state-danger-primary, #d9534f)' } },
            '已保存的上限对当前模型不可用：按默认公式无法形成压缩触发阈值，当前仍按 '
            + (effectiveWindow === null ? '模型默认窗口' : `${effectiveWindow.toLocaleString()} tokens`)
            + ' 运行' + (minimumLimit === null ? '。' : `；请填写不小于 ${minimumLimit.toLocaleString()} tokens 的值。`))
          : null,
        message === '' ? null : h('div', { style: { padding: '0 8px 4px 8px', ...captionStyle } }, message),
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
