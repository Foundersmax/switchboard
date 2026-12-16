# Switchboard

Every frontier AI model on one subscription: Claude, GPT, Gemini, Grok, DeepSeek and Mistral. Users switch models on any message, let **Auto** pick the right one, or **Compare** up to four side by side. One credit balance covers all of them.

```bash
npm install
npm start          # http://localhost:8787
npm test
npm run check-models   # with keys in .env: confirms every model in models.json is available to you
```

It runs with no keys: providers without a key give clearly labelled demo replies. Copy `.env.example` to `.env` and add keys to go live.

## What it does

- **Branch.** Start a new chat from any answer: everything up to it is copied (free, nothing re-runs), so you can try another direction or model without touching the original.
- **Temporary chats.** One tap in the top bar starts a chat that is never saved: not in your history, not searchable, gone when you leave. The browser holds the thread; the server keeps only the usage record billing needs.
- **Retry and edit.** Rerun the latest answer on any model and keep every attempt: ‹ › flips between them (up to 8), and the chat carries on from the one shown. Or edit an earlier message and resend it; the thread is rewritten from that point, and only once the new answer arrives.
- **One thread, any model.** History is stored in a provider-neutral format, so a conversation can move from Claude to Gemini to Grok on any turn. Each turn is fitted to the model it goes to: the oldest turns are left out when a thread outgrows its context window, and earlier images are described rather than sent to a model without vision. The user is told either way.
- **Auto routing.** A fast, local classifier reads each message (code, reasoning, writing, research, creative, long context, images, quick question) and scores every model the user's plan allows. *Best / Balanced / Fast* sets the quality-vs-cost trade-off. The composer shows which model Auto will use as you type.
- **Failover.** If a provider rate-limits, goes down or stalls before the first token, the request moves to the next-best model and the user sees why. An answer that stalls partway is kept and flagged.
- **Documents.** Attach PDFs and text or code files. Claude, Gemini and GPT read PDFs natively (layout, tables, charts); other models get the extracted text, so any model can answer about any document.
- **Compare.** One prompt, up to four models, streamed in parallel with time to first token, total time and cost per model. "Continue in chat" turns the answer you like into a normal chat with that model, at no extra cost.
- **Prompt caching.** Each turn reuses the earlier conversation (and attached documents) from the provider's cache where it can: on by default for Claude, automatic on OpenAI, Gemini and Grok. Cached tokens bill at the provider's cache rate, so long threads cost less, and users see the saving.
- **Custom instructions.** Tell Switchboard once who you are and how you like answers; every model gets it, in chat and Compare.
- **Projects.** Group related chats and give them shared instructions and files (PDFs, notes, code; up to 10) that every chat in the project follows and can read, on top of your own. Files ride at the start of each chat, so prompt caching keeps follow-ups cheap. Move any chat in or out from its menu; deleting a project keeps its chats.
- **Smart titles.** New chats get a tidy title from your first message at once, then a short 3–6 word one written by the cheapest available model after the first answer. It costs you no credits, and it never replaces a name you've given the chat.
- **Archive.** Archive a chat from its ⋯ menu to clear it from the sidebar without deleting it. Archived chats are listed under Archived, still turn up in search, and come back on their own when you reply in one.
- **Chat search.** Search every chat by title or by anything said in it; matches are highlighted with a snippet.
- **Command menu.** ⌘K (Ctrl+K) opens one box for everything: jump to any chat by title or content, switch model, start a chat, open Compare, settings or billing, all from the keyboard.
- **Saved prompts.** Keep the prompts you reuse; type `/` in the message box (or search ⌘K) to insert one. Add, edit and delete them in Settings.
- **Voice.** Dictate with the mic button (or ⌘K → Dictate) and have any answer read aloud. Both use the browser's own speech engines, so no audio passes through Switchboard; where a browser has neither, the buttons stay hidden.
- **Light, dark or system.** Pick an appearance in Settings or from ⌘K. It is remembered on the device and applied before the page draws, so it never flashes.
- **Readable code.** Code blocks show their language, copy in one click, and are highlighted in black and white (weight and shade, not colour) for JavaScript/TypeScript, Python, Go, Rust, C-family, Ruby, shell, SQL, CSS, YAML and HTML.
- **Chat menu.** Rename, pin to the top, export as Markdown, or delete any chat from the sidebar.
- **Installable.** Add it to a home screen or dock and it runs in its own window. Offline it still opens, says so, and reconnects by itself.
- **Accessible.** Every screen passes an automated WCAG audit (axe) in light and dark; everything works from the keyboard, menus included; screen readers hear when an answer finishes; motion is off for people who ask for less.
- **Share links.** A read-only link to a chat, frozen at the moment you share it; update it or turn it off any time. Attachments show by name only.
- **Account controls.** Change password (signs out other devices), export everything as JSON, or delete the account, which cancels any paid plan in Stripe first.
- **Forgot password.** Emailed reset link that works once, for an hour, and signs out every other device. The reply is the same whether or not an account exists.
- **Email verification.** New free accounts start with 200 credits; verifying the emailed link tops them up to the full 2,000, so throwaway signups can't farm free credits. A password reset also counts as verifying; paid plans are unaffected.
- **Self-serve billing.** Subscribers open Stripe's billing portal to switch plans, update their card, get invoices or cancel; upgrades while subscribed go there too, so nobody ends up with two subscriptions. Credits reset only on a real plan change.
- **Upgrade moments.** Below 15% of the allowance the meter turns amber with an upgrade nudge. When a request costs more than the balance, the message says when credits reset and offers one-click upgrade or the cheapest model that still fits, resent in place.
- **Admin dashboard.** `/admin` shows monthly revenue, 30-day provider cost and margin, cost by provider and model, a 14-day trend, and the costliest users against what they pay. Visible only to `ADMIN_EMAILS`.
- **Hardened by default.** A strict Content Security Policy (no inline scripts, no framing), referrer and permissions policies, HSTS in production, and session, reset and verification tokens stored only as SHA-256 hashes.
- **One currency.** 1 credit = $0.001 of real model cost on every provider. The output cap shrinks to fit the balance, so users never overspend.
- **Plans.** Free, Pro ($20, 15k credits) and Max ($60, 50k credits) unlock model tiers. Stripe Checkout and a signed webhook handle upgrades and cancellations.

