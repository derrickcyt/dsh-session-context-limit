# Session context and output limits

Adds context-window and output-limit controls to the model menu of the DSH Web composer for the current session, plus model-default capability declarations for the plugin.

## What it does

- Sets a per-session effective context window limit (tokens), lower than the routed model's declared window.
- Sets a per-session output cap (`max_tokens`), with 128K / 256K presets and a custom positive integer. The effective cap is the saved session value, else an explicit request/agent value, else a model default declared by this plugin, else the adapter default.
- Plugin configuration `modelDefaults` can declare exact provider/model `contextWindow` and `outputLimit` defaults. The shipped bundle declares `tencent-intranet/deepseek-v4.1-flash-ioa` as 600,000 context / 128,000 output. Those defaults feed model metadata, request preparation, and compaction reservation; other models are untouched.
- Each session's saved output cap is applied to every request proposal. Changing it revalidates an existing context limit because a larger output reservation can remove the compaction pressure budget.
- The model menu shows both effective values, the model's default output, and the compaction threshold.
- Automatic compaction uses the shipped default threshold formula with `W` replaced by `min(model window, session limit)`:

  `floor(min(W' × thresholdRatio, W' − O − headroomTokens))`

  where `O` is the request's output reservation and the policy values (`thresholdRatio`, `headroomTokens`, `retainRatio`/`retainTokens`) come from the active compaction backend (including `modelPolicies`).
- The limit is stored outside the session log in the `session_context_limit` storage domain, so it survives restarts and affects only the selected session.
- Clearing a value restores the model's default window or default output. Limits at or above the model window are rejected, as are limits too low to leave compaction pressure budget or a retention target below the threshold.
- The smallest workable limit depends on the routed model: with the default output reservation and the default headroom, a saved limit can be lower than `reserved output + headroomTokens`, or leave retention at/above the threshold, and then the default formula has no trigger threshold. Such a value is shown in the menu as unavailable and ignored (the session keeps its model window) until it is raised; the menu reports the smallest workable limit for the active model.
- A workable limit is also reflected in the session's `request/context.contextWindow` on the next request, so other context-usage displays show the effective window.
- When a workable saved (or previewed) limit is below the current context
  usage, the menu warns that compression must happen first. For an idle
  session it offers **立即压缩**, which dispatches the shipped `/compact`
  command; a running session is told that the next send compacts
  automatically in the pre-step hook. When automatic compaction is turned
  off, the prompt instead asks for a manual `/compact`.
- The compression itself is performed by the session's active compaction engine; the no-model tool-result pruning pass runs first when mounted.
