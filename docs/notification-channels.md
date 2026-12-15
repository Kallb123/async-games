# Notification channels beyond push — plan

A planning document for [issue #1006](https://github.com/Kallb123/async-games/issues/1006)
("Discord? Telegram? Email?"). It proposes a small delivery layer that lets the
app reach a player somewhere other than a push notification, plans the three
channels the issue names as the **core** set — **email, Telegram and Discord**
— and then surveys a longer list of **optional** channels, each with enough of
a sketch to decide whether it is worth exploring further.

**Status: planning.** Nothing here is built. §10 lists the decisions this
document needs from a person before any of it is.

The framing: push is how an async game reaches a player at all
([`ARCHITECTURE.md`](../ARCHITECTURE.md) §8), and it fails in ways the player
can't always fix — a browser that never offers it, a phone that has revoked it,
an iPhone where the site was never added to the home screen, a laptop that is
closed for the weekend. Every one of those turns into a game that stalls
because somebody didn't know it was their move. Other channels are not about
more notifications; they are about the *right one* landing somewhere the
player will actually see it.

---

## 1. What exists today

| Piece | Where | What it does |
|---|---|---|
| **The sender** | `src/utils/firebase/pushNotification.ts` → `sendPushToUsers(users, data, notification, { channel })` | Filters users by preference, collects their FCM tokens, sends with `firebase-admin`, harvests dead tokens. Never throws. |
| **The copy** | `src/utils/firebase/notificationContent.ts` (`buildYourTurnNotification`, `buildChatNotification`, …) | Every user-visible string. Returns a `PushNotification` (`title`, `body`, `imageUrl`); the tap target travels in `data.link`. |
| **The preferences** | `src/utils/firebase/notificationPreferences.ts`, stored in Clerk `privateMetadata.notificationPreferences` | A master switch plus nine per-kind toggles (`yourTurn`, `turnNudge`, `chat`, `gameOver`, …). |
| **The devices** | `deviceTokens.ts`, Clerk `privateMetadata.notificationTokens` | One `TimedToken` per registered browser or APK. |
| **The call sites** | 13 of them: `announceTurnEnd`, `startGame`, `finishGame`, `invitePush`, the turn-timer cron, nudge, reaction, chat, friends invite/accept, `taketurn`, the test routes | Each builds copy, then calls `sendPushToUsers` — almost always inside `after()`. |
| **The settings** | `src/app/settings/page.tsx` | Permission state, device list, test button, the per-kind toggles. |
| **Reachability** | `useNotificationHealth`, `NotificationFooter`, `NotificationDeclinedPopup` | Warn a player whose device can't receive a push. Today they can only say "fix your browser"; there is nowhere else to send them. |

### 1a. A naming collision to settle first

The codebase already calls the nine *kinds* of notification "channels"
(`NotificationChannel`, `ALL_NOTIFICATION_CHANNELS`, `SendPushOptions.channel`),
and Android has its own "notification channel" (`game_updates`). The issue's
"channels" are a third meaning: *where* a notification is delivered.

This plan calls those **transports** — `push`, `email`, `telegram`, `discord` —
in code and in this document, and keeps `NotificationChannel` exactly as it is
(its values are keys in stored metadata, so renaming it is a migration for no
gain). In the UI the two become two questions with two headings: **"What to
tell you"** (the existing kinds) and **"Where to reach you"** (the transports).

---

## 2. Principles

1. **Push stays the default and the primary.** Nothing here replaces FCM or
   changes its behaviour. Every other transport is opt-in per player.
2. **One copy, many renderings.** Every transport renders the message that
   `notificationContent.ts` already builds. No transport gets its own
   hand-written "your turn" sentence; email gets an HTML layout *around* the
   same title and body, Telegram gets the same text plus a button.
3. **One call, every transport.** Call sites stop calling `sendPushToUsers`
   and call one dispatcher with the same arguments. A fourteenth call site
   written next year can't forget email.
4. **Sending never fails the write.** The existing rule — a push is a
   consequence of a saved turn, never something the turn waits on — holds for
   every transport. Each one is time-boxed and isolated: Telegram being down
   must not cost a player their push.
5. **Every transport forgets a dead address.** FCM's `revokedTokens.ts` is
   the model: a blocked bot, a hard-bounced address, a deleted webhook each
   unlinks that destination and tells the player in Settings, rather than
   failing silently forever.
6. **What leaves the platform is visible to whoever can see the destination.**
   A push is shown to one person on one device. An email sits in an inbox
   forever; a Discord channel is read by a whole server. A shared destination
   gets *public* copy only (§3.6).
7. **Not more noise.** A channel that mirrors every reaction and chat line to
   an inbox gets turned off, and takes the useful notifications with it.
   Each transport ships with defaults chosen for that medium (§3.4).

---

## 3. The shared foundation (phase 0)

Built once, before any transport, and proved by refactoring push onto it with
no behaviour change.

### 3.1 The dispatcher

A new server-only module, `src/utils/notifications/`:

```ts
// notify.ts — the one function every call site uses.
export async function notifyUsers(
    users: User[],
    data: Record<string, string>,        // event, gameId, link, … as today
    notification: PushNotification,     // from notificationContent.ts, as today
    options: { channel: NotificationChannel },
): Promise<DeliveryReport>
```

The signature is `sendPushToUsers`'s, deliberately, so migrating the 13 call
sites is mechanical and reviewable as one commit. Inside, it:

1. reads each user's preferences once (Clerk, as today) and their linked
   destinations once (one Mongo query for all users, §3.3);
2. builds an `OutboundMessage` — the `PushNotification` plus `event`, `kind`,
   `link`, `tag` (today's `tagFor`) and `audience` (§3.6);
3. hands each transport its recipients, in parallel, under
   `Promise.allSettled` and a per-transport `AbortSignal.timeout`;
4. returns a per-transport count (only the dev bench and the test route read it).

`sendPushToUsers` becomes the push transport's `send`, unchanged inside.

### 3.2 The transport interface

```ts
interface Transport {
    id: 'push' | 'email' | 'telegram' | 'discord';
    /** Is it configured on this deployment at all? (env vars present) */
    available(): boolean;
    /** Send to each recipient; report per-recipient outcome. Never throws. */
    send(recipients: Recipient[], message: OutboundMessage): Promise<SendOutcome[]>;
}

type SendOutcome =
    | { ok: true }
    | { ok: false; permanent: boolean; reason: string };  // permanent → unlink
```

`available()` matters: a preview deployment or a contributor's laptop without
a `TELEGRAM_BOT_TOKEN` simply has no Telegram, and Settings doesn't offer it.

### 3.3 Where linked destinations live

Push tokens live in Clerk `privateMetadata`, which is capped at 8 KB per user
and already holds the device list and preferences. Destinations for the new
transports go in **Mongo** instead, as one small collection:

```ts
// NotificationLinkData.ts
{
    userId: string,               // Clerk id
    transport: 'email' | 'telegram' | 'discord',
    kind: 'direct' | 'shared',    // a DM vs a channel others read (§3.6)
    address: string,              // chat id, Discord user id, encrypted webhook URL, …
    label?: string,               // "@kallb123", "#games in Friday Club"
    linkedAt: Date,
    lastDeliveredAt?: Date,
    consecutiveFailures: number,
    disabledReason?: string,      // set on a permanent failure; shown in Settings
}
// index: { userId: 1, transport: 1 }
```

Plus a short-lived `NotificationLinkCode` collection (TTL index, ten minutes)
for the "prove you own this Telegram/Discord account" handshake. Both get their
line in `src/utils/mongodb/models.ts` so `npm run db:indexes` builds them.

Email is the exception: the address is already on the Clerk user. Its row
exists only to record opt-in, failures and bounces, never a second copy of the
address.

Secrets in `address` (a Discord webhook URL *is* a credential) are encrypted at
rest with an app key (`NOTIFICATION_LINK_KEY`, AES-GCM), and the API never
returns them to the client — only the label, as device tokens are today.

### 3.4 Preferences: what × where

The current preferences stay as the "what". Each transport gets a small block
beside them:

```ts
interface NotificationPreferences {
    enabled: boolean;                                  // unchanged master switch
    channels: Record<NotificationChannel, boolean>;    // unchanged: what to tell you
    transports?: Partial<Record<TransportId, {
        enabled: boolean;
        /** Which kinds this transport carries. Absent → the transport's default set. */
        kinds?: Partial<Record<NotificationChannel, boolean>>;
    }>>;
}
```

`getNotificationPreferences` fills defaults, so no stored document needs
migrating. A kind must be on in `channels` **and** on for the transport to go
there; turning "Chat messages" off still means off everywhere.

Rather than a 9 × 4 grid of toggles, Settings offers each transport a preset
("Everything", "Turns and invites", "Only when a turn is about to time out")
with the full list behind a `DisclosureSection` for anyone who wants it.
Proposed defaults when a transport is first linked:

| Kind | Push | Email | Telegram | Discord DM | Discord channel |
|---|---|---|---|---|---|
| Your turn | ✓ | reminder only (§4.3) | ✓ | ✓ | ✓ |
| Turn expiring | ✓ | ✓ | ✓ | ✓ | — |
| Nudges | ✓ | — | ✓ | ✓ | — |
| Reactions | ✓ | — | — | — | — |
| Chat | ✓ | — | ✓ | ✓ | — |
| Game results | ✓ | ✓ | ✓ | ✓ | ✓ |
| Achievements | ✓ | — | — | — | — |
| Game invites | ✓ | ✓ | ✓ | ✓ | ✓ |
| Friend requests | ✓ | ✓ | ✓ | ✓ | — |

### 3.5 Duplicates: mirror or fall back?

A player with push *and* Telegram gets told twice about every turn. Two
policies, chosen per transport:

- **Mirror** — send on every transport the player has on. Simple, and right
  for chat apps that people *want* as their notification hub (Telegram, Discord
  DMs). The player who wants one buzz turns push off on that device.
- **Fall back** — send only if the player hasn't acted on the push. Right for
  email: "it's been your turn for six hours" is useful; a copy of every push is
  spam. This needs a deferred send, which serverless doesn't give for free —
  §4.3 hangs it off the existing cron.

A later refinement for mirror transports: skip the push transport for a user
whose push health is known-bad (`notificationBlocker` server-side equivalent:
no tokens at all), and send the external transport regardless of its kind
filter for `yourTurn`. Not phase 0.

### 3.6 Direct vs shared destinations — the hidden-information rule

Today's push copy is built **per recipient** and may lean on what only that
recipient can see (the "your move" recap is the viewer's own replay). That is
safe on a phone. It is not safe in a Discord channel that every player in the
group — and people who aren't in the game at all — can read.

So `OutboundMessage.audience` is `'direct' | 'shared'`, and:

- a `direct` destination (an inbox, a Telegram DM, a Discord DM) gets exactly
  the copy push gets;
- a `shared` destination gets copy built by a **public** builder — "Your move
  in Train Time, @alex" with no recap body, no chat text, no hand contents —
  and only for the kinds in its default set above.

Each public builder lives beside its private twin in `notificationContent.ts`,
and `hiddenHands.test.ts`-style tests pin that the public variant of every
builder carries nothing from a viewer-specific view. This is the croupier's
territory; the review crew should see the first shared transport.

Email has a softer version of the same problem: it persists and can be
forwarded. The direct copy is already per-recipient, so this is acceptable,
but no email should ever carry more than the push did.

### 3.7 Linking, testing, unlinking — one pattern

Every linkable transport follows the same three-step UI, so the Settings
screen gets one shared component rather than three bespoke forms:

1. **Connect** — a button that starts the transport's handshake (opens a
   Telegram deep link, a Discord OAuth page, or a paste-a-webhook field).
2. **Status row** — label, "last delivered 2 h ago", or the `disabledReason`
   with a Reconnect button. One `ag-list` row per destination, like
   `NotificationDeviceList`, with a **Test** button that goes through
   `/api/notificationtest?transport=telegram` — the existing route, extended.
3. **Disconnect** — deletes the row. Each external side can also unlink from
   its end (`/stop` in Telegram, the unsubscribe link in an email).

`NotificationFooter` and `NotificationDeclinedPopup` gain one line when push is
blocked on a device: "Can't get notifications here? Get your turns on
Telegram or by email" — linking to the section. That turns the existing
dead-end warning into a way out.

### 3.8 Robustness and observability

- Every transport call is time-boxed (3 s) and runs inside the `after()` the
  call site already uses; the existing grace windows in `announceTurnEnd` still
  bound the whole thing.
- No in-request retries. A 429 or 5xx is logged and dropped — the turn is
  still there to take, and the reminder sweep (§4.3) is the retry.
- Permanent failures increment `consecutiveFailures`; three in a row, or one
  unambiguous "gone" (blocked bot, hard bounce, `Unknown Webhook`), sets
  `disabledReason` and stops sending.
- Per-destination throttle through `consumeRateLimit`, so a busy chat can't
  turn into forty Telegram messages a minute (one per game per minute, folding
  the rest).
- One log line per transport per send, as push does today.

### 3.9 Phase 0 commits

1. `NotificationLinkData` model + `NotificationLinkCode`, wired into `models.ts`.
2. `src/utils/notifications/` with `notifyUsers`, the `Transport` interface and
   push as its only transport; `sendPushToUsers`' tests keep passing.
3. Migrate the 13 call sites to `notifyUsers` (one mechanical commit).
4. Extend preferences with `transports` (defaults only; no UI yet).
5. Add `audience` and the public builders to `notificationContent.ts`, with tests.
6. Settings: the "Where to reach you" `Section` and the shared
   connect / status / test / disconnect row, rendering nothing until a
   transport is `available()`.

**Size:** M. **Risk:** low — it ships with no visible change.

---

## 4. Core channel: Email

The broadest reach of the three: every non-guest account already has a
verified address, there is no app to install and no account to link.

### 4.1 Provider

Clerk sends its own auth emails but offers no API for arbitrary ones, so this
needs a transactional provider. Candidates:

| Provider | Why | Watch out for |
|---|---|---|
| **Resend** | Simplest API, React Email templates, Svix-signed webhooks, generous free tier (3k/month) | Younger company |
| **Postmark** | Best-in-class transactional deliverability, separate "message streams" for transactional vs broadcast | No free tier beyond a trial |
| **Amazon SES** | Cheapest at volume; `*.amazonaws.com` is already reachable from this project's CI | Most setup: sandbox exit, SNS for bounces, more ops |

**Recommendation:** Resend, behind the `Transport` interface so a move to SES
later is one file.

### 4.2 Deliverability setup (one-off, outside the repo)

- A sending subdomain (e.g. `notify.asyncgames.com`) so a reputation problem
  can't touch the root domain, with **SPF, DKIM and DMARC** records.
- `List-Unsubscribe` and `List-Unsubscribe-Post: List-Unsubscribe=One-Click`
  headers on every message (Gmail and Yahoo require one-click unsubscribe from
  bulk senders; it is good hygiene below that bar).
- Document the DNS records and env vars (`RESEND_API_KEY`,
  `EMAIL_FROM`, `EMAIL_WEBHOOK_SECRET`, `EMAIL_UNSUBSCRIBE_KEY`) in
  [`docs/environments.md`](./environments.md), and keep the preview Clerk
  instance's users from receiving mail by default (`available()` false unless
  `EMAIL_FROM` is set).

### 4.3 When email sends — reminders, not mirrors

Email defaults to the **fall-back** policy (§3.5):

- **Immediately:** game invites, friend requests, game results, and "your turn
  expires in N hours". Each is either rare or urgent.
- **As a reminder:** "your turn" is *not* emailed when the push goes out. A
  sibling sweep in the turn-timer cron (`/api/cron/turntimer`, already run every
  ~15 minutes by the external scheduler) finds games where it has been one
  player's turn for longer than their chosen delay (default 6 h; options 1 h,
  6 h, 24 h, never) and sends one email, recording `emailReminderSentFor` on
  the game the way `timerWarningNotificationSent` records the timer warning.
  It needs its own candidate query and index — the timer sweep only selects
  games with a timer to enforce.
