# dsh-session-context-limit

A DeepSeek Harness (DSH) Web plugin: set a **lower effective context-window
limit** and an **output-token cap** for the current session from the model
menu, and optionally declare model-default capabilities. Automatic compaction
keeps using the default trigger formula — only the window `W` is replaced by
the session limit.

## Highlights

- **One control for two coupled limits.** Pick a context ceiling and a
  single-request output cap together in the model menu. Every save revalidates
  the other value, because a larger output reservation can consume the pressure
  budget the context limit needs for compaction.
- **Uses the active compressor's own rules.** Instead of inventing a threshold,
  the plugin keeps the shipped formula
  `floor(min(W' × thresholdRatio, W' − O − headroomTokens))` and substitutes the
  session's effective `W'`. Threshold and availability follow the routed model
  and the active compaction policy.
- **Defaults stay separate from native model capacity.** `defaultContextLimit`
  is only where **恢复默认** returns; `contextWindow` can only lower a model's
  advertised ceiling. The bundled 600K default for
  `deepseek-v4.1-flash-ioa` no longer hides its native 1M window, so 1M remains
  an explicit selectable limit.
- **Tells you what to do when the new limit is below current usage.** The menu
  shows current tokens and the compaction threshold. An idle session offers
  **立即压缩**; a running session is told that the next send compacts before the
  request; with automatic compaction off it asks for a manual `/compact`.
- **Persistent per-session settings.** Values live outside the session log and
  survive restarts without affecting other sessions; other displays that read
  `request/context.contextWindow` see the same effective window.
- **Model defaults are configurable.** `modelDefaults` can set a default session
  ceiling, a default output cap, or lower a model's native window. Models without
  an entry keep their adapter values.

The bundled example is `tencent-intranet/deepseek-v4.1-flash-ioa`: a 600,000
default session limit and a 128,000 default output, with the native 1,000,000
window still available.

## Features

- Adds **本次会话上下文上限** (300K / 600K / 1M / custom) and **本次会话输出上限**
  (128K / 256K / custom) rows to the model/reasoning menu of the Web composer.
  Context presets the active model cannot use are disabled with the reason.
- The bundled configuration declares a default session context limit of
  600,000 tokens and a default output limit of 128,000 tokens for
  `tencent-intranet/deepseek-v4.1-flash-ioa`, while leaving the model's native
  1,000,000-token context window intact. A default session limit never raises
  or lowers the advertised model capability; 1M therefore remains selectable and
  is stored as an explicit session limit. Other models keep their adapter
  values. Per-session choices override the defaults.
- Per-session and persistent: both settings are stored outside the session log
  and survive restarts; other sessions keep the model defaults.
- Keeps the shipped compaction threshold formula:

  `floor(min(W' × thresholdRatio, W' − O − headroomTokens))`

  where `W' = min(model window, session limit)`, `O` is the request's output
  reservation, and `thresholdRatio`, `headroomTokens`, `retainRatio` /
  `retainTokens` (including `modelPolicies` overrides) are read from the
  active compaction backend.
- Shows the effective window, trigger threshold, current token usage, the
  effective output reservation, and the model's default output.
- If a chosen limit is lower than the current context usage, the menu warns
  that compression must happen first: an idle session offers **立即压缩**
  (runs the shipped `/compact`), and a running session says the next send
  compacts automatically before the request; with automatic compaction off
  it asks for a manual `/compact`.
- Accepts limits up to the model's native window (the native window itself is a
  valid explicit choice) and rejects limits above it or too low for the default
  formula; reports the smallest workable limit for the active model.
- When a workable limit is set, the session's `request/context.contextWindow`
  is lowered accordingly, so context-usage displays in other plugins also show
  the effective window.
- Clearing a value restores the configured default session limit (600,000 for
  the bundled model) or the model's default output.
- The output limit is applied to every prepared request for that session, so it
  also determines the output reservation used by the default compaction formula.
  A context limit that is valid under the default output may be rejected when a
  larger output limit would leave no compaction pressure budget.

## Install

From npm (published name `dsh-session-context-limit`):

```sh
dsh plugin --profile web add dsh-session-context-limit
```

Or install from this repository after cloning:

```sh
dsh plugin --profile web add github:derrickcyt/dsh-session-context-limit
```

Restart `dsh web` after installing if the plugin list requires it.

## Usage

1. Open a Web session and click the model name in the composer.
2. Pick or enter a limit in **本次会话上下文上限** and press **应用**.
3. Pick or enter an output cap in **本次会话输出上限** and press **应用**.
4. Both take effect from the next request; **恢复默认** clears the setting.

`modelDefaults` is plugin configuration (not a per-session control):

```yaml
- id: session-context-limit
  config:
    modelDefaults:
      - provider: tencent-intranet
        model: deepseek-v4.1-flash-ioa
        defaultContextLimit: 600000
        outputLimit: 128000
```

The plugin bundle ships that entry in its `cordis.patch.yml`; override the row's
whole `config` in the profile patch if you need different defaults. Context
limits must be strictly below the effective model window and leave room for
the default compaction formula.

## Compatibility

- DSH `>= 0.2.2-rc.5`
- `v1.2.1` declares the host plugin's required services (`storageDomain`, `connection`, `llm`, `agents`, `tokenMeter`) so DSH waits for them before activating the HTTP settings route.
- `v1.2.2` separates a model's native capability (`contextWindow`) from the configured default session limit (`defaultContextLimit`). The bundled 600K default no longer hides the model's native 1M window, so the 1M preset is selectable again.
- `v1.2.3` fits the plugin controls inside the host's 240px model detail/menu surface so no content is clipped horizontally.
- Web surface only (`dsh.bundle.patch` + client module)

## License

MIT