## Architecture

```
public/            Single-page client (vanilla JS, no build)
src/server.ts      HTTP + SSE API, auth, rate limits, static files
src/gateway.ts     Route → check plan and credits → stream → fail over → meter
src/router.ts      Intent classifier and model scoring
src/providers/     One adapter per API: Anthropic, OpenAI-compatible (OpenAI, xAI, DeepSeek, Mistral), Gemini, demo
src/documents.ts   PDF text extraction and attachment checks
src/billing.ts     Plans and credit maths;  src/stripe.ts  Checkout and webhook verification
src/db.ts          SQLite (node:sqlite): users, sessions, conversations, messages, usage ledger
models.json        The model catalog: IDs, tiers, skills, quality, speed, prices
```

Adding a model means adding a line to `models.json`. Adding a provider means writing one adapter that turns the shared `ChatRequest` into a stream of `text` and `usage` events.

## Before launch

- **Recheck `models.json`** (credits are billed from it). Checked 2026-12-06: Claude against Anthropic's model list; OpenAI, Gemini and Grok against price trackers that agree with each other, since the providers' own pages could not be reached. Before launch, confirm on each provider's own pricing page or `/v1/models` with your key. Still open:
  - **DeepSeek** and **Mistral** IDs could not be confirmed (both are marked `note` in the file).
  - **Gemini 3.8 Flash** goes from $0.75 / $3.75 to $1.50 / $7.50 on 2027-01-01.
- **Set `DEMO_MODE=0`** so models without keys are hidden.
- **Set `PUBLIC_URL`** (e.g. `https://switchboard.app`) so share links point at the live site.
- **Set `ADMIN_EMAILS`** (comma-separated) to the accounts that may open `/admin`.
- **Email:** set `RESEND_API_KEY` and `EMAIL_FROM` (a sender on a domain verified in Resend) so verification and password reset emails go out. Without them, development prints the link to the server log and production refuses to pretend it sent.
- **Stripe:** create Pro and Max prices, set `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `STRIPE_PRICE_PRO` and `STRIPE_PRICE_MAX`, and point a webhook at `/api/billing/webhook` for `checkout.session.completed`, `customer.subscription.updated` and `customer.subscription.deleted`. In Stripe's customer portal settings, allow switching between the Pro and Max prices, card updates, invoices and cancellation: subscribers change plans there.
- **Deploy:** `docker build -t switchboard .` and mount a volume at `/data`. SQLite suits a single instance; move to Postgres before scaling out.
  - In production the server checks its settings at startup and **refuses to start** if something critical is missing (provider key, `DEMO_MODE=0`, an https `PUBLIC_URL`, email, or half-set Stripe), printing what to fix. Lesser gaps print as warnings.
  - Point your host's health check at `GET /healthz`. On redeploy (SIGTERM) the server stops taking requests and lets streaming answers finish, for up to `SHUTDOWN_GRACE_MS` (25s).
  - **Back up** with `npm run backup` (a consistent copy, safe while running, into `backups/`), e.g. from a daily cron, and copy it off the machine.
- **Review provider terms.** Reselling model access is allowed under some provider terms and restricted under others. Check each one.
