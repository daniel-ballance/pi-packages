# ask-user

A Pi tool (`ask_user`) for asking the human a structured choice or free-text question through Pi's native UI, with explicit fallback behavior when unanswered or running without a UI.

## Tool

`ask_user` registers as a `model-only` tool with four fields:

| Field | Type | Purpose |
| --- | --- | --- |
| `question` | string (required) | Prompt shown to the human. |
| `options` | string[] (optional) | Choices presented via `ctx.ui.select`. Omit for free text. |
| `allowOther` | boolean (optional) | Adds `Other (type an answer)` beside `options` and opens `ctx.ui.input` when chosen. |
| `default` | string (optional) | Action the model should apply and report if the question cannot be answered or is dismissed. |

Without an interactive UI (`ctx.hasUI === false`), or when the human dismisses the dialog, the tool returns the stated `default` instruction. Without a `default`, it explicitly instructs the model not to treat silence as approval.

### RPC deadline

`ask_user` waits for an answer for as long as the question is open. For an RPC client that may never answer, set `PI_ASK_USER_TIMEOUT_MS` to a deadline in milliseconds; it covers free text after a choice too. A timeout is reported as no answer, not as a dismissal or an approval. Terminal dialogs have no deadline.

## Install

The [root package](../../README.md#install-from-github) includes `ask-user`. To install it alone from a local checkout after installing dependencies:

```sh
npm ci --ignore-scripts
pi install "$PWD/packages/ask-user"
```

Requires Pi 1.3.0+ and Node.js 22+.

## Development

```sh
npm --prefix packages/ask-user run check
npm --prefix packages/ask-user test
```
