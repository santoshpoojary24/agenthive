# AgentHive for VS Code

Talk to the **AgentHive AI Engineer** from inside VS Code, look at the files it proposes, and keep an eye on your
AgentHive workflows. Nothing here needs a password: you sign in once through your browser.

> **Status: version 0.1.0, not yet tried inside a real VS Code window.** The extension's logic is tested against the
> real AgentHive server and against a stand-in for VS Code (31 automated tests). Nobody has clicked through it in an
> actual editor yet, so expect small rough edges in the layout. Please report them.

## What you get

* **Engineer chats** (side bar and the chat tab). Write what you want built. The AI Engineer (one Gemini model playing
  five roles in turn: Analyst, Architect, Developer, Tester, Reviewer) shows each role's short explanation of what it
  decided and why, then the files it wrote. If your request is too vague it **asks you questions first** and waits for
  your answers.
* **Review before anything touches your disk.** Press *Review* on a file to see a normal VS Code diff against your own
  file. *Write files* asks you to confirm, lists every path, never overwrites an editor with unsaved changes, and never
  writes outside the open folder.
* **Workflows, Recent runs, AI team.** Read-only lists from your AgentHive workspace, with a link to open each one on the
  website.
* **Run commands yourself.** The AI Engineer suggests commands (such as `npm test`). The *Terminal* button types the
  command into a VS Code terminal but **does not press Enter**. You decide.

## What it does not do

* It never runs code, installs packages, or executes anything the AI wrote. The server does not run it either.
* The "thinking" you see is a short note the model writes for you. It is not the model's hidden internal reasoning.
* It cannot read or change your AgentHive workflows. It can only list them and open them on the website.
* An AI Engineer's code can be wrong. Read it. Run your own tests.

## Signing in

1. Run **AgentHive: Sign In** (or press *Sign in* in the AgentHive side bar).
2. The first time, enter the address of your AgentHive server (`https://…`; `http://localhost` is allowed for testing).
3. Your browser opens on a page showing a short code such as `BCDF-2345`. Check it matches the one in VS Code, choose the
   workspace, and press **Approve**.
4. VS Code stores a narrow token in its **SecretStorage** (your operating system's keychain). It is never written to
   settings or to a file, and it works only for that one workspace.

Click the AgentHive status-bar item or run **AgentHive: Manage Account** to see your connected user, workspace, and
server, open the workspace, switch workspaces or servers, adjust file-sharing preferences, or sign out. To switch
workspaces, approve a new browser sign-in and choose the workspace there; your current connection stays active if you
cancel. You can also disconnect from the website (*Connected editors*). Tokens last 90 days.

## What leaves your computer

| What | When | Where it goes |
| --- | --- | --- |
| Your chat messages and your answers to its questions | Always | Your AgentHive server, then Google Gemini |
| Names of files in your open folder (up to 400) | Only if you allow it | Same |
| Text of the file you are editing (up to 12,000 characters) | Only if you allow it | Same |

The first time you chat, a dialog asks what may be shared. The default is *nothing but your message*. You can change it
later in the chat tab's checkboxes or in settings. Whatever you choose, these are **never** sent: `node_modules`,
`.git`, files matched by your `.gitignore`, `.env` files, keys and certificates.

## Settings

| Setting | Default | Meaning |
| --- | --- | --- |
| `agenthive.serverUrl` | empty | Address of your AgentHive server |
| `agenthive.context.shareFileNames` | off | Send file names with a new chat |
| `agenthive.context.shareActiveFile` | off | Send the open file's text with a new chat |

## Commands

*AgentHive: Sign In, Sign Out, Manage Account, Switch Workspace, Switch Server, Manage File-sharing Preferences,
Open Engineer Chat, New Engineer Chat, Open Website, Refresh.*

## Building and installing from source

```bash
cd vscode-extension
npm install
npm run build        # bundles dist/extension.cjs and the chat page
npm test             # 31 tests, includes a run against the real server
npm run package      # produces agenthive-vscode-0.1.0.vsix
code --install-extension agenthive-vscode-0.1.0.vsix
```

The extension is not published to the Marketplace. Install the `.vsix` file. It needs VS Code 1.90 or newer and an
AgentHive server (this repository) reachable from your computer.

The server-side contract is in `docs/ENGINEER_API.md` in the AgentHive repository.
