# AI Engineer and editor connection: API contract

This is what the website and the VS Code extension talk to. Everything is JSON over HTTPS. Paths are relative to the
AgentHive server (for example `https://agenthive.example.com`).

**What this is, honestly.** The "AI Engineer" is one AI model (Gemini) playing five roles in turn: Analyst, Architect,
Developer, Tester, Reviewer. The `thinking` text each role reports is a short explanation the model writes for the
developer (what it decided and why). It is not the model's hidden internal reasoning. The server never runs the code it
writes. The editor writes files to disk only after the developer has looked at the difference and agreed.

## 1. Signing in from an editor (device pairing)

The editor never sees a password or a browser session. It gets a narrow token that belongs to one person and one
workspace.

```
POST /api/device/start            (no sign-in)
{ "client": "vscode", "name": "VS Code on Maya's laptop" }
→ 200 { "deviceCode": "...43 chars...", "userCode": "BCDF-2345",
        "verificationUrl": "https://host/connect/vscode?code=BCDF-2345",
        "expiresInSec": 600, "intervalSec": 3 }
```

1. Open `verificationUrl` in the person's browser (`vscode.env.openExternal`) and show `userCode` in the editor.
2. The person signs in on the website, checks the code matches, picks a workspace and presses Approve.
3. Meanwhile the editor polls every `intervalSec` seconds:

```
POST /api/device/token            (no sign-in)
{ "deviceCode": "..." }
→ 200 { "status": "pending" }
→ 200 { "status": "slow_down" }                 polled too fast: wait longer
→ 200 { "status": "denied" }                    the person pressed Decline
→ 200 { "status": "expired" }                   10 minutes passed, or the token was already collected
→ 200 { "status": "approved", "token": "ahp_...", "expiresAt": "ISO",
        "workspace": { "id", "name" }, "user": { "id", "name", "email" } }
```

The token is handed over **once**. Store it in VS Code `SecretStorage`, never in settings or a file. Tokens last 90
days. A 429 from either route means "too many tries"; wait a few minutes.

Every later request carries `Authorization: Bearer ahp_...`. A `401` means the token was revoked, expired, or the person
left the workspace: clear it and offer to sign in again.

```
GET /api/dev/whoami
→ { "user": { "id", "name", "email" }, "workspace": { "id", "name" }, "via": "token" }
```

### What a token may call

Anything else returns `403` with a message that says "editor connection".

| Method | Path (under `/api`) | Notes |
| --- | --- | --- |
| any | `/w/{wid}/engineer/...` | the AI Engineer (section 2). `{wid}` must be the token's workspace, else `404` |
| GET | `/w/{wid}/automations` | `{ automations: [...], stats }` |
| GET | `/w/{wid}/automations/{id}` | `{ automation: { ..., graph: { nodes, edges } } }` (the webhook address is withheld) |
| GET | `/w/{wid}/runs?automationId=&status=&limit=` | `{ runs: [...] }` |
| GET | `/w/{wid}/runs/{id}` | `{ run: { status, steps: [...], error, ... } }` |
| GET | `/w/{wid}/agents` | `{ agents: [...] }` the AI employees |
| GET | `/dev/whoami` | |

A token never has more than **member** powers, even if the person is an owner on the website. A viewer cannot connect an
editor at all.

## 2. The AI Engineer

Base: `/api/w/{wid}/engineer`. Everyone in the workspace can read the chats. Only the person who started a chat (or an
owner or admin on the website) can answer, steer, stop or delete it.

### Session object

```
{ "id": "eng_...", "title": "Build a slugify helper", "status": "running|awaiting_answer|done|failed|cancelled",
  "stage": "clarify|plan|code|review|fix|done", "turn": 1, "source": "web|vscode",
  "error": null | "message to show", "llmCalls": 7,
  "questions": [ { "id": "r1q1", "question": "...", "why": "...", "options": ["...", "..."] } ],   // only while awaiting_answer
  "mine": true, "createdAt": "ISO", "updatedAt": "ISO" }
```

### Endpoints

| Method | Path | Body → result |
| --- | --- | --- |
| POST | `/sessions` | `{ prompt, title?, source?, context? }` → `201 { session }` |
| GET | `/sessions` | `{ sessions: [...] }` (latest 40) |
| GET | `/sessions/{id}` | `{ session, lastEventId, files: [{ path, purpose, kind, version, bytes, updatedAt }] }` |
| GET | `/sessions/{id}/events?after=0&wait=25` | long poll, section 3 |
| GET | `/sessions/{id}/files` | `{ files: [{ ...meta, content }] }` the full text of every file |
| POST | `/sessions/{id}/answers` | `{ answers: [{ id, answer }] }` → `{ session }`. Only while `awaiting_answer`. A question left out counts as "you decide" |
| POST | `/sessions/{id}/messages` | `{ text }` → `{ session }`. A follow-up (a new turn) once the chat is `done`, `failed` or `cancelled` |
| POST | `/sessions/{id}/retry` | → `{ session }`. Only when `failed`. Carries on from the step that stopped |
| POST | `/sessions/{id}/cancel` | → `{ session }`. Files written so far are kept |
| DELETE | `/sessions/{id}` | → `{ ok: true }` |

