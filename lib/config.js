// The Settings -> Models schema for this provider.
//
// The settings page describes a namespace from the plugin's exported `Config`
// and projects only `.volatile()` fields into the form. `models` is the one
// field the card edits: unset or empty offers every discovered model, a
// non-empty list is an exact allowlist in list order.
import z from '@deepseek-ai/schemastery'

export const Config = z.object({
  models: z.any().volatile().description(
    'Claude models for the picker. Unset = every model Claude reports. '
    + 'A non-empty list is an exact allowlist (ids or {id,name,contextWindow,...} objects), in list order.',
  ),
})