- **Optional, later:** a daily digest — "3 games are waiting on you" — for
  players who want one email a day instead of any per-turn ones.

### 4.4 Building the email

- The layout follows [`docs/email-theme.md`](./email-theme.md): its literal hex
  palette, Arial fallback, a background and colour on every text block for
  forced dark mode, and never the logo as the only sender identification.
- The body is the notification's `title` and `body` with the game's art (from
  `gameNotificationImage`) and one button to `data.link`. Plain-text part always.
- Template code in `src/utils/notifications/email/` (React Email or plain
  string templates — React Email if Resend is chosen, since it renders the same
  components the provider documents).
- Subject is the push title. Threading: a `References` header keyed on the
  game id groups every email about one game into one conversation in Gmail.

### 4.5 Unsubscribe, bounces and complaints

- **Unsubscribe link** → `GET/POST /api/notifications/unsubscribe?t=…`, a token
  HMAC-signed over `{ userId, transport: 'email', kind? }`; no sign-in needed
  (that is the point of one-click), compared with `timingSafeStringEqual`.
  Lands on a small page confirming what was turned off with a link to Settings.
- **Bounce / complaint webhook** → `/api/notifications/email/events`, signature
  verified, sets `disabledReason` on a hard bounce or spam complaint. A
  complaint must stop mail immediately — that is what protects the domain.

