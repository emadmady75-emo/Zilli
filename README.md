# Zilli · Sprint 9A

Arabic-first companion PWA with streaming chat, a user-editable Memory Mirror, and opt-in Pulse. Chat data is never cached by the service worker.

See the [bilingual feature changelog](docs/FEATURES_CHANGELOG.md) for product history and verification status.

## Try locally without a Supabase account

Run `npm ci` once, then `npm run dev:local`. Open `http://localhost:3001/login` and sign in using `mared@example.test` / `synthetic-local-only`. The first sign-in opens onboarding. This intentionally uses one synthetic account, not hosted Supabase Auth, and sends no email. The preview listens only on loopback; do not use it for real personal data.

The local database persists into `data/local-db.json` (Git-ignored and not encrypted) after each successful write. The same SQL schema and Supabase-compatible repository interface are used in local mode. First start imports the old `.mared-local/pgdata` when available; keep that folder as a rollback copy. Messages, profiles, PIN verifiers and settings survive restarts; short-lived sessions and challenges do not. Use `Ctrl+C` to stop the preview. `npm run dev` automatically starts this preview when no Supabase configuration is supplied; with valid Supabase settings it starts the hosted-backed app on port 3000.

## Enable AI streaming

Create `.env.local` in the project root or edit it locally; do not share or commit it. Open [Google AI Studio → API keys](https://aistudio.google.com/api-keys), choose a project eligible for the Gemini API free tier, and create a key. Leave billing disabled if you want to avoid paid usage. Set:

```dotenv
GEMINI_API_KEY=your_local_key_here
GEMINI_MODEL=gemini-2.5-flash
GEMINI_FALLBACK_MODEL=gemini-3.1-flash-lite
AI_FALLBACK_ORDER=gemini,groq,openrouter
```

Restart `npm run dev:local`, open `http://localhost:3001/login`, sign in, and unlock if needed. An empty room generates a café greeting automatically; existing conversations are preserved. To get a fresh greeting, erase memory only if you intend to delete the existing conversation.

Add `GROQ_API_KEY` and/or `OPENROUTER_API_KEY` if you want failover across those vendors. Defaults are `openai/gpt-oss-120b` and `openrouter/free`; set `GROQ_MODEL` or `OPENROUTER_MODEL` to override. Legacy `AI_PROVIDER`/`AI_API_KEY` configurations remain supported. For local Ollama set `AI_PROVIDER=openai_compatible`, `AI_BASE_URL=http://127.0.0.1:11434/v1`, and `AI_MODEL` to an installed model. Don't use a `NEXT_PUBLIC_` prefix for AI settings.

- **Live search:** With a server-only `SERPER_API_KEY`, text chat exposes `web_search` on ordinary turns. The model rewrites follow-ups using recent chat and sends only a bounded public query to Serper, with at most two lookups per turn. Cited Serper text answers persist; Google-only answers stay session-only. No web evidence feeds long-term memory extraction. Without Serper, text chat can use native Gemini grounding unless `AI_GOOGLE_SEARCH=off`. On Gemini Live, a Serper key enables `web_search` via the authenticated `/api/search/live` route. `SEARCH_PROVIDER=serper` remains an optional preference for classic voice-call lookup. If evidence is unavailable, Zilli does not claim to have verified a current answer.
- **URL reader:** Public HTTP(S) links use a bounded reader with a shared six-second budget, safe redirect handling and text-only excerpts. Up to three links per turn. Unavailable links are not summarized from guesses. A fetched page is untrusted and never updates long-term user memory.
- **Living memory:** `MEMORY_AI_PROVIDER=groq` (default) falls back to Gemini Flash-Lite with a configured Gemini key. Use `gemini_fallback` to select Gemini directly, `local` for an existing loopback model, or `off` to disable extraction. An ordinary finished exchange may trigger one background extraction; later turns load saved context. This additional request can use provider quota.
- **Vault:** `احفظ في الخزنة: العنوان: المحتوى` and `هات من الخزنة: العنوان` (English: `save to my vault: title: content`, `recall from my vault: title`). Explicit commands are handled on the server with no model, no plain-text content in chat history, and no secret passed to AI. Recall displays the value only in the current room session. Storage in the local JSON file is **not encrypted**; use synthetic values in the demo.

## 1. Prepare a dedicated Supabase Dev project

Use an empty project dedicated to Mared. Verify the project ref in the Dashboard first. Do not run this baseline in a shared or existing production database.

- **Versioned path (recommended):** from this project folder, with the Supabase CLI installed, run `supabase init` once if no `supabase/config.toml` exists, then `supabase login`, `supabase link --project-ref <MARED_DEV_REF>`, `supabase db push --dry-run --remote`, and `supabase db push --remote`. Confirm the target ref and that the dry-run shows only the expected pending Mared migrations before running the last command.
- **Dashboard-only alternative:** in the verified Mared Dev project, open **SQL Editor → New query**, paste all of `supabase/migrations/001_initial_schema.sql`, and run it once. The SQL is transactional. Dashboard execution does not register version `001` in the CLI migration history; reconcile it before a later `db push`. Do not apply both methods independently.

In a separate SQL Editor query, run `supabase/verify_sprint1.sql` for a read-only check. Expect `7, 7, 3, 3, true, false, false`. The seven public tables are `user_profiles`, `companion_settings`, `identity_profile`, `open_loops`, `secrets_vault`, `blind_spots`, `messages`. `mared_private` is internal and must not be added to the Data API exposed schemas.

Apply `supabase/migrations/002_streaming_chat.sql` after `001_initial_schema.sql` before running Sprint 2 against Supabase; neither migration is needed manually for `dev:local`.
For Sprint 2.5 apply `supabase/migrations/003_user_gender.sql` after `002_streaming_chat.sql`. The local launcher upgrades snapshots automatically; older profiles default to `male` and can be updated in Settings.
For Sprint 3 apply `004_living_memory.sql` then `005_idempotent_chat.sql`; the local launcher applies them automatically.
For Sprint 4 apply `006_push_and_pulse.sql`, `007_memory_mirror.sql`, then `008_persist_pulse.sql`. These are also applied automatically in local preview. Do not use `003` for Pulse: it is already used for the user-gender migration.

For Sprint 4.5 apply `009_message_pagination.sql` and `010_portable_soul.sql`. Keep the local folder name and existing data paths. The new companion-name default does not rename existing companions.

For Sprint 5 apply `011_attachments.sql` and `012_attachment_projections.sql` in order. Both are applied automatically in local preview. The hosted migration provisions an owner-scoped private `zilli-uploads` bucket; verify bucket privacy and access in an approved Dev project before activating uploads. Check the host's request-body limit before deploying the 10 MiB per-file flow.

For a **fresh** hosted project, run `supabase/ALL_MIGRATIONS_COMBINED.sql` in SQL Editor instead of running the individual files. The file is generated from the complete numbered history; rerunning the same file is safe. For an **existing** project, apply only the pending numbered migrations in order; do not paste the fresh-project packet into it. Rebuild the packet with `node scripts/combined-migration.mjs` and check parity with `node scripts/combined-migration.mjs --check`.

For Sprint 6 on an existing Sprint 5 project, apply `013_personality_tuner.sql` then `014_visual_memories.sql`. The local preview applies both automatically. New pins need Gemini and, on hosted deployments only, a server-only `SUPABASE_SERVICE_ROLE_KEY`; never put it in a `NEXT_PUBLIC_` variable. The local preview provisions an ephemeral fixture key, not a hosted credential.

For an existing Sprint 6 hosted project, apply **only** `supabase/migrations/015_voice_calls.sql` before deploying Sprint 7. Do not rerun the combined bootstrap on that project. Local preview applies the new migration automatically. The call uses `GROQ_API_KEY` for transcription and `SUPABASE_SERVICE_ROLE_KEY` server-side for trusted summary writes. The optional ElevenLabs variables are not required.

Voice calls start only after the mic permission gesture. Auto sends after 1.1 seconds of silence; Manual works better in noise. The call pauses recording during playback. It sends short audio clips (at most 30 seconds and 3.5 MB) to Groq; audio is not kept by the app, but transcript messages and completed summary cards are. Summary generation needs two usable exchanges; vault and session-only live-search answers are omitted.

For Sprint 8 on the existing Zilli project, apply **only** `supabase/migrations/016_reactions_and_reply.sql` before deploying the new code. Local preview upgrades its schema when started; keep the existing ignored JSON snapshot. The migration adds optional reactions and quotes without rewriting old message content.

Voice synthesis now tries Edge first, unless ElevenLabs is explicitly configured. Gemini is the server fallback; browser speech is last. Set `VOICE_TTS_PRIMARY=gemini_tts` to swap the two server priorities. The existing `VOICE_TTS_PROVIDER=edge` and `browser` overrides still force those paths. Turn on Captions to see which engine started reply playback. Short Edge thinking clips are fixed phrases shared across users; they do not contain user text or consume LLM tokens. Test perceived latency and playback on desktop Chrome and a physical iPhone before calling voice behavior verified.

Sprint 8.5 needs no additional migration. Set `GEMINI_LIVE_ENABLED=on` in the chosen deployment to opt in to hybrid voice. The server-only `GEMINI_LIVE_MODEL` defaults to `gemini-4-live` and uses the existing `GEMINI_API_KEY` to mint a single-use token. With Live enabled, unmuted audio goes directly from the browser to Google; Zilli saves completed transcript pairs, not audio. Do not speak vault secrets on a call. The classic path remains available and takes over when Live is unavailable or disconnects. An interrupted or incomplete utterance may need to be repeated after handoff; the call ID, saved timeline, and summary are preserved.

For Sprint 9A on the existing Zilli project, apply only `supabase/migrations/017_voice_casting.sql` before deploying the new code. Selection and preview are under **Your shadow’s voice** in Settings. Gemini Live and **Listen** use the saved preset; Listen tries `gemini-3.8-flash-lite-tts` by default before Edge and browser voice. Clips are cached only in the current browser session, up to 25 for Listen; cached audio is not added to the database or offline PWA storage. Verify a real Serper lookup with the intended server-side key and test Listen on a physical iPhone separately from the build.

For Sprint 9B on a hosted project already on 017, apply **only** `supabase/migrations/018_message_voice_notes.sql` before deploying. It adds source links, voice-note markers and the owner's surprise-note preference without rewriting message text. Local preview upgrades automatically. Recorded chat notes send audio to the configured transcription provider on Send; Zilli saves the transcript, not the audio. Surprise notes request synthesis only when played, using the same session cache as **Listen**.

For Sprint 10A on a hosted project already on 018, apply **only** `supabase/migrations/019_spaces_and_tasks.sql` before deploying. Existing conversations stay in Main Room. Each Space has its own chat history; full calls still start from Main Room, while voice notes work in both. Deleting a Space intentionally removes its conversation and tasks; archive it instead to keep them. Space Tasks UI is not part of this release.

Under **Authentication → URL Configuration**, set **Site URL** to `http://localhost:3000` for local-only setup and add the exact redirect `http://localhost:3000/auth/callback`. If email confirmation is enabled, the app uses a PKCE callback: open the confirmation link in the same browser profile that signed up. For a deployment, set the permanent HTTPS origin in both Supabase and `MARED_APP_URL`; don't accept arbitrary wildcard redirects.

For **Google sign-in**, enable Google under Supabase Auth providers and enter the Google OAuth web client ID and secret there only. In the Google client, allow the exact Supabase provider callback shown in the dashboard (`https://<project-ref>.supabase.co/auth/v1/callback` for a standard project). In Supabase Auth URL Configuration, allow the exact app callback `https://zilliai.vercel.app/auth/callback`. These are different redirects. Keep the Google client secret out of the repository and public environment; local preview keeps its existing email/password flow. See the [Supabase Google sign-in guide](https://supabase.com/docs/guides/auth/social-sign-in/auth-google).

## 2. Run the app

Use Node 22.18+ (verified with Node 24). From Git Bash:

```bash
cp .env.local.example .env.local
npm ci
npm run dev
```

Before starting the dev server, copy the Project URL and **publishable** key from the **Mared Dev → Connect** dialog into `.env.local` (`NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY`). A legacy `anon` key also works. Never use a secret or service-role key. Open `http://localhost:3000/login`. `MARED_APP_URL` is optional on localhost; if set, use the exact origin you open in the browser. For PWA registration, use a production build (`npm run build`, then `npm run start`).

## 3. Verify and hand off

- **Attachments:** Use the paperclip, drop files on the conversation, or paste an image into the input. Up to 3 files per message and 10 MiB each; text is optional. Images and PDFs are sent only to a configured Gemini model. Text and code are sent as bounded excerpts to the configured chat provider. Attachment contents are not passed to the background memory extractor. Don't attach documents you don't want your selected provider to process.
- **Vercel launch gate:** The local 10 MiB-per-file limit is not a Vercel guarantee. This path receives multipart bytes at the server before forwarding them to private Supabase Storage. Verify an authenticated test upload, download, cross-owner denial, and large-file ingress/egress on the exact approved Preview deployment. Vercel's ordinary Function payload limit is 4.5 MB; its newer opt-in Node request-body beta raises only inbound requests to 20 MiB on eligible configuration, still below a three-file worst case. A full hosted 10 MiB/file promise requires direct private storage transfer or a hosting path proven to support it. Do not enable the beta or change billing without approval.
- **Visual memories:** Pin an image or PDF from its message. The file goes to Gemini for a bounded summary; only up to eight recent summaries, not original files, enter ordinary conversation context. Up to 100 pins per account are visible in Memory Mirror. Removing a pin does not delete the source file. Erasing messages removes their pins.
- **Backup and files:** The local preview stores bytes separately under `data/uploads/`. `.soul` preserves attachment metadata, not file bytes or visual pins; restoring a `.soul` replaces current messages and therefore clears their visual pins. Keep the local JSON and uploads directory together for a full local recovery. Erasing history revokes the app's access to the objects but does not physically purge the uploads directory. No hosted files are provisioned in local preview.

- **Soul files:** Settings → **Soul Backup & Restore**. Export with a strong unique passphrase and keep it separately. Import explicitly replaces the current account's companion settings, memory, vault and messages. The account, app PIN, passkeys, and notification enrollment are not moved. If the current account has an app PIN, export/import require it too. No automatic upload or weekly schedule is configured. The application caps a `.soul` file at 48 MiB; a hosted platform may impose a lower request limit.

- **Local check:** Open Memory Mirror from the room header or Settings; edit a fact or resolve an open follow-up. In Settings, click **Test a Pulse Hook Now** to save a personalized assistant message without a model, push credentials, or scheduling.
- **Hosted push (optional, not activated by this repo):** Set the production app origin and `NEXT_PUBLIC_VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT`, `CRON_SECRET`, and the server-only `SUPABASE_SERVICE_ROLE_KEY`. In a separately approved deployment configure a daily Vercel cron `GET /api/pulse/run`; `POST` also works for authorized operators. The route requires `Authorization: Bearer <CRON_SECRET>`. Only opted-in accounts idle for 48 hours are eligible; automatic attempts have a 72-hour cooldown. Push payloads do not contain chat or memory text.

```bash
npm test
npm run build
npm run test:browser
```

- The SQL suite applies the actual migration to in-memory PostgreSQL and tests owner isolation, closed vault, atomic onboarding, PIN limits, passkeys, and owner-scoped wipe.
- The browser runner starts the actual production build against an isolated local Auth/REST fixture backed by the same SQL. Chrome is used by default; `MARED_BROWSER_CHANNEL` can select another installed Chromium channel. It never sends real email or touches a hosted project. Captures: `test-results/mared/`.
- **Still needed on Mared Dev:** real email confirmation/login, hosted persistence/readback, and a physical-device privacy-lock check. Use synthetic messages only until these pass.

## Privacy boundary

- Supabase Auth and RLS isolate accounts. The PIN/Passkey is a **screen lock**, not message encryption or an additional authorization scope in the Supabase Data API. The app does not fetch chat history while the screen is locked. A compromised authenticated account remains a separate concern.
- PIN verification is server-side; only a salted bcrypt verifier is stored in a non-exposed schema. Five failed attempts cause a 15-minute cooldown. No plaintext PIN or verifier is passed back to the browser.
- Optional passkey unlock uses platform user verification, which may be biometrics or your device PIN. It requires a secure origin, a compatible device, and an existing Mared PIN. One enrolled passkey is stored per account; it may sync across the device ecosystem. Removing the Mared PIN removes the saved passkey. Turning biometrics off in Mared does not remove an old entry from the device’s credential manager.
- The vault table has no app-role read grant. Only the signed-in owner's narrow vault RPCs can fetch one exact match during an active chat turn. Ordinary chat may send a bounded history and hot memory to the configured providers in fallback order, but no PIN, email or vault. Erase removes the active application memory, not provider copies or backups.
