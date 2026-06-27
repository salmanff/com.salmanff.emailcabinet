# Mail Cabinet

**Mail Cabinet** backs up your email into your own personal freezr storage.
Every message is saved as a standard `.eml` file (with its attachments stored
alongside), then indexed so you can search your whole history by word, sender,
date or size — and safely prune your live mailbox once a message is archived.

Because it runs on **freezr** — a personal-server platform where apps are
front-end only and your data stays in your own storage — nothing leaves your
server. Your mail credentials are held and refreshed by freezr (the app never
sees them), the archive lives in your storage, and backups run as a background
job on your own compute. No third party holds your email.

## What you can do with it

- **Archive** every message from your connected mailboxes as portable `.eml`
  files, with attachments stripped out and stored separately so the archive
  stays clean.
- **Back up in batches** on demand, or turn on an **automatic background job**
  that keeps archiving on a schedule (one batch of older mail per run while
  backfilling, then a throttled new-mail check once the mailbox is complete).
- **Search** your archive instantly by keyword, sender / recipient address,
  date range or message size.
- **Manage your mailbox** from the archive with two clear actions: *Delete on
  server, keep copy* (trashes the original on the mail server but keeps your
  archived copy) or *Delete everywhere* (trashes on the server **and** removes
  the local copy — message record, `.eml` and attachments).
- **Stay in sync**: when mail is moved between folders/labels on the server, the
  archive's folders are updated; when a message is deleted on the server it is
  flagged as such (your copy is kept) — unless you enable *Delete locally if
  deleted on server* in Preferences, which removes the local copy to match.

## Getting started

The status page walks first-time users through setup. In short:

1. **Grant mail access** — give the app the `mail_read` permission from your
   freezr **App Settings** (`/account/app/settings/com.salmanff.emailcabinet`).
2. **Connect a mailbox** — add a Gmail (or other) account under **Account
   Resources** (`/account/resources`).
3. **(Optional) Enable background backups** — grant the `run_backup` and
   `schedule_backup` permissions if you want automatic, scheduled archiving.
4. **Run your first backup** — from the status page, pick the accounts to back
   up and either press *Run Backup Now* or switch on *Automatic background
   backup*. Then use **Search** to find anything in your cabinet.

## How it runs on freezr

This is a front-end-only freezr app — there is no server of its own. It uses:

- **`use_mail`** connections (`freezr.connections.mail.*`) to read and modify
  mail through accounts you connect on your freezr server. OAuth tokens stay
  server-side and are refreshed transparently.
- A **background job** (`jobs/backup/index.mjs`, the `run_job` / `schedule_job`
  permissions) that archives mail server-side without the browser open.
- The freezr **database and file store** for the archive: message metadata in
  the `messages` collection, EML and attachment bytes in the reserved `files`
  collection, per-account progress in `sync_status`, and settings in `prefs`.

## Pages

- **Status** (`index`) — first-run setup, connected accounts, archive stats,
  manual backup, and the background-backup switch.
- **Preferences** (`prefs`) — batch size, retention, attachment handling and
  other backup options.
- **Search** (`search`) — search the archive and run bulk delete / trash
  actions.

---

_For AI coding assistants working on this app, see `freezr-context.md` (loaded
via `CLAUDE.md`) for the freezr framework conventions and API reference._