### 4.6 Who can't get email

- **Guests** have a placeholder address (`isGuestPlaceholderEmail`), never a
  real one: the email transport skips them, and Settings offers email only
  after the account is claimed. (A nice prompt in the claim flow: "Claim to get
  your turns by email.")
- Users whose primary address is unverified.

### 4.7 Consent

Turn and invite emails are service messages about a game the player is in, so
they don't need marketing consent under PECR/GDPR — but the plan keeps them
**opt-in** anyway: existing players start with email off, and it is offered
(Settings, the push-blocked footer, the claim flow) rather than switched on
silently. The privacy page (`src/app/privacy`) gains the provider as a
processor.

**Size:** M (L with the digest). **Risk:** medium — deliverability is
configuration and reputation, not code, and mistakes are slow to undo.

---

## 5. Core channel: Telegram

The cleanest fit of the three: a free, documented Bot API, a one-tap linking
flow, rich messages with buttons, and no app review.

### 5.1 Setup

- Create the bot with @BotFather; `TELEGRAM_BOT_TOKEN` and
  `TELEGRAM_WEBHOOK_SECRET` as env vars; the bot's username in
  `NEXT_PUBLIC_TELEGRAM_BOT` for building the deep link.
- Register the webhook once per environment — a script
  (`npm run telegram:webhook`) calling `setWebhook` with the URL and
  `secret_token`. A preview deployment uses its own test bot or none at all.

### 5.2 Linking: deep link + `/start`

1. Settings → **Connect Telegram** → `POST /api/notifications/telegram/link`
   creates a single-use `NotificationLinkCode` (random, 10-minute TTL) and
   returns `https://t.me/<bot>?start=<code>`.
2. The player taps it; Telegram opens the bot with a **Start** button, which
   sends `/start <code>` to `/api/notifications/telegram/webhook`.
3. The webhook checks the `X-Telegram-Bot-Api-Secret-Token` header
   (timing-safe), consumes the code atomically, stores the chat id against the
   user, and replies "Connected — you'll get your turns here. /stop to
   disconnect."
4. Settings polls the link endpoint (or the player taps "Done") and shows the
   status row.

No phone number, no Telegram login widget, and the bot never learns anything
about the player beyond the chat id and display name Telegram sends it.

### 5.3 Sending

- `sendMessage` with `parse_mode: 'HTML'` (every interpolated string
  escaped — player names and chat text are user input), the title in bold, the
  body beneath, and an inline keyboard button **Open game** → `data.link`.
- Optionally `sendPhoto` with the game art as the image and the text as caption.
- Quiet kinds (reactions, achievements) send with `disable_notification`.
- **Collapsing, like push tags:** store the last `message_id` per
  `(destination, tag)` and `deleteMessage` it before sending the next "your
  move" for the same game, so a chat doesn't fill with stale turns. Optional;
  nice parity with `tagFor`.

### 5.4 Failure handling

- `403 Forbidden: bot was blocked by the user` → permanent, unlink.
- `400 chat not found` → permanent, unlink.
- `429` with `retry_after` → drop and log. Limits are ~30 messages/s globally
  and ~1/s per chat, far above this app's volume.

### 5.5 Later: Telegram as a place to play

Telegram **Mini Apps** open a web app inside Telegram from a bot button. The
board screens are already a web app; a Mini App could open them in place with
the player signed in via Telegram's `initData`. A separate project — see §7.

**Size:** S–M. **Risk:** low.

---

## 6. Core channel: Discord

The richest and the least obvious of the three, because Discord offers two
different things that both fit:

### 6.1 Option A — channel webhooks (a group's shared feed)

A server admin creates a webhook for a channel (Server Settings → Integrations
→ Webhooks) and pastes its URL into Async Games. The app POSTs messages to it.

- **No bot, no OAuth, no hosting.** A webhook is one HTTPS POST with an embed:
  coloured with the game's accent, its art as thumbnail, a link to the board.
- **Fits how friend groups use Discord:** "post our games to #board-games".
- Owned by a user ("post *my* turns here") or, better, chosen per game on the
  setup screen ("Announce this game in: Friday Club #games") so the whole
  table's turns appear in one channel.
- **Shared audience** — public copy only (§3.6), never chat text, never a
  recap. To ping the right person it needs their Discord user id, which only
  Option B can supply; without it, the message names the in-app username.
- **Security:** the URL is a credential (anyone holding it can post to the
  channel). Encrypt at rest, never return it to the client, and validate on
  save that it is exactly `https://discord.com/api/webhooks/<id>/<token>` (or
  `discordapp.com`) — the server POSTs to a user-supplied URL, so anything
  looser is an SSRF hole. `404 Unknown Webhook` → permanent, unlink.

### 6.2 Option B — a bot that DMs you

The Telegram equivalent: a personal "your move" in your Discord DMs.

- Linking via **OAuth2** (`identify` scope) gives the player's Discord user id.
- Sending is REST only — open a DM channel, post a message — so no gateway
  connection or always-on process is needed; it fits serverless.
- **The catch:** a bot can only DM a user it shares a server with (or one who
  has installed the app as a *user-installed app* — Discord's rules here have
  moved and need checking in a spike before committing). If a mutual server is
  required, the flow becomes "join the Async Games server", which is friction
  and a community to moderate.
- `403 Cannot send messages to this user` (DMs closed, left the server) →
  permanent, unlink.

### 6.3 Recommendation

Ship **Option A first**: it needs nothing from Discord but a URL, it is the
thing a Discord-using friend group actually wants, and it is a different
product from Telegram rather than a copy of it. Run a half-day **spike on
Option B's DM rule** in parallel; if user-installed apps can be DMed without a
shared server, Option B follows as a second branch, and its user-id link also
upgrades Option A's messages to real `@mentions`.

Further out (see §7): slash commands (`/mygames`) via an interactions endpoint,
and Discord **Activities** — playing a game inside a voice channel.

**Size:** S–M for A, M for B. **Risk:** medium — Discord's DM rules for B,
SSRF and secret handling for A.

---

## 7. Optional channels

Each of these is a candidate to explore further, not a commitment. They are
grouped by what they'd be for; the table at the end compares them.

### 7.1 More chat apps

- **Slack** — the Discord story for workplaces. Incoming webhooks per channel
  are a near copy of §6.1 (validate `hooks.slack.com`), and a Slack app with
  OAuth gives DMs. A small step once Discord's webhook path exists.
  Good for "the office's lunchtime game". *Effort S once §6.1 exists.*
- **Microsoft Teams** — channel posts through a Workflows (Power Automate)
  webhook since Office 365 connectors were retired; bots need Azure Bot Service
  registration. Plausible demand from the same office crowd, but clunkier. *M.*
- **WhatsApp** — the channel most players would actually read, and the hardest
  to get: the Cloud API needs a Meta business account and verification,
  pre-approved message templates for anything outside a 24-hour window, a
  dedicated phone number, and costs per conversation. Worth it only with real
  demand. *L, ongoing cost.*
- **Signal** — no official bot API; the only routes are unofficial
  (`signal-cli`) and need an always-on process and a registered number.
  *Not recommended.*
- **Matrix** — open protocol, a bot account on any homeserver, simple REST
  send. Tiny audience, but cheap and principled. *S–M.*

### 7.2 Push without FCM

- **ntfy** (ntfy.sh or self-hosted) — the player picks a topic, installs the
  ntfy app, and the server POSTs to `https://ntfy.sh/<topic>`. No account, no
  OAuth, works on iOS without a home-screen install. Topic names are the only
  secret, so generate them. *S.*
- **Pushover** — a paid (one-off) app that many power users already have;
  user key + app token, one POST. *S.*
- **Native iOS app** — the repo has an Android Capacitor shell but no iOS one;
  iPhone players depend on web push, which only works once the site is added
  to the home screen. A Capacitor iOS shell with APNs (FCM can carry it) is the
  real fix for the biggest push gap, but it is an app-store project, not a
  transport. *L.*

### 7.3 Pull-based — nothing is sent at all

- **Calendar feed (ICS)** — a per-player secret URL serving an `.ics` with
  one event per pending turn deadline ("Your turn in Dice Cities times out"),
  each with a `VALARM` an hour before. Subscribed once in Google/Apple/Outlook
  calendar, it reminds the player without the app sending anything. Calendar
  apps poll slowly (hours), so it suits turn-timer deadlines, not "your move".
  *S.* A genuinely different and cheap idea.
- **RSS/Atom feed** — a per-player secret feed of their notifications. Niche,
  but trivial once §7.4 exists, and it feeds IFTTT/Zapier for free. *S.*

### 7.4 Platform plumbing

- **In-app notification inbox** — a 🔔 with the last N notifications, read or
  unread. Not an external channel, but it is the natural record every
  transport writes from, the source for the email digest and the RSS feed, and
  the answer to "I swiped that push away — what was it?". *M.*
- **Generic outgoing webhooks** — the player gives a URL; the app POSTs a
  signed JSON event (HMAC header, like Stripe's). Unlocks Home Assistant,
  IFTTT, Zapier, n8n and every DIY idea at once. Needs the full SSRF defence
  (resolve and refuse private/link-local addresses, no redirects, short
  timeout, size cap). *M; locksmith review essential.*
- **SMS** (Twilio, Vonage, AWS SNS) — reaches anyone, but costs per message,
  needs sender registration (A2P 10DLC in the US, sender IDs elsewhere) and
  phone-number verification. Justifiable only for "your turn times out in one
  hour". *M, ongoing cost.*

### 7.5 Playing where people already are

- **Telegram Mini App** — the board inside Telegram (§5.5). *L.*
- **Discord Activity** — a game launched in a voice channel via the Embedded
  App SDK. Turns async play into "play together right now" for a group already
  on a call. *L.*
- **Mastodon / Bluesky** — DMs are public-adjacent and awkward to target; a
  bot account posting a *public* "Game of the week" result feed is the only
  sensible use. *Low value.*

### 7.6 Comparison

| Channel | Good for | Effort | Running cost | Main risk | Verdict |
|---|---|---|---|---|---|
| Slack webhooks | Workplace groups | S (after Discord A) | Free | SSRF / secret handling | **Explore** |
| ntfy | iOS without PWA, privacy-minded players | S | Free | Guessable topics | **Explore** |
| Calendar feed (ICS) | Turn-timer deadlines | S | Free | Secret URL leaks; slow polling | **Explore** |
| In-app inbox | Everyone; enables digest & feeds | M | Mongo storage | Another unread badge | **Explore** |
| Generic webhooks | Power users, home automation | M | Free | SSRF | Explore later |
| Native iOS app | The iPhone push gap | L | Apple developer fee | App review | Separate project |
| Pushover | Power users | S | Free (user pays) | Tiny audience | Maybe |
| Matrix | Open-protocol fans | S–M | Free | Tiny audience | Maybe |
| RSS/Atom | Automation, niche readers | S (after inbox) | Free | Tiny audience | Maybe |
| Microsoft Teams | Office groups | M | Free | Shifting Microsoft APIs | Maybe |
| SMS | Last-chance timeout warnings | M | Per message | Cost, registration | Only with demand |
| WhatsApp | Mass reach | L | Per conversation | Meta verification, templates | Only with demand |
| Telegram Mini App | Playing in Telegram | L | Free | Auth bridging | Later |
| Discord Activity | Live group play | L | Free | Large new surface | Later |
| Signal | — | L | Hosting | No official API | No |
| Mastodon / Bluesky | Public results feed | S | Free | Little value | No |

---

## 8. Cross-cutting concerns

- **Security (locksmith).** Three new inbound routes — the Telegram webhook,
  the email events webhook, the unsubscribe endpoint — each authenticated by a
  secret or signature rather than a session, each compared timing-safe. Link
  codes are single-use and short-lived. Every outbound URL a user supplies
  (Discord/Slack webhooks, generic webhooks) is validated against an allowlist
  of shapes. Link endpoints are rate-limited with `consumeRateLimit`.
- **Hidden information (croupier).** §3.6: shared destinations get public copy
  only, pinned by tests. Email copy never exceeds push copy.
- **Robustness (gremlin).** Every transport is time-boxed and isolated; no
  transport's outage affects another or the turn; dead destinations unlink;
  the reminder sweep is idempotent (`emailReminderSentFor`), capped and
  ordered like the existing sweep.
- **Privacy and legal.** New processors (email provider, Telegram, Discord)
  named on the privacy page; Telegram chat ids and Discord ids deleted with the
  account (the account-deletion path must remove `NotificationLink` rows);
  unsubscribe always one click.
- **Environments.** Each transport is off unless its env vars are set, so
  preview builds and local dev send nothing to real people by accident.
- **Docs upkeep.** `ARCHITECTURE.md` §8 becomes "Notifications" with push as
  one transport; `docs/environments.md` gains the env vars and DNS records;
  `AGENTS.md`'s shared-pieces list gains the dispatcher and the connect row.
- **What's new.** One line per shipped transport branch, in Enhancements.

---

## 9. Suggested order

| Phase | Work | Size | Why this order |
|---|---|---|---|
| 0 | Foundation (§3): dispatcher, model, preferences, public copy, Settings section | M | Invisible; everything else needs it |
| 1 | **Email** — immediate kinds + turn reminders via the cron | M | Reaches every account with no linking; fixes the "push is blocked" dead end |
| 2 | **Telegram** | S–M | Cheapest linkable transport; proves the connect/test/unlink pattern |
| 3 | **Discord A** (channel webhooks) + spike on **Discord B** | S–M | First shared destination; exercises §3.6 for real |
| 4 | Discord B (DMs), if the spike says yes | M | Parity with Telegram for Discord users |
| 5+ | Picks from §7 — the four marked **Explore** first | — | — |

Each phase is its own branch and PR, reviewed by `locksmith` and `gremlin`
(new routes), `croupier` (copy leaving the platform) and `rulebook`
(placement, registries, What's new).

---

## 10. Decisions needed

1. **Order of the core three.** This plan puts email first for reach; Telegram
   first would be faster to a visible result.
2. **Email provider:** Resend (recommended), Postmark or SES.
3. **Email consent default:** opt-in for everyone (recommended), or on for
   invites and reminders with a prominent off switch.
4. **Reminder delay default** for the "it's still your turn" email: 6 hours?
5. **Discord shape:** channel webhooks first (recommended), DMs first, or both
   behind one "Connect Discord" button.
6. **Discord webhooks owned by** a player, or chosen per game on the setup
   screen (recommended — it is what makes a group's channel a shared feed).
7. **Mirror vs fall-back** for Telegram and Discord DMs: mirror (recommended)
   or behave like email.
8. **Which optional channels** from §7 to take further.

---

## 11. TL;DR

- Build a tiny **transport layer** first: one `notifyUsers` call replacing
  `sendPushToUsers` at all 13 call sites, linked destinations in a Mongo
  collection, per-transport preferences on top of the existing per-kind ones,
  and a **public** copy variant for destinations other people can read.
- **Email** (Resend, opt-in): invites, results and timeout warnings straight
  away; "your turn" only as a reminder from the existing cron after a delay;
  one-click unsubscribe and bounce handling from day one.
- **Telegram**: deep-link `/start <code>` linking, messages with an "Open game"
  button, unlink on block. The cheapest of the three.
- **Discord**: channel webhooks for a group's shared feed first (public copy
  only, URL treated as a secret, strict URL validation); bot DMs after a spike
  on Discord's DM rules.
- **Optional:** Slack, ntfy, an ICS calendar feed and an in-app inbox are the
  cheap, high-value ones to explore next; WhatsApp and SMS only with demand;
  Signal not at all.
