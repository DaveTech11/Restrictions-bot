# DSA Report Telegram Bot

A Node.js Telegram bot that guides a user through preparing a content notice and sends the confirmed notice through SMTP.

## Requirements

- Node.js 18 or newer
- A Telegram bot token from [@BotFather](https://t.me/BotFather)
- An SMTP account permitted to send email (for Gmail, use an App Password with 2-Step Verification enabled)

## Configure locally or on a bot panel

1. Upload and extract this ZIP in your bot panel, or clone the project into your hosting service.
2. Install dependencies with `npm install`.
3. Copy `.env.example` to `.env` for local hosting, then fill in `BOT_TOKEN`, `SMTP_USER`, and `SMTP_PASS`.
4. Set the same values as environment variables in a bot panel. Do not upload your real `.env` file or expose credentials publicly.
5. Set the startup command to `npm start` (or `node index.js`).
6. Keep the process running; the bot uses Telegram long polling.

## Deploy on Render

This project is a **background worker**, not a web service, because it uses Telegram polling and does not serve HTTP pages.

1. Push the extracted project to a Git repository.
2. In Render, create a **Background Worker** from that repository.
3. Build command: `npm install`
4. Start command: `npm start`
5. Add the environment variables from `.env.example` in Render's Environment page.
6. Deploy and inspect the worker logs. A successful start prints `DSA report bot running...`.

`render.yaml` is included as a Blueprint example. Review its plan and settings before deploying; a continuously running worker generally requires a paid Render worker plan. Do not deploy this polling bot as multiple replicas: each replica would poll the same bot token.

## Persistent storage, user registry and Telegram backup channel (v1.7)

- Reports, reminder state, user IDs, bans and runtime force-join settings are stored in SQLite (`DATABASE_PATH`).
- The Render Blueprint mounts a persistent disk at `/var/data`; this is what keeps the SQLite database through restarts and redeploys. If you create the worker manually, attach a Render persistent disk at `/var/data` and set `DATABASE_PATH=/var/data/dsa-bot.sqlite`.
- Set `ADMIN_IDS` to your numeric Telegram user ID(s), comma-separated. Admin commands: `/stats`, `/broadcast message`, `/ban USER_ID`, `/unban USER_ID`, and `/setforcejoin channel1,channel2`.
- Optionally set `STORAGE_CHANNEL_ID` to a private Telegram channel ID and add the bot as an administrator with permission to post. The bot posts a backup/audit entry whenever a new user starts or messages it; the complete broadcast recipient registry remains in SQLite.
- Important Telegram Bot API limitation: bots cannot read a channel's historical message list. Therefore, a channel post archive alone cannot be used to rebuild all user IDs after a database is deleted. Keep the Render persistent disk (and optionally back up the SQLite file) to preserve the actual broadcast registry. Users must have started the bot before the bot can message them.
- Evidence: while a report is being prepared, send a photo or document in the private chat; it is attached to the outgoing email (maximum 20 MB per attachment).
- Report emails now include an HTML summary table and any evidence attachments. A plain-text alternative is included for email clients that do not display HTML.
- Appeal tracker: from `/unban`, users can request a reminder in about 36 hours to re-check @SpamBot, then report whether the restriction was lifted.
- `/stats` shows registered users, bans, report count, appeal reminders, category bars and the percentage of reports users marked as answered. This is a user-reported status, not independently verified Telegram success.

## Deploy on Render

This project is a **background worker** using Telegram long polling. Use one worker replica per bot token.

1. Push the extracted project to a Git repository.
2. Create a Render Background Worker from that repository.
3. Build command: `npm install`
4. Start command: `npm start`
5. Configure the environment variables in `.env.example`, especially `ADMIN_IDS`, `STORAGE_CHANNEL_ID` (optional), and `DATABASE_PATH`.
6. Attach a persistent disk mounted at `/var/data` if not using the included Blueprint disk configuration.
7. Add the bot to your storage channel as an administrator. Add it as an administrator in each force-join channel so membership checks work.

## Important use and delivery notes

- Reports are sent only after the user reviews and presses **Send report**.
- The bot enforces a per-user daily report limit; configure `MAX_REPORTS_PER_DAY` responsibly.
- The email addresses and legal wording in the templates are configurable examples. Verify current official reporting channels and applicable law before use. Do not submit false, speculative, duplicate, or malicious notices.
- “Delivered to the mail server” means the SMTP server accepted the message; it does not prove that Telegram received, reviewed, or acted on the notice.
- Replies are directed to the reporter's supplied email address. Protect report logs because they can contain personal data.

## Admin report inbox (v1.8)

- After a report is successfully submitted, the bot privately sends a full report summary to every Telegram ID listed in `ADMIN_IDS`.
- Each screenshot/document attached by the reporter is also sent to each configured admin as a separate file.
- The report review screen tells users that their report details and evidence will be shared privately with bot admins. This is disclosed before the user presses **Send report**.
- Each admin must open the bot and press `/start` once before the bot can send them private messages. Add all admin numeric Telegram IDs to `ADMIN_IDS`.
- If a delivery to an admin fails, the bot logs the failure and continues; the report email submission is not cancelled.

## What's new in 1.7

- SQLite-backed reports, reminders, user registry, bans and editable force-join settings.
- Optional Telegram channel audit/backup posts for new user IDs.
- Owner-only admin commands, evidence attachments, HTML emails and @SpamBot appeal reminders.
- Category and user-status statistics in `/stats`.

## What's new in 1.6

- **Rich helpers added**: `escapeHtml`, `richTable`, `menuHeader`, `validButtons`.
- `/status` ("My reports") and the report review screen are now rich **tables**; rich screens start with a brand header (`CHANNEL_DISPLAY_NAME`, default "DSA Report Bot").
- **Every inline keyboard goes through `validButtons`**: emojis are removed from button labels, buttons without a `style` become blue (`primary`), invalid buttons are dropped. Set `CLEAN_BUTTONS=off` to keep emojis and default-colored buttons.

## What's new in 1.5

- **AI now uses the Prexzy Gemini endpoint by default** (`https://prexzyapis.com/ai/gemini?prompt=...`). The bot strips the reasoning that endpoint puts before a `---` line, rejects replies that are not an appeal (for example its trading-assistant persona), and falls back to the built-in templates if it fails or is slow. Set `AI_ENDPOINT` to use another provider, or `AI_ENDPOINT=off` to disable AI.
- **Details step**: after picking a tone the bot asks for the phone number and @username or ID. **🆔 Get my ID** reads the user's ID and username automatically from Telegram; **⏭ Skip** generates straight away with placeholders. Phone number, username and ID are only inserted into the final text by the bot; they are never sent to the AI. Only the optional free-text "true details" are.
- **Result** is a rich-text message: the appeal text, the 3 steps (@SpamBot, Telegram emails, support website), and buttons under it for @SpamBot and the Telegram support website.

## What's new in 1.4

- **Colored buttons**: inline buttons use Telegram's `style` field: `primary` (blue) for main actions, `success` (green) for Verify / Send / Unban / AI, `danger` (red) for Cancel and "Not yet". Needs a Telegram client and Bot API recent enough to support button styles; older clients simply show normal buttons.

## What's new in 1.2

- **Force join + Verify**: users must join @XenoTechLtd, @Ytunes1, @savagetechchannel and @lucy_little_world before any command or button works, then tap **✅ Verify** (it shows which channels are still missing). Change the list with `FORCE_JOIN`. **Add the bot as an admin in every channel**, otherwise Telegram cannot check membership; in that case the bot logs a warning and lets users through rather than locking everyone out. Verified users are cached for 10 minutes.
- **AI appeal templates** (`/template` or the 🤖 button in the Unban guide): pick a tone (professional, short & formal, detailed, emotional, sad, angry/firm, cool & casual, calm, school/student, personal circumstances, offer to re-verify), send your details, get a ready-to-copy appeal. Point `AI_ENDPOINT` at your proxy (OpenAI-style `.../v1/chat/completions` or Anthropic-style `.../v1/messages`; the format is auto-detected, or set `AI_FORMAT`), add `AI_API_KEY` if it needs one, and set `AI_MODEL` to a model name your proxy accepts. Without `AI_ENDPOINT` it uses `ANTHROPIC_API_KEY` directly. If nothing is set, or the AI call fails, built-in templates are used. The AI is told to use only facts the user wrote and to leave [placeholders] for anything missing. Users' details are not saved.

## What's new in 1.1

- **Menu image**: `/start` shows `assets/menu.jpg` with the buttons under it (replace the file to change the picture). Falls back to a rich text menu if the image can't be sent.
- **Animations**: opening loader, report-sending progress, and the unban guide generator.
- **Faster**: report email is sent while the animation plays, pooled SMTP connection, zero-delay long polling, in-memory report log with async saves, menu image cached by Telegram file_id.
- **🔓 Unban button** (and `/unban`): a rich-text 3-step appeal guide — 1) send to @SpamBot with phone number + username, 2) email Telegram (`UNBAN_EMAILS`), 3) Telegram support website (`SUPPORT_URL`) — plus a copy-ready appeal text. Telegram decides the outcome; the bot cannot guarantee it.

## Commands

- `/start` — show the menu
- `/unban` — unban / unrestrict guide
- `/template` — AI appeal templates
- `/report` — start a report
- `/status` — show recent reports
- `/cancel` — cancel the current flow
- `/stats`, `/broadcast`, `/ban`, `/unban`, `/setforcejoin` — owner-only administration

## Checks

Run `npm run check` to validate JavaScript syntax.
