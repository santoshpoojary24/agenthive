# Changelog

## Unreleased

* Added an account menu from the status bar for workspace/server switching and file-sharing preferences.
* A cancelled server switch now keeps the existing account connected.

## 0.1.0

First version.

* Sign in with a code and your browser; the token lives in VS Code SecretStorage.
* Engineer chat tab: the AI Engineer's roles, short notes on what it decided, questions back to you when the request is
  unclear, and the files it proposes.
* Review each file as a VS Code diff; write files only after you confirm; unsaved editors are protected; nothing is
  written outside the open folder; commands are typed into a terminal but never run.
* Read-only lists of workflows, recent runs and the AI team.
* Optional sharing of file names and the open file, off by default, with secret and ignored files always excluded.

Not yet tried in a real VS Code window.
