# Using OpenAI Models

Open-Inspect supports OpenAI Codex models in addition to Anthropic Claude models. This guide covers
how to configure your deployment to use them.

OpenAI subscriptions are managed as personal provider accounts: each belongs to the member who
connected it, and only that member can use it. Sessions can use your own default, select one of your
own accounts, or explicitly use API-key mode.

---

## Supported Models

See [Available Models — OpenAI](AVAILABLE_MODELS.md#openai) for supported model IDs, reasoning
effort options, and defaults.

Existing sessions, saved defaults, bot settings and automations that select a retired model resolve
to a GPT-6 successor when used:

| Retired model                              | Resolves to                                |
| ------------------------------------------ | ------------------------------------------ |
| `gpt-5.3-codex`, `gpt-5.3-codex-spark`     | `openai/gpt-6-sol`                         |
| `gpt-5.4`, `gpt-5.5`, `gpt-5.6-sol`        | `openai/gpt-6.2-sol`                       |
| `gpt-5.6-terra`                            | `openai/gpt-6.1-terra`                     |
| `gpt-5.6-luna`                             | `openai/gpt-6-luna`                        |
| `amazon-bedrock/global.openai.gpt-5.6-sol` | `amazon-bedrock/global.openai.gpt-6.2-sol` |

The retired models are no longer offered in the picker; update saved defaults and automations to a
model available to your account.

---

## Setup

### Step 1: Connect ChatGPT

1. Open **Settings > Provider Accounts**.
2. Choose Connect > ChatGPT. Device authorization starts automatically.
3. Use **Open ChatGPT Settings** and enable device code authorization for Codex.
4. Use **Open Device Authorization**, then enter the code shown by Open-Inspect when OpenAI asks for
   it.
5. Keep the dialog open while Open-Inspect waits for authorization. The new account appears after
   OpenAI confirms the connection.

Open-Inspect creates the account as **ChatGPT account** by default. Use **Rename** afterward if you
want a different display name. Provider accounts are personal: the account is owned by whoever
connected it and nobody else can run sessions on it, because a subscription seat belongs to its
named holder.

### Step 2: Configure Defaults

In the OpenAI row under Your defaults in **Settings > Provider Accounts** (each member sets their
own):

1. Choose the Default account your sessions use when you do not pick one. Your first connected
   account becomes it; No default (API key) clears it.
2. Choose Bot sessions:
   - Use my default account makes the Slack, GitHub, and Linear sessions you trigger use your
     subscription account.
   - Use the API key keeps them on the existing API-key path.

Defaults are resolved when a session starts. Changing them does not move a running session to a
different paid account.

### Step 3: Select Authentication

Choose an OpenAI model when creating a session and use the **OpenAI authentication** selector to
choose your default, one of your own connected accounts, or No account for API-key mode. Account
mode overrides `OPENAI_API_KEY` for that session.

Automation editors expose a control for every subscription provider. Not pinned: API key runs on the
API key and never uses a default. On an automation you own personally you can pin one of your own
accounts; each run checks that you still own it. Team-owned automations run on API keys only.

---

## How It Works

The OpenAI device authorization result is encrypted with `PROVIDER_ACCOUNTS_ENCRYPTION_KEY` in the
control plane and is never exposed to the browser or sandboxes. A session stores the selected
account ID, not credential material. When the sandbox needs OpenAI access, its runtime plugin calls
the sandbox-authenticated `POST /sessions/:id/provider-auth/openai/access-token` endpoint. The
control plane refreshes and rotates the account credential and returns only short-lived access
material.

Children inherit their parent's pinned provider authentication only when the child's creator owns
the account; otherwise it is resolved again for that creator. Disabling or archiving an account
blocks future broker calls, but an access token already issued to a running sandbox remains usable
until it expires.

## Deployment and Coexistence

Legacy scoped OAuth and provider accounts can coexist. Existing sessions retain their legacy
binding. Add and verify provider accounts at any time, then set your own default when your new
sessions should use that account. Defaults never move existing sessions. The settings page lists
remaining legacy OAuth key locations; remove them only after dependent legacy-bound sessions are no
longer needed. Older manually provisioned credentials continue to work, but new ChatGPT accounts
should use the first-party device authorization flow in Settings. Do not copy the same rotating
refresh token into both credential systems.

---

## Troubleshooting

### Model doesn't appear in the dropdown

Ensure your deployment is up to date. OpenAI model support requires the latest version of
Open-Inspect.

### Session fails to start with an OpenAI model

Confirm that the selected/default OpenAI account is active and the account is verified. If the
session explicitly uses API-key mode, confirm `OPENAI_API_KEY` is available in its secret scope.

### "Token refresh failed" errors

The OAuth grant may have been revoked, expired, or rotated elsewhere. Use **Reconnect** on the
existing account and complete the same device authorization flow. Reconnect preserves the account's
display name and must authenticate the same OpenAI account identity; connect a new provider account
if the identity changed.
