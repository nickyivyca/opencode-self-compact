# opencode-self-compact

An [opencode](https://github.com/sst/opencode) 2.x plugin. It adds a `self_compact` tool that
lets an agent compact its own session, then either carry on with a stated next step or stop.

Use it for long unattended work: the agent writes its findings to files, compacts at a point it
chooses, with instructions on what the summary must keep, and resumes. opencode's own automatic
compaction still runs at the context threshold; this tool is for compacting on purpose.

## How it works

1. The agent calls `self_compact` with `compact` (what the summary must keep) and either
   `resume` (the next step) or `compact_only: true`.
2. The tool checks the input. Each text must be one line of printable ASCII, at most
   `maxChars` (600) characters. Exactly one of `resume` and `compact_only` must be given.
   `resume` must not start with `/`, `!` or `#`. Only one request may be pending per session.
3. The tool asks permission for action `self_compact` (`permission.assert`). Your permission
   rules decide: `allow`, `deny`, or `ask`. With `ask`, a person approves it, or a permission
   reviewer plugin reviews it. The request carries the tool input and, if `conditionsFile` is
   set, that file's text as `metadata.review`.
4. The tool queues a compaction with delivery `queue`, so it runs when the current turn ends.
5. The plugin's `compaction` hook adds the agent's `compact` text to the summary request.
6. When the compaction ends, the plugin sends `resume` as a **synthetic** message. That starts
   the next turn. A synthetic message is not user input, so it carries no user authority.
   With `compact_only`, nothing is sent. If the compaction fails, nothing is sent. If the
   request is older than `staleMinutes` when the compaction ends, nothing is sent.

## Config

```json
{
  "plugins": [
    {
      "package": "opencode-self-compact",
      "options": {
        "conditionsFile": "~/path/to/conditions.md",
        "staleMinutes": 60,
        "maxChars": 600,
        "keepList": "",
        "log": "~/.local/state/opencode/self-compact/calls.jsonl"
      }
    }
  ],
  "permissions": [
    { "action": "self_compact", "resource": "*", "effect": "ask" }
  ]
}
```

| Option | Default | What it does |
|---|---|---|
| `conditionsFile` | none | Text sent with each permission request as `metadata.review`, for a reviewer to apply. It comes from your config, never from the agent. |
| `staleMinutes` | 60 | A pending request older than this gets no resume. |
| `maxChars` | 600 | Length limit for `compact` and `resume`. |
| `keepList` | none | Text added to the summary request of every compaction, automatic ones included. Example: "every file path named in the session". |
| `log` | `$XDG_STATE_HOME/opencode/self-compact/calls.jsonl` | JSON Lines log of calls and outcomes. `false` turns it off. |

The resource is `resume` or `compact-only`, so rules can treat the two apart.

## Reviewer

[opencode-auto-permissions](https://github.com/nickyivyca/opencode-auto-permissions) (branch
`feat/v2-port`) reviews `self_compact` asks with an LLM. It shows the reviewer the tool input
and the `metadata.review` conditions as their own prompt section.

## Tests

`npm test` runs the input checks and the pending-request store (`node --test`).

## License

MIT
