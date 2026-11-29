# Why pages can feel slow on Render, and what AgentHive does about it

There are two different kinds of slowness. One is fixed in the app and the other can only be fixed in how you host it.

## 1. The first visit after a quiet spell (sleeping on Render's free plan)

Render's **free** web services go to sleep after 15 minutes without inbound traffic. The first request after that has to wake the service up, which takes about a minute. (Render's own free-plan page: <https://render.com/docs/free>.)

**AgentHive now keeps itself awake.** On Render it requests its own public `/healthz` page every 10 minutes. The request goes out and comes back in through Render's network like a visitor's, so the 15-minute clock keeps starting again. `/healthz` does no database work, so this costs almost nothing. Nothing to set up: Render provides `RENDER_EXTERNAL_URL` and the app switches it on by itself. In the Render logs you will see, about 30 seconds after each start:

```
keep-awake: on. your-site.onrender.com/healthz is requested every 10 minutes
keep-awake: working. your-site.onrender.com answered in 40 ms; ...
```

If you never see "working", or you see "N requests to its own public address failed", it is not working on your service. Use the outside checker below.

What it **cannot** do, so please read this:

- **It cannot wake a service that is already asleep.** A sleeping service is not running, so it cannot ask for anything. After a deploy, a restart, or if Render restarts the free instance (it may do that at any time), the first visit can still be slow. Add an outside uptime checker (UptimeRobot, Better Stack, cron-job.org: free) that requests `https://YOUR-SITE.onrender.com/healthz` every 5 minutes. It starts a sleeping service and also keeps it awake if the built-in one is not working. Do not point it at `/robots.txt`: Render answers that itself while the service sleeps, so it would report "fine" and wake nothing.
- **Render's own documentation does not say whether a request a service sends to itself counts as traffic.** It is ordinary inbound HTTP at Render's edge, so it should, and the built-in check logs when it works, but Render could change how it counts. The outside checker is the dependable backup.
- **The free plan has 750 instance hours per month for your whole Render workspace, shared by all its free services.** One service awake all month uses 720 to 744 of them, which fits. A second always-awake free service does not: when the hours run out Render suspends **all** free services until the next month. If you keep more than one free service in the workspace, switch this off on the others with `KEEP_AWAKE=0`, or upgrade.
- **The free plan's disk is wiped whenever the service sleeps, restarts or redeploys.** If you have not set `SUPABASE_DB_URL`, the database lives on that disk and goes with it. Set `SUPABASE_DB_URL` (see `.env.example`) so your data is kept in Supabase, whatever happens to the instance.

Settings, all optional: `KEEP_AWAKE=0` switches it off (a paid plan never sleeps, so you do not need it), `KEEP_AWAKE=1` switches it on for another host using `APP_URL`, `KEEP_AWAKE_URL` sets the address, and `KEEP_AWAKE_MINUTES` the interval (1 to 14; never longer than 14 so the instance cannot fall asleep between two requests).

Other ways to avoid sleeping:

- **Use a paid Render instance.** It never sleeps, and it has more memory and CPU, which matters while several AI replies are running at once.
- **Keep the database close.** If you use Supabase, choose the region nearest your Render region. Every page makes several database calls and each one pays the distance.

If the site is slow even when it has been in use for the last few minutes, it is not sleep. Read the next two sections and look at the logs.

## 2. What the app already does to load fast

- **Smaller downloads.** Pages, scripts and data are compressed. `npm run build` also makes Brotli and gzip copies of every file in `dist/web` and the server sends those directly. A first visit is about 140 KB instead of about 550 KB, and a returning visitor's browser keeps the files and downloads almost nothing (about 50 KB).
- **Split scripts.** React, the data library and the workflow editor are separate files, so a page only loads what it shows.
- **Fewer questions to the server.** The screens used to ask for the same facts every 2 to 10 seconds, including when nobody was looking. They now ask every 15 to 20 seconds, and a tab you are not looking at stops asking. The one deliberate exception is the AI Engineer's builds, which keep checking in the background so you are told when a build finishes.
- **Repeat questions are answered from memory.** The workspace summary and the Home overview are remembered until something is actually written to the database (or a few seconds pass). While nothing changes, they cost no database queries. People never share these remembered answers with each other.
- **A quiet job queue.** When there is nothing to do, the background queue now sleeps until the next job is due instead of opening a database transaction several times a second. This matters most with Supabase, where every query holds the server for a moment.
- **No random 502 errors behind Render.** Render keeps connections open for about a minute but Node closes them after 5 seconds by default, so a reused connection was sometimes found already closed. The server now keeps them open for 65 seconds.
- **The app opens with its basics already requested.** Your account and the workspace summary are fetched while the page is still loading.

## 3. Finding what is slow (when you can see the logs)

Any request that takes longer than 1.5 seconds is logged as `slow request`, with:

| Field | Meaning |
|---|---|
| `path`, `method`, `status` | Which page or action |
| `ms` | Total time in the server |
| `dbQueries`, `dbMs` | How many database queries it made and how long they took altogether |

Read them like this: a large `dbMs` with a small `ms` gap means the database is slow or far away; many `dbQueries` means a screen is asking for too much; a large `ms` with little `dbMs` means the time went somewhere else, usually an AI provider. Please send a few of these lines with any report of slowness.

## What is not covered

- Waking a free Render instance that is already asleep (section 1). The built-in keep-awake only prevents the sleep; the outside checker starts it again if it ever happens.
- Slowness inside an AI provider. A reply that takes 20 seconds because the model is busy is shown as "working", not as a slow page.
- The tests measure the app on a local machine. They show the downloads got smaller and the queries got fewer. They cannot measure Render's network or your Supabase region.
