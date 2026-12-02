# AI providers on Render

AgentHive can route text and tool calls directly to Google Gemini, Agnes AI, BlazeAPI, Cohere, NVIDIA NIM, OpenRouter, Requesty, and xKiro. Provider keys are read only by the server; they are never returned to the browser or stored in the workspace database.

## 1. Add provider keys to Render

In Render, open your AgentHive service, select **Environment**, and add the keys you want to use. Keep the names exactly as shown:

| Render variable | Provider |
| --- | --- |
| `GOOGLE_KEY` | Google Gemini |
| `AGNES_KEY` | Agnes AI |
| `BLAZE_KEY` | BlazeAPI |
| `COHERE_KEY` | Cohere |
| `NVIDIA_KEY` | NVIDIA NIM |
| `OPENROUTER_KEY` | OpenRouter |
| `REQUESTY_KEY` | Requesty |
| `XKIRO_KEY` | xKiro |

`GEMINI_API_KEY` is also accepted as an alias for `GOOGLE_KEY`. Do not paste API keys into chat, source code, or a public `.env` file. After saving Render environment changes, redeploy the service.

## 2. Provider endpoints and default models

The endpoints are built into AgentHive; you do not need to enter base URLs:

| Provider | API base URL | Default model |
| --- | --- | --- |
| Google Gemini | `https://generativelanguage.googleapis.com` | The configured Gemini model for the selected thinking level |
| Agnes AI | `https://apihub.agnes-ai.com/v1` | `agnes-2.0-flash` |
| BlazeAPI | `https://api.blazeapi.org/paid/v1` | `free/deepseek-v4.1-flash-temp` |
| Cohere | `https://api.cohere.ai/compatibility/v1` | `command-a-03-2025` |
| NVIDIA NIM | `https://integrate.api.nvidia.com/v1` | `nvidia/nemotron-3-ultra-550b-a55b` |
| OpenRouter | `https://openrouter.ai/api/v1` | `openrouter/auto` |
| Requesty | `https://router.requesty.ai/v1` | `vertex/gemini-4-neon` |
| xKiro | `https://api.xkiro.com/v1` | `mistralai/mistral-medium-3.5` |

Provider catalogs and access can change. If a default model is not available on your account, set its `*_MODEL` variable in Render to a model ID allowed by that provider. Changes to model variables require a redeploy.

### Thinking-level models

The workspace **Default thinking level** applies to Gemini and the other providers. For each non-Gemini provider, the matching `*_MODEL_SMART`, `*_MODEL_BALANCED`, or `*_MODEL_ECONOMY` variable selects a model for that level. For example:

```text
OPENROUTER_MODEL_SMART=provider/strong-model
OPENROUTER_MODEL_BALANCED=provider/general-model
OPENROUTER_MODEL_ECONOMY=provider/fast-model
```

Use the model IDs shown in that provider's catalog. If a level-specific variable is unset, AgentHive uses that provider's `*_MODEL` default. New workspaces remain **Balanced** by default, and saved preferences on existing workspaces are preserved.

## 3. Choose primary and fallback order

Open **Settings → AI** in each workspace. An admin can select a preferred provider or leave the setting on **Automatic**. If the preferred provider rejects its key, is rate-limited, or is temporarily unavailable, AgentHive tries the next configured provider.

The server fallback order defaults to:

```text
google,openrouter,nvidia,cohere,requesty,agnes,blaze,xkiro
```

To change it, set `AI_PROVIDER_ORDER` in Render to a comma-separated list of provider IDs, for example:

```text
AI_PROVIDER_ORDER=openrouter,google,cohere,nvidia,requesty,agnes,blaze,xkiro
```

The workspace preference is tried first; the remaining configured providers follow the server order. A workspace Gemini key continues to be used for Google Gemini and can also act as a fallback when a different provider is explicitly selected.

## 4. Check provider status and quota

In **Settings → AI**, review each provider's configured status, selected model for the workspace's default thinking level, this workspace's tracked input/output tokens for the current month, and the provider dashboard link.

Live account quota is shown only when the provider exposes a usable endpoint:

* **OpenRouter**: key credit limit and remaining balance, in USD—not tokens.
* **xKiro**: daily token limit and remaining tokens when the `/v1/usage` response includes those fields.
* **Google, Agnes, BlazeAPI, Cohere, NVIDIA NIM, and Requesty**: use the linked provider dashboard for account-level quota or billing. AgentHive does not infer a remaining balance from token counts.

Tracked AgentHive usage is workspace-scoped; it does not include activity from other applications or workspaces that use the same provider account. ### The model list

Every model picker (Assistant, AI Engineer, each AI employee, workflow steps and **Settings → AI → Which AI model answers?**) shows **every chat model each configured provider offers right now**, grouped by provider and searchable, with **Auto** at the top. The list is read from the provider itself with one cheap request per provider (`GET /models`; for Google `GET /v1beta/models`, following its pages). **No chat message is sent and nothing is metered or charged for reading the list.**

- **It is read again every time the site is opened** (the first read after opening bypasses the server's short memory), and again each time a picker opens. A model a provider added a minute ago is in the list on the next open. **Refresh** in the picker asks the providers again right now.
- The server remembers a list for 30 seconds so several pickers on one screen make one request, and ignores more than one forced refresh per workspace every 8 seconds, so reloading the page cannot hammer a provider.
- Models that cannot chat (embeddings, speech, image, audio-only and similar) are left out. A model that has really answered a request is marked **works** and listed first; one that just failed is named as "not answering right now" and not offered for a while.
- If a provider's list cannot be read (wrong key, no network, rate limit, no list endpoint) the picker still shows that provider's built-in models and says why in plain words, for example "Showing the built-in list because the provider did not accept the API key". One provider failing never hides the others.
- Providers that are not set up, or locked because the credit balance is empty (everything except your own Google Gemini key), are listed once at the bottom and are not contacted.
- **Enter a model ID** in the picker uses a model that a provider accepts but does not list.

## 5. Understand billing and the budget

Paid models require a positive workspace credit balance. AgentHive deducts provider-reported costs when available and otherwise estimates costs from reported input/output tokens; Playground runs and **Scan Working Models** are also metered. When the balance reaches zero, paid providers are locked and only configured Gemini keys remain available. Check the provider's pricing and dashboard before using paid models; upstream dashboards remain authoritative for actual charges.

AgentHive records token counts for successful requests. It uses provider-reported USD cost when available and otherwise applies a per-token estimate to the workspace wallet and budget. The usage page identifies calls without a provider-reported charge as estimated. **Test all keys**, **Scan Working Models** and the Playground send real small requests (reading the model list does not); paid-provider responses are metered and may consume workspace credits.

Voice calls and semantic embeddings still require a Google Gemini key. The other providers are used for text and tool calls.
