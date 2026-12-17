# dsh-session-context-limit

A DeepSeek Harness (DSH) Web plugin: set a **lower effective context-window
limit for the current session** from the model menu. Automatic compaction keeps
using the default trigger formula — only the window `W` is replaced by the
session limit.

## Features

- Adds a “本次会话上下文上限 / Session context limit” row to the model/reasoning
  menu of the Web composer, with 300K / 600K / 1M presets and a custom token
  input. Presets the active model cannot use are disabled with the reason.
- Per-session and persistent: the limit is stored outside the session log and
  survives restarts; other sessions keep the model's default window.
- Keeps the shipped compaction threshold formula:

  `floor(min(W' × thresholdRatio, W' − O − headroomTokens))`

  where `W' = min(model window, session limit)`, `O` is the request's output
  reservation, and `thresholdRatio`, `headroomTokens`, `retainRatio` /
  `retainTokens` (including `modelPolicies` overrides) are read from the
  active compaction backend.
- Shows the effective window, trigger threshold, and current token usage.
- If a chosen limit is lower than the current context usage, the menu warns
  that compression must happen first: an idle session offers **立即压缩**
  (runs the shipped `/compact`), and a running session says the next send
  compacts automatically before the request; with automatic compaction off
  it asks for a manual `/compact`.
- Rejects limits at or above the model window and limits too low for the
  default formula; reports the smallest workable limit for the active model.
- When a workable limit is set, the session's `request/context.contextWindow`
  is lowered accordingly, so context-usage displays in other plugins also show
  the effective window.
- Clearing the value restores the model's default window.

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
2. Enter a token limit in **本次会话上下文上限** and press **应用**.
3. The limit takes effect from the next step; **恢复** clears it.

## Compatibility

- DSH `>= 0.2.2-rc.5`
- Web surface only (`dsh.bundle.patch` + client module)

## License

MIT