`409` = wrong state for that action (for example answering when nothing is asked). `429` = too many builds running at
once in the workspace (3), or too many AI requests in a short time. `402` surfaces as a `failed` chat with
"budget"/"paused" in `error`. `400` messages are written to be shown to the person.

### `context` (optional, from the editor)

Share only what helps, and tell the person what leaves their machine: this text is sent to Google's Gemini.

```
{ "tree": ["package.json", "src/index.ts", ...],            // up to 400 relative paths, names only
  "files": [ { "path": "src/index.ts", "content": "..." } ], // up to 6 files, 12,000 characters each
  "note": "Opened from VS Code" }
```

The server drops `.env`, key files, `.git/`, `node_modules/` and any path that is absolute or contains `..`. Do not rely
on that: do not send them in the first place.

## 3. Watching a chat: events

```
GET /sessions/{id}/events?after={lastId}&wait=25
→ { "events": [ Event... ], "lastId": 42, "status": "running", "stage": "code", "questions": [] }
```

- Start with `after=0`. After each response, ask again with `after = lastId`.
- `wait` (0 to 30 seconds) holds the request open until something new happens, then answers at once. If the chat is
  `done`, `failed` or `cancelled` it answers immediately. Loop until `status` is not `running` or `awaiting_answer`; keep
  looping while it is `awaiting_answer` only if you want to notice the person answering on the website.
- Event ids only go up. If the editor was closed, reconnect with the last id it saw.

### Event object

```
{ "id": 42, "turn": 1, "agent": "You|Analyst|Architect|Developer|Tester|Reviewer|System",
  "kind": "...", "text": "...", "data": null | {...}, "createdAt": "ISO" }
```

| `kind` | Meaning | `text` | `data` |
| --- | --- | --- | --- |
| `user` | what the developer wrote (prompt, answers, follow-up) | the words | `{ answers }` for answers |
| `status` | "now doing" line, shown while a model call is running | e.g. "Writing src/slug.ts (1 of 3)…" | none |
| `thinking` | the role's short explanation of what it decided and why. **Not hidden reasoning** | plain text | none |
| `message` | the Analyst's summary of what it understood | text | `{ understanding, assumptions }` |
| `question` | the team needs answers; chat is now `awaiting_answer` | one line | `{ questions: [...], round }` |
| `plan` | the Architect's plan | the summary | `{ plan: { summary, stack, steps, files: [{ path, purpose, kind }], howToRun, risks }, droppedFiles }` |
| `file` | a file was written, updated or fixed | "Wrote src/slug.ts" | `{ path, action: "create\|update\|fix", bytes, lines, purpose, notes }` (content comes from `/files`) |
| `review` | the Reviewer's verdict | summary | `{ verdict: "pass\|changes", round, issues: [{ path, severity: "blocker\|major\|minor", problem, suggestion }] }` |
| `done` | the build is finished | the final message (how to run, assumptions, open problems) | `{ files, howToRun, assumptions, knownIssues, unresolved }` |
| `error` | the build stopped | the reason | none |

Treat every `text` as plain text: render it escaped, never as HTML.

## 4. Applying files safely in the editor

The server only *proposes* files. The extension must:

1. Fetch `/files` when the chat is `done` (or after each `file` event, if it wants to preview as it goes).
2. Resolve each `path` against the workspace folder and **refuse** anything that is absolute, contains `..`, or resolves
   outside the folder (compare the resolved path with the folder path). Re-check every time; do not trust the server.
3. Show a diff (existing file on disk versus the proposed content) with `vscode.diff`, or show a "new file" preview.
4. Write only after the person confirms, per file or "apply all". Never overwrite unsaved editor changes silently.
5. Never run anything the AI wrote. Show "How to run" text and let the person run commands themselves.

## 5. Managing connections (website only)

| Method | Path | Result |
| --- | --- | --- |
| GET | `/api/w/{wid}/dev-tokens` | the person's own connections (owners and admins see everyone's): `{ tokens: [{ id, name, client, prefix, person, mine, createdAt, lastUsedAt, expiresAt }] }` |
| DELETE | `/api/w/{wid}/dev-tokens/{id}` | disconnect one. The token stops working at once |
| GET | `/api/device/lookup?code=BCDF-2345` | what the approval page shows (needs a browser sign-in) |
| POST | `/api/device/approve` | `{ userCode, workspaceId }` (needs a browser sign-in; a token is refused) |
| POST | `/api/device/deny` | `{ userCode }` |

Limits worth knowing: ten live connections per person per workspace (the eleventh retires the oldest), at most 60 AI
calls and 40 files per chat, 200 KB per file, three builds at once per workspace, and every AI call counts against the
workspace's monthly budget.
