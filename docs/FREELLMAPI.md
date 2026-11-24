# FreeLLMAPI for AgentHive text AI

AgentHive can use a server-managed FreeLLMAPI router for text chat, the Assistant, and AI employees. The router's OpenAI-compatible Chat Completions API is called only from the AgentHive server. Its unified API key is never sent to users' browsers.

Voice calls, video generation, and embeddings remain on Gemini. A workspace-specific Gemini key, if configured in **Settings → AI**, continues to override the server's FreeLLMAPI router for text generation in that workspace.

## Important: FreeLLMAPI is a separate service

The [FreeLLMAPI project](https://github.com/tashfeenahmed/freellmapi) is self-hosted software, not an API key that automatically gives AgentHive hosted access to free models. Run FreeLLMAPI separately at a stable HTTPS URL, configure upstream provider keys in its dashboard, and copy its unified API key from its Keys page.

The project's documentation describes it as local-first and single-user, and recommends it for personal experimentation. Connecting it to a multi-user AgentHive deployment shares that configured model pool across AgentHive users. Check the router and upstream providers' terms, privacy requirements, and quotas before doing this. Do not promise users unlimited or guaranteed-free inference.

If you host FreeLLMAPI on Render, use storage that persists across deploys for its database and configured keys. An ephemeral filesystem can erase its setup. Keep its dashboard and API access private or protected; give AgentHive only the HTTPS `/v1` endpoint and the unified API key.

## Configure FreeLLMAPI

1. Deploy FreeLLMAPI by following its [official installation guide](https://github.com/tashfeenahmed/freellmapi/blob/main/docs/en/install/01-install.md). Keep its database and encryption key persistent and backed up.
2. Open the FreeLLMAPI dashboard and add the upstream provider API keys you are authorized to use.
3. Configure and test its fallback chain. FreeLLMAPI's `auto:smart`, `auto:balanced`, and `auto:fast` routes are used by AgentHive's default thinking levels.
4. Create/copy the unified API key from FreeLLMAPI's **Keys** page. Treat it as a secret.
5. From a trusted machine, verify that its public HTTPS endpoint is reachable. The OpenAI-compatible base URL should end in `/v1`; for example `https://your-router.example/v1`. Do not put credentials in the URL.

See the FreeLLMAPI [API reference](https://github.com/tashfeenahmed/freellmapi/blob/main/docs/en/api/01-rest-api.md) for model routing, OpenAI-compatible chat completions, and tool calling.

## Add it to AgentHive on Render

In the **AgentHive** Render web service, open **Environment → Environment Variables** and add:

| Variable | Value |
| --- | --- |
| `FREELLMAPI_BASE_URL` | Your FreeLLMAPI HTTPS base URL ending in `/v1` |
| `FREELLMAPI_API_KEY` | FreeLLMAPI's unified API key |
| `FREELLMAPI_MODEL_SMART` | Optional; defaults to `auto:smart` |
| `FREELLMAPI_MODEL_BALANCED` | Optional; defaults to `auto:balanced` |
| `FREELLMAPI_MODEL_ECONOMY` | Optional; defaults to `auto:fast` |

Set the URL and key together. Save the environment changes and deploy the AgentHive code containing this integration. Do not add these values to client-side environment variables, source control, or chat.

Without a workspace-specific Gemini key, AgentHive uses this FreeLLMAPI router for text chat, assistant conversations, and AI employee tasks. The thinking-level environment variables select router strategies or model IDs; they do not expose the router's management dashboard to users. Users continue to use AgentHive's normal sign-in, authorization, AI budgets, and task controls.

To turn off this integration, remove both `FREELLMAPI_BASE_URL` and `FREELLMAPI_API_KEY` from Render and redeploy. If `GEMINI_API_KEY` is configured, AgentHive will use it as the server text provider; otherwise workspaces need their own Gemini key.

## Verify

1. In AgentHive, sign in and open **Settings → AI**. The notice should say that the server FreeLLMAPI router is being used.
2. In **FreeLLMAPI server router**, review the connected models, provider/platform, usable context window, supported capabilities, and current readiness. AgentHive reads this from FreeLLMAPI's authenticated `GET /v1/models?available=true` endpoint.
3. Click **Test FreeLLMAPI**. AgentHive sends a short request to each configured routing level and shows which routes answered. This tests the server router even if the workspace has its own Gemini key.
4. Send a short Assistant prompt and run a small AI employee task. Confirm that both succeed.
5. Check the FreeLLMAPI dashboard's usage/analytics for upstream quota details and request usage. Its model-list API does not expose per-model request, daily, or monthly quota caps; those limits can vary by upstream provider and key.

If the test fails, check the AgentHive Render logs for DNS/TLS/timeout errors, verify the `FREELLMAPI_BASE_URL` ends in `/v1`, verify the unified API key, then inspect FreeLLMAPI's logs and upstream provider status. Never include API keys in screenshots or logs shared for troubleshooting.
