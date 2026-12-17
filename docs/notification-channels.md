# Notification channels beyond push — plan

A planning document for [issue #1006](https://github.com/Kallb123/async-games/issues/1006)
("Discord? Telegram? Email?"). It proposes a small delivery layer that lets the
app reach a player somewhere other than a push notification, plans the three
channels the issue names as the **core** set — **email, Telegram and Discord**
— and then surveys a longer list of **optional** channels, each with enough of
a sketch to decide whether it is worth exploring further.

**Status: planning, with the direction agreed.** Nothing here is built. §10
records the decisions taken on 2026-12-15 and §11 the smaller questions
answered on 2026-12-16; the rest of the document has been brought into line
with both.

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

Each transport carries **its own** set of kinds, and the existing per-kind
toggles become push's set:

```ts
interface NotificationPreferences {
    enabled: boolean;                                  // unchanged master switch: pauses every transport
    channels: Record<NotificationChannel, boolean>;    // unchanged storage, now read as push's kinds
    transports?: Partial<Record<Exclude<TransportId, 'push'>, {
        enabled: boolean;
        /** Which kinds this transport carries. Absent → the transport's defaults below. */
        kinds?: Partial<Record<NotificationChannel, boolean>>;
    }>>;
    /** How long a turn waits before the turn reminder (§4.3), on whichever transports carry it. Default 6. */
    reminderDelayHours?: number;
}
```

`getNotificationPreferences` fills defaults, so no stored document needs
migrating, and push behaves exactly as it does today.

The kinds are independent per transport rather than "on globally **and** on
for this transport", because the decision to mirror (§3.5) makes the
independent version necessary: a player who gets chat on Telegram has to be
able to turn chat *off* on push without turning it off on Telegram too.

Settings shows one list of kind toggles per transport — the existing
`OptionToggleRow` list, rendered once per linked transport under its own
heading, with push's list exactly where it is today. A preset row above each
non-push list ("Everything push gets", "Turns and invites", "Just
reminders") fills it in one tap.

Defaults the first time a transport is turned on:

| Kind | Push (today) | Email | Telegram | Discord DM | Discord game channel |
|---|---|---|---|---|---|
| Your turn | ✓ | — | ✓ | ✓ | ✓ |
| Turn reminder (§4.3, new) | — | — | — | — | — |
| Unfinished turn (§4.3, new) | — | — | — | — | — |
| Turn expiring | ✓ | — | ✓ | ✓ | — |
| Nudges | ✓ | — | ✓ | ✓ | — |
| Reactions | ✓ | — | — | — | — |
| Chat | ✓ | — | ✓ | ✓ | — |
| Game results | ✓ | — | ✓ | ✓ | ✓ |
| Achievements | ✓ | — | — | — | — |
| Game invites | ✓ | — | ✓ | ✓ | — |
| Friend requests | ✓ | — | ✓ | ✓ | — |

**Email is entirely opt-in, kind by kind** (decision 3): connecting it turns
nothing on, and the player ticks each kind they want — reminders included —
exactly as they tick push's today. The Email section opens with the preset
row so that isn't nine taps. A Discord game channel isn't a player's
preference at all; its column is the game's default, which the game can change
(§6.3).

### 3.5 Duplicates: mirror, and say so

A player with push *and* Telegram gets told twice about every turn. Two
policies:

- **Mirror** — send on every transport that has the kind on. **Telegram,
  Discord DMs and every optional push-like transport (ntfy, Pushover, Matrix)
  mirror** (decision 7). The player who wants one buzz turns the kind off on
  one of them, which §3.4's per-transport kinds allow.
- **Deferred** — send later, and only if the player still hasn't acted. That
  is what the **turn reminder** kind is (§4.3): any transport can carry it, and
  it is the reason email isn't a mirror of push by default.

#### The overlap warning

Mirroring is only friendly if the player can see it happening. A pure helper,
`overlappingTransports(prefs, links, hasPushDevice)` in
`src/utils/ui/notifications.ts` beside `notificationBlocker`, answers "for each
kind, which transports will deliver it?" and Settings uses it in two places:

- **Per kind:** a kind row that more than one transport will deliver carries a
  dim line under it — "Also on Telegram and Discord" — so the list itself
  shows the duplicates. (Push only counts if the account has a registered
  device; a transport only counts if it is linked and not disabled.)
- **On connect:** linking a mirror transport that duplicates three or more of
  push's kinds raises a one-time note with a one-tap way out: "You'll now hear
  about your turns on push *and* Telegram. Turn those off on push?" — which
  clears just those kinds from push's list.

Nothing is suppressed automatically: the player chose both, and a phone
on silent is a good reason to have both.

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
7. The `capture` transport for tests (§11, question 2).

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

**Decided:** Resend (decision 2), behind the `Transport` interface so a move
to SES later is one file.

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

### 4.3 When email sends, and the turn reminder

Email sends nothing the player hasn't ticked (§3.4, decision 3). Any of the
existing kinds can be ticked and goes out the moment the push does. The one
that suits email best is new:

**Turn reminder** — a new `NotificationChannel`, `turnReminder` ("Turn
reminders: when it's still your move a while later"). It is sent once per turn,
when the turn has waited longer than the player's delay — **6 hours by
default**, with 1 h, 24 h and 48 h on offer. It is a kind like any other, so
Telegram, Discord or (if a player wants it) push can carry it too, but it ships
with email because that is where it earns its place.

**One queue for anything sent later.** The turn-timer sweep can't find these:
it only selects games with a timer to enforce (`actionableTurnFilter`), and
the reminder is about *this player's* delay, not the game's. So deferred sends
get their own small collection, written at the moment the turn changes hands
rather than discovered by scanning every game:

```ts
// ScheduledNotificationData.ts — src/utils/notifications/
{
    userId: string,
    gameId: string,
    kind: 'turnReminder' | 'turnUnfinished',   // a NotificationChannel; the second is the stretch below
    turnStamp: string,        // the game's lastTurnTimestamp when this was scheduled
    dueAt: Date,
    sentAt?: Date,            // set instead of deleting where a kind may only send once a turn
    expireAt: Date,           // TTL index: a row nobody claimed disappears by itself
}
// indexes: { dueAt: 1 }, { userId: 1, gameId: 1, kind: 1 } unique, TTL on expireAt
```

- **Scheduling:** where the "your move" push is built (`announceTurnEnd`,
  `startGame`, the timer cron's handover), for a next player with
  `turnReminder` on in any transport, upsert their row with
  `dueAt = now + delay`. One row per player, game and kind; a new turn
  replaces it.
- **Sending:** a second pass in `/api/cron/turntimer` (already hit every ~15
  minutes) claims due, unsent rows atomically (`findOneAndDelete`, or
  `findOneAndUpdate` setting `sentAt` for the kinds that keep their row), so
  two overlapping sweeps can't both send. It reloads the game and sends only if it is still that
  player's turn **and** `lastTurnTimestamp` still equals `turnStamp` — so a
  turn taken in the meantime, an expired timer or a finished game all
  quietly cancel it. Capped per sweep like the timer pass.
- **Granularity:** the cron's 15 minutes is precise enough for "6 hours".

**Later, optional:** a daily digest — "3 games are waiting on you" — reads
the same queue.

#### Stretch: following up an unfinished turn (decision 4)

The reminder above is blind to the player who *did* respond: they tapped the
push, opened the board, perhaps placed one piece — and then the bus arrived and
the app went into their pocket with End turn never pressed. From the server's
side that turn looks exactly like one nobody has seen, but it's a better moment
to nudge: they were mid-thought.

It is **its own kind**, `turnUnfinished` ("Unfinished turns: when you open a
turn and leave without finishing it"), separate from the time-based
`turnReminder` (§11, question 19): one is about a turn nobody has looked at,
the other about one the player walked away from, and a player can want either
without the other. It uses the same queue, with its own row and a shorter
delay:

1. **The board says when it is looked at and when it is left.** A
   `useTurnPresence` hook on the board (mounted by `GameShell`, only while it
   is the viewer's turn) posts a beacon to `POST /api/game/[gameid]/presence`
   with `{ state: 'open' }` on mount and when the page becomes visible again,
   and `{ state: 'left' }` on `visibilitychange → hidden` and `pagehide`, via
   `navigator.sendBeacon` so it survives the tab closing. The Android shell
   adds Capacitor's `pause` / `resume` events, which fire more reliably than
   the browser's in a WebView.
2. **`left` schedules** the follow-up: a `turnUnfinished` row with
   `dueAt = now + 30 min`, if it is still their turn and the kind is on in any
   transport. **`open` stands it down** again by deleting that row, since they
   are looking at the turn right now. A `left` that never arrives (the phone
   died mid-turn) means no follow-up — the time-based reminder, if the player
   has it on, still covers that turn on its own clock.
   The two rows never touch each other: `open` doesn't reset the
   `turnReminder` clock, so a player with both on gets each at most once a
   turn.
3. **The copy says what happened.** If the player has commands in this turn
   (`commandHistory` entries with their `senderId` since `turnStamp`) it is
   "You started your move in Dice Cities — End turn is still waiting"; if not,
   "Still your move in Dice Cities — you had a look an hour ago". Both are
   builders in `notificationContent.ts`, like every other line.
4. **Coming from a notification** is recorded by the tap's link carrying
   `?via=notification`, which the first `open` beacon passes on. Decision for
   §11: follow up every abandoned turn, or only those opened from a
   notification.
5. **Not a nag.** At most one follow-up per turn: sending it sets the row's
   `sentAt` rather than deleting it, so the next `left` that turn finds it
   and schedules nothing. Off by default on every transport, like every new
   kind. A game whose turn ends by itself on the player's only action can only
   ever hit the "had a look" branch.

The route is the gremlin's and the locksmith's: membership check, rate limit,
a body of one enum, and an idempotent upsert — a phone flicking between apps
sends dozens of these.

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
they don't need marketing consent under PECR/GDPR — but email is
**completely opt-in** anyway (decision 3): every player, new or existing,
starts with every email kind off, reminders included, and email is offered
(Settings, the push-blocked footer, the claim flow) rather than switched on
silently. Ticking a kind is the consent; the one-click unsubscribe in each
email unticks that kind. The privacy page (`src/app/privacy`) gains the provider as a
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

Discord gets **both** of the things it can do (decision 5), because they are
two different jobs (decision 6):

- **DMs** are a player's own transport, like Telegram: every kind they tick,
  from every game they're in, in their Discord DMs (§6.1).
- **Game channels** belong to a game, not a player: the table's turns and
  results posted into a server channel the group already talks in, chosen in
  the lobby and adjustable from inside the game (§6.2).

### 6.1 DMs — the player's transport

- **Linking** is Discord **OAuth2** with the `identify` scope, which hands back
  the player's Discord user id: Settings → **Connect Discord** →
  Discord's consent page → `/api/notifications/discord/callback`, which checks
  the OAuth `state` against a `NotificationLinkCode` and stores the id.
- **Sending** is REST only — open a DM channel with the user, post a message
  with an embed (the game's accent colour, its art, a link button) — so no
  gateway connection or always-on process is needed; it fits serverless.
- **Mirrors** (§3.5), with the defaults in §3.4.
- **The rule to spike first:** a bot may only be able to DM a user it shares a
  server with. Discord's rules here have moved (user-installable apps changed
  what an app may do for a user who installed it), so a half-day spike settles
  it before any code. If a shared server *is* required, the fallback is to add
  the `guilds.join` scope to the same OAuth step, so linking quietly adds the
  player to an Async Games server with no channels they need to read — one
  consent screen, nothing for the player to do, but a server for us to own.
- **Failure:** `403 Cannot send messages to this user` (DMs closed, left the
  server) → permanent, unlink.
- **A bonus for game channels:** a linked Discord id is what lets a game
  channel `@mention` the player whose turn it is (§6.2).

### 6.2 Game channels — the table's shared feed

A webhook is the whole integration: a server admin creates one for a channel
(Server Settings → Integrations → Webhooks), and the app POSTs messages to it.
No bot in the server, no permissions to grant.

**Saving a channel (Settings).** A player pastes a webhook URL under "My
Discord channels". The server validates the shape strictly
(`https://discord.com/api/webhooks/<id>/<token>`, or `discordapp.com`, and
nothing else — it POSTs to a user-supplied URL, so anything looser is an SSRF
hole), then `GET`s the webhook, which needs no auth and returns the channel and
server it posts to, and stores it as a `NotificationLink` with
`kind: 'shared'`, the URL encrypted, and a label like "#games · Friday Club".
The URL never comes back to the client.

**Choosing it in the lobby.** The setup screen gains an **Announce in
Discord** block — an `OptionChoiceSection` of the host's saved channels plus
"Don't announce", rendering nothing for a host who has none (as `ThemeSelect`
renders nothing for a game with no themes). The choice rides on the
`Invitation` (and the join-code lobby) and is copied to the game when it
starts:

```ts
// on GameData, beside turnTimer — a game setting, not game state: no command touches it
announce?: {
    linkId: string,        // the NotificationLink holding the webhook
    ownerId: string,       // whose saved channel it is
    kinds: Partial<Record<NotificationChannel, boolean>>,   // defaults: §3.4's column
}
```

**Tweaking it in the game.** The board's `GameOptionsMenu` (⋮) gains
**Discord announcements**, which opens an `InfoModal` with: where it posts
(swap to another of *your* saved channels), what it posts (the kind toggles),
and **Stop announcing**. Saved through
`PATCH /api/game/[gameid]/announce` — membership check, and the new `linkId`
must belong to the caller. Who may change what is a §11 question.

**What it posts.** Public copy only (§3.6) — never a recap body, never chat
text, never anything from a hand:

- **Game started** — "🎲 Dice Cities started: Alex, Sam and Priya" (always,
  so the channel knows the feed exists);
- **Your turn** — "Your move in Dice Cities, @Sam" — a real `@mention` when
  Sam has linked Discord (§6.1), the in-app name otherwise;
- **Game over** — the result line;
- optionally **turn expiring** and **turn reminders**, off by default.

**When it stops.** If the owner deletes the saved channel, or Discord answers
`404 Unknown Webhook`, announcements stop, the game's `announce` is cleared,
and the next player to open the game sees a one-line note saying so.

### 6.3 Order inside the phase

1. The DM-rule spike (half a day), first, because its answer changes §6.1.
2. Game channels — they need no bot, no OAuth and nothing from the spike.
3. DMs.

Further out (see §7): slash commands (`/mygames`) via an interactions endpoint,
and Discord **Activities** — playing a game inside a voice channel.

**Size:** M for the pair. **Risk:** medium — Discord's DM rules, and SSRF and
secret handling for webhooks.

---

## 7. Optional channels

Each of these is a candidate to explore further, not a commitment. They are
grouped by what they'd be for; the table in §7.6 compares them.

**Taken forward (decision 8):** the in-app inbox, ntfy, Pushover, Matrix, the
calendar feed and RSS. §7.7 sketches what building each would mean; the rest
stay on the list for later.

### 7.1 More chat apps

- **Slack** — the Discord story for workplaces. Incoming webhooks per channel
  are a near copy of §6.2 (validate `hooks.slack.com`), and a Slack app with
  OAuth gives DMs. A small step once Discord's webhook path exists.
  Good for "the office's lunchtime game". *Effort S once §6.2 exists.*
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
| Slack webhooks | Workplace groups | S (after Discord game channels) | Free | SSRF / secret handling | Later |
| ntfy | iOS without PWA, privacy-minded players | S | Free | Guessable topics; publish limits | **Chosen** |
| Calendar feed (ICS) | Turn-timer deadlines | S | Free | Secret URL leaks; slow polling | **Chosen** |
| In-app inbox | Everyone; enables digest & feeds | M | Mongo storage | Another unread badge | **Chosen** — next after Discord |
| Generic webhooks | Power users, home automation | M | Free | SSRF | Explore later |
| Native iOS app | The iPhone push gap | L | Apple developer fee | App review | Separate project |
| Pushover | Power users | S | Free (user pays) | Tiny audience | **Chosen** |
| Matrix | Open-protocol fans | S–M | Free | Tiny audience | **Chosen** |
| RSS/Atom | Automation, niche readers | S (after inbox) | Free | Tiny audience | **Chosen** |
| Microsoft Teams | Office groups | M | Free | Shifting Microsoft APIs | Maybe |
| SMS | Last-chance timeout warnings | M | Per message | Cost, registration | Only with demand |
| WhatsApp | Mass reach | L | Per conversation | Meta verification, templates | Only with demand |
| Telegram Mini App | Playing in Telegram | L | Free | Auth bridging | Later |
| Discord Activity | Live group play | L | Free | Large new surface | Later |
| Signal | — | L | Hosting | No official API | No |
| Mastodon / Bluesky | Public results feed | S | Free | Little value | No |

### 7.7 The chosen six, sketched

**In-app inbox** (phase 4, right after Discord). A 🔔 in `AppRail` — both of
its shapes — with an unread count, opening a `/notifications` list built from
`ListSection`. It is a transport like the others, always on and silent, and it
**records everything** (§11, question 16): `notifyUsers` writes one
`NotificationInboxData` row per recipient for every notification of every
kind, whatever the player's toggles say — including kinds they've turned off
everywhere, and the reminders. (`userId`, `kind`, `title`, `body`, `link`,
`gameId`, `createdAt`, `readAt`; TTL after 30 days; index
`{ userId: 1, createdAt: -1 }`.) Opening a game marks its rows read. It is the
source the RSS feed and any future email digest read from.

Recording everything makes the list long, so the **filters** are the main UI,
not an afterthought:

- **Filter by** kind (grouped as Turns — your turn, expiring, both reminders,
  nudges; Chat and reactions; Results and achievements; Invites and friends),
  by game, and unread only. The row of `ag-chip`s at the top of the list, the
  same chips `GameLibrary` filters games with — extracted into a shared
  `FilterChips` if that markup isn't one already, rather than copied.
- **Saved filters.** "Save this view" names the current combination
  ("My turns", "Friday group"), and saved views appear as the first chips.
  One view can be marked the default, which the 🔔 opens to and **whose
  unread count the badge shows** — so a player who files chat away doesn't
  carry a permanent red dot for it.
- **Stored** with the preferences, as `inboxViews` on
  `NotificationPreferences` (`{ id, name, kinds, gameId?, unreadOnly,
  isDefault }[]`, capped at ten so it fits in Clerk's metadata), and the
  filter itself is applied server-side by `GET /api/notifications`, so the
  page fetches only what it shows.
- The built-in "Everything" view is always there and can't be deleted.

**ntfy.** The player turns it on and gets a generated topic
(`ag-` + 20 random characters, never one they choose), shown as a subscribe
link and a QR code for the ntfy app. The transport POSTs to
`https://ntfy.sh/<topic>` with `Title`, `Click` (the board link), `Tags` and
`Priority` headers. "Regenerate topic" is the unlink. The thing to check is
ntfy.sh's limits on publishing from one server IP — serverless egress is
shared — which may mean an ntfy.sh access token for the app, or self-hosting.

**Pushover.** The app registers once with Pushover (`PUSHOVER_APP_TOKEN`); a
player pastes their user key, which the server checks against Pushover's
validate endpoint before saving. Messages carry `url` and `url_title` for the
board link. Pushover gives each application a monthly free allowance, ample
at this app's volume (check the current figure when building).

**Matrix.** A bot account on a homeserver (`MATRIX_HOMESERVER`,
`MATRIX_BOT_TOKEN`). The player enters their Matrix ID; the bot opens a DM room
and invites them with a six-digit code, which the player types into Settings
to prove the ID is theirs. Messages are one `PUT …/send/m.room.message` each,
into an **unencrypted** room (end-to-end encryption needs a crypto store a
serverless function can't keep). Leaving the room → `M_FORBIDDEN` → unlink.

**Calendar feed (ICS).** `GET /api/calendar/<token>.ics`, the token random and
stored hashed, with a "Regenerate link" button. One event per pending
**turn-timer deadline** in a timed game the player is in — "Your turn in Dice
Cities times out" — with a stable `UID` per game and turn so the event moves
rather than duplicates, and a `VALARM` an hour before. `webcal://` link plus
"add by URL" steps for Google Calendar. Calendar apps refresh subscribed
feeds slowly (Google can take most of a day), which is why this carries
deadlines and not "your move".

**RSS/Atom** (after the inbox). `GET /api/feed/<token>.xml`, the same token
pattern, serving the player's last 50 inbox rows as Atom entries linking to
the board. Mostly a way into IFTTT, Zapier and feed readers.

The two feeds are pull-based, so they have no kinds of their own: the calendar
is deadlines only, and RSS is whatever the inbox holds. Both are readable by
anyone holding the URL, which §11 asks about.

---

## 8. Cross-cutting concerns

- **Security (locksmith).** New inbound routes authenticated by a secret or
  signature rather than a session — the Telegram webhook, the email events
  webhook, the unsubscribe endpoint, the Discord OAuth callback, and the
  calendar and RSS feeds — each compared timing-safe. New session-authenticated
  routes — the turn-presence beacon and the game's Discord announcements —
  each check membership and are rate-limited. Link codes are single-use and
  short-lived; feed tokens are stored hashed. Every outbound URL a user supplies
  (Discord/Slack webhooks, generic webhooks) is validated against an allowlist
  of shapes. Link endpoints are rate-limited with `consumeRateLimit`.
- **Hidden information (croupier).** §3.6: shared destinations get public copy
  only, pinned by tests. Email copy never exceeds push copy.
- **Robustness (gremlin).** Every transport is time-boxed and isolated; no
  transport's outage affects another or the turn; dead destinations unlink;
  the scheduled-notification queue is claimed with `findOneAndDelete` and
  re-checks the turn before sending, so it is idempotent across overlapping
  sweeps, and capped like the existing one; the presence beacon is an
  idempotent upsert that tolerates a flood.
- **Privacy and legal.** New processors (Resend, Telegram, Discord, and later
  ntfy.sh, Pushover and the Matrix homeserver)
  named on the privacy page; Telegram chat ids and Discord ids deleted with the
  account (the account-deletion path must remove `NotificationLink`,
  `ScheduledNotification` and inbox rows, and clear `announce` on games
  pointing at a deleted link);
  unsubscribe always one click.
- **Environments.** Each transport is off unless its env vars are set, so
  preview builds and local dev send nothing to real people by accident.
- **Docs upkeep.** `ARCHITECTURE.md` §8 becomes "Notifications" with push as
  one transport; `docs/environments.md` gains the env vars and DNS records;
  `AGENTS.md`'s shared-pieces list gains the dispatcher and the connect row.
- **What's new.** One line per phase's branch, in Enhancements — phase 0
  shows nothing, so it has none.

---

## 9. Order

| Phase | Work | Size | Notes |
|---|---|---|---|
| 0 | Foundation (§3): dispatcher, link model, per-transport preferences, public copy, Settings section, the capture transport for tests (§11) | M | Invisible; everything else needs it |
| 1 | **Email**, plus the `turnReminder` kind and the scheduled-notification queue (§4.3) | M | Every kind opt-in; reminders at 6 h by default |
| 2 | **Telegram**, plus the overlap warning (§3.5) | S–M | The first mirror transport, so the first time duplicates can happen |
| 3 | **Discord**: the DM-rule spike, then game channels (lobby + in-game), then DMs (§6.3) | M | The first shared destination; exercises §3.6 for real |
| 4 | **In-app inbox** (§7.7) | M | Unblocks RSS and any digest |
| 5 | *Stretch:* the `turnUnfinished` kind — following up an unfinished turn (§4.3) | M | Needs only phase 1's queue, so it can move earlier if wanted |
| 6 | **ntfy**, **Pushover**, **Matrix** — one small branch each | S each | Each is one `Transport` and one Settings row by then |
| 7 | **Calendar feed** | S | Deadlines from timed games only |
| 8 | **RSS/Atom** | S | Reads the inbox |

Each phase is its own branch and PR, reviewed by `locksmith` and `gremlin`
(new routes), `croupier` (copy leaving the platform) and `rulebook`
(placement, registries, What's new).

---

## 10. Decisions (agreed 2026-12-15)

1. **Order of the core three:** email, then Telegram, then Discord — with the
   in-app inbox straight after (§9).
2. **Email provider:** Resend (§4.1).
3. **Email consent:** completely opt-in, kind by kind, reminders included —
   the same per-kind toggles as push, every one off to start (§3.4, §4.7).
4. **Reminder delay:** 6 hours by default (§4.3). **Stretch:** follow up a turn
   the player opened — perhaps from a notification — and left unfinished,
   whether they took an action and never pressed End turn or just looked
   around and left (§4.3, "Stretch").
5. **Discord shape:** both channels and DMs (§6).
6. **Discord ownership:** DMs are the player's, carrying cross-game
   notifications like any transport; a game channel is the game's, chosen in
   the lobby and adjustable from inside the game (§6.2).
7. **Telegram and Discord DMs mirror push**, and the player is warned when one
   kind is on in more than one transport (§3.5).
8. **Optional channels taken forward:** the in-app inbox, ntfy, Pushover,
   Matrix, the calendar feed and RSS (§7.7).

---

## 11. Questions to settle before building

Smaller than §10, but each one changes code, so it's cheaper to answer now than
mid-branch. Grouped by the phase that needs the answer first.

**Answered 2026-12-16:** every recommendation below was agreed, except 16 and
19, which were decided differently — their answers are marked
**Decided** and the plan above follows them.

### Phase 0 — foundation

1. **Does the master switch pause every transport?** *Recommended:* yes, and
   relabel it "Pause all notifications" so it reads that way.
2. **How do tests avoid sending real messages?** *Recommended:* a `capture`
   transport, on when `NOTIFY_CAPTURE=1` (the E2E workflow and local dev),
   that writes each outbound message to a Mongo collection instead — so
   Playwright can assert "Sam was emailed a reminder" and no other transport is
   ever `available()` there.
3. **Who owns the outside accounts?** The Resend account and sending domain,
   the Telegram bot, the Discord application, and later the Pushover app and
   Matrix bot. *Recommended:* all under the project owner, secrets only in
   Vercel's environment, and a second Telegram bot and Discord application for
   development so production's are never pointed at a preview.

### Phase 1 — email and reminders

4. **Which address?** *Recommended:* the Clerk primary address only, shown
   read-only in Settings with a link to change it in the profile — no second,
   separately verified "notification address".
5. **From, and what happens to replies?** *Recommended:*
   `Async Games <turns@notify.asyncgames.com>` (the subdomain from §4.2), and a
   footer line saying replies aren't read. Replying to a chat email to post in
   the game is a nice later idea that needs inbound mail.
6. **Reminder delay options, and per account or per transport?**
   *Recommended:* 1, 6, 24 or 48 hours, one setting per account (it's about the
   turn, not the medium — §3.4 stores it that way).
7. **Quiet hours?** A 6-hour reminder for a turn handed over at 9 pm lands at
   3 am. *Recommended:* store the browser's time zone (`Intl`) when Settings is
   saved, and hold any *reminder* falling due between 23:00 and 07:00 local
   until 07:00. Reminders are deferred anyway, so deferring further costs
   nothing; immediate mirrors stay immediate. Player-set quiet hours can come
   later.
8. **A daily cap?** A player in fifteen games who ticks every email kind could
   get dozens a day. *Recommended:* 25 emails per player per day; past that,
   sends are dropped and logged until midnight local.
9. **Open tracking?** *Recommended:* none — tracking pixels are a privacy cost
   and Apple Mail pre-fetches them anyway. Links carry `?via=email`, which the
   presence beacon (§4.3) can count as a click.
10. **Does the reminder show on push too?** *Recommended:* offer
    `turnReminder` on every transport, push included, defaulting to off
    everywhere — it is opt-in like everything else in email.

### Phase 2 — Telegram

11. **The bot's name and commands.** The username must end in `bot`; check
    `@AsyncGamesBot` is free. *Recommended:* `/start`, `/stop` and `/test` now;
    `/games` (what's waiting on you) later.

### Phase 3 — Discord

12. **Who may change a game's channel?** *Recommended:* any player in the
    game may change what it posts or stop it; pointing it at a channel needs a
    channel the player has saved themself; every change shows as a line in
    the game's history ("Alex stopped the Discord announcements"), so it is
    never a silent change by one player to the whole table.
13. **If the channel's owner leaves or forfeits the game?** *Recommended:*
    announcements carry on — the webhook belongs to the channel, and only the
    owner removing their saved channel (or Discord deleting it) stops them.
14. **Double pings.** A player with Discord DMs on gets a DM *and* an
    `@mention` in the game channel for the same turn. *Recommended:* mention
    by default, with a "Don't @mention me in game channels" toggle under
    Discord in Settings; the overlap warning stays about the player's own
    transports.
15. **If the spike finds DMs need a shared server, do we run one?**
    *Recommended:* yes — an Async Games server joined through `guilds.join`
    during linking, every channel read-only, nothing to moderate. If not, DMs
    drop out of phase 3 and game channels ship alone.

### Phase 4 — inbox

16. **What does the inbox record?** **Decided:** everything — every
    notification of every kind, whatever the player's toggles say — with the
    UI able to filter it and save filters as named views, one of which is the
    default the badge counts (§7.7). Kept 30 days, and read when the game it is
    about is opened.

### Phase 5 — the unfinished-turn follow-up

17. **Every abandoned turn, or only those opened from a notification?**
    *Recommended:* every one — how the player arrived only changes the
    wording.
18. **How long after leaving?** *Recommended:* 30 minutes.
19. **Its own kind, or part of "Turn reminders"?** **Decided:** its own kind,
    `turnUnfinished`. Following up a turn the player walked away from is a
    different reminder from the time-based one, so it has its own toggle on
    every transport and its own row in the queue (§4.3).

### Phases 6–8 — the optional six

20. **ntfy.sh or our own ntfy server?** *Recommended:* ntfy.sh, with an
    access token for the app if its limits on one sending IP bite.
21. **Where does the Matrix bot live?** *Recommended:* an account on
    matrix.org, using unencrypted DM rooms, and say so in Settings.
22. **What may a feed URL show?** Calendar and RSS feeds are read by whatever
    holds the URL — often a third-party service. *Recommended:* the same copy
    as push except chat text, which a feed never carries; plus the
    "Regenerate link" button.

---

## 12. TL;DR

- Build a tiny **transport layer** first: one `notifyUsers` call replacing
  `sendPushToUsers` at all 13 call sites, linked destinations in a Mongo
  collection, **each transport with its own kind toggles** (push keeps today's),
  and a **public** copy variant for destinations other people can read.
- **Email** (Resend), completely opt-in kind by kind, plus a new **turn
  reminder** kind sent 6 hours into a waiting turn from a small queue the
  turn-timer cron drains. One-click unsubscribe and bounce handling from day
  one.
- **Telegram**: deep-link `/start <code>` linking, messages with an "Open game"
  button, unlink on block. Mirrors push, and Settings warns when a kind is on
  in more than one transport.
- **Discord**: DMs as a player's own transport, and **game channels** — a
  webhook chosen in the lobby and adjustable from the game's ⋮ menu, posting
  public copy only.
- Then the **in-app inbox** (records everything; filters and saved views),
  the **unfinished-turn follow-up** as a stretch (its own kind), and **ntfy,
  Pushover, Matrix, a calendar feed and RSS**.
- §11's 22 smaller questions are all answered.
