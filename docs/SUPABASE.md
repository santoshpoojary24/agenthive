# Supabase persistence

The hosted server can store its database in Supabase Postgres and generated media in a private Supabase Storage bucket. Local development and the desktop app continue to use SQLite unless `SUPABASE_DB_URL` is set.

## Set up the Supabase project

1. Sign in to the [Supabase Dashboard](https://supabase.com/dashboard) and create an organization if you do not already have one.
2. Select **New project**. Choose the organization, enter a project name such as `agenthive-prod`, choose a region close to Render, and set a strong database password. Save the password in a password manager; it is different from `APP_SECRET`.
3. Wait until the project is ready before continuing.
4. Click **Connect** at the top of the project dashboard. Choose **Session pooler** and copy the PostgreSQL connection string. Use the complete string shown by Supabase, including its host, port, username, database name, and query parameters. If the string contains a database-password placeholder, replace it with the password from step 2 and URL-encode reserved characters in that password. Do not choose **Transaction pooler** for this persistent Render server.
5. In **Project Settings → API Keys**, create or copy a server-side **Secret key** (starts with `sb_secret_`) and use its value for `SUPABASE_SERVICE_ROLE_KEY`. The older legacy `service_role` key also works. AgentHive uses this privileged key for private Storage operations. Do not use the `anon` key or a publishable key, and never put a secret key in browser code, source control, or chat.
6. Copy the project URL from the dashboard's **Connect** dialog or **Project Settings → API**. It looks like `https://your-project.supabase.co`.
7. You do not need to run SQL in the SQL Editor or manually create AgentHive's database tables. AgentHive creates them in its separate `agenthive_app` schema when it first connects. It also creates the `agenthive-media` Storage bucket as private when it first uploads media. If you create that bucket manually, its name must match `SUPABASE_STORAGE_BUCKET` and **Public bucket** must remain disabled.
8. Keep the existing Render `APP_SECRET` unchanged. The database holds encrypted app credentials that cannot be decrypted with a different secret.

The server stores its tables in a separate `agenthive_app` schema, so it does not collide with existing `public` tables. It enables row-level security and revokes API-role access to that schema; AgentHive accesses it server-side. The configured **private** Storage bucket is created the first time a media file is uploaded, and the server refuses to use a bucket marked public.

Add these environment variables to the Render service only after the data import below has succeeded:

   | Variable | Value |
   | --- | --- |
   | `SUPABASE_DB_URL` | Session pooler connection string |
   | `SUPABASE_URL` | Project URL, for example `https://your-project.supabase.co` |
   | `SUPABASE_SERVICE_ROLE_KEY` | Server-side Supabase Secret key (`sb_secret_...`) or legacy `service_role` key |
   | `SUPABASE_STORAGE_BUCKET` | Optional; defaults to `agenthive-media` |

## Import an existing SQLite installation

Run the import before enabling the Supabase variables on the live Render service. It requires the existing `agenthive.db` and its sibling `media` folder. If Render has already discarded that filesystem and no backup exists, those old files cannot be recovered by this import.

1. Make a consistent SQLite snapshot while the old service is still running, then copy its media folder beside that snapshot. For example, run `npm run backup -- /secure/migration/agenthive.db` on the old host and copy `<DATA_DIR>/media` to `/secure/migration/media`. Do not copy a live `agenthive.db` directly: recent writes may still be in its WAL file.
2. From the project directory, set the Supabase variables above and the **same** `APP_SECRET` used by the old service. Then run:

   ```powershell
   $env:SUPABASE_DB_URL = "your-session-pooler-connection-string"
   $env:SUPABASE_URL = "https://your-project.supabase.co"
   $env:SUPABASE_SERVICE_ROLE_KEY = "your-service-role-key"
   $env:APP_SECRET = "the-existing-app-secret"
   npm ci
   npm run migrate:supabase -- "C:\path\to\data\agenthive.db"
   ```

The importer refuses to load into a non-empty AgentHive database. It records completed tables so it can resume after an interrupted import, and it imports generated media into the private Storage bucket. Do not let users create accounts in the new Supabase database until the import is complete.

3. After the import succeeds, set those variables in Render’s **Environment** settings and redeploy. The hosted app will then use Supabase for its relational data and generated media; local/desktop installations without `SUPABASE_DB_URL` remain on SQLite.

The account recovery command supports Supabase when run with the same environment variables. `npm run backup` remains the SQLite file backup command; use Supabase’s database backup/export facilities for a Supabase deployment. Supabase free-tier projects can pause after inactivity, but pausing is different from Render ephemeral storage and does not delete the database.
