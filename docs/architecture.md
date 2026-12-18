# How Quotes fits together

## The roles

```
                 staff                                      customers
                   │                                            │
                   ▼                                            ▼
┌──────────────────────────────┐  push   ┌──────────────┐ push ┌────────────────┐
│ app                          │ ──────▶ │ Edge Cache   │ ───▶ │ Edge Runner 1  │
│ staff pages, database, keys  │         │ every page   │      │ public + push  │
│                              │ ◀───────┼──────────────┼───── │ ports          │
│ /api/sealed/{guid}  (state)  │  state and taps, from the     ├────────────────┤
│ /api/sealed/{guid}/act (tap) │  runners only                 │ Edge Runner 2… │
└──────────────────────────────┘                               └────────────────┘
        inside the firewall                                      outside (disposable)
```

- **app**: the only role that holds a key that can make a page. It keeps every sent page (an *issue*) as its master copy.
- **Edge Cache**: inside the firewall beside the app. It holds every current page and keeps every runner filled: when a page
  arrives, and every `syncSeconds`, it asks each runner for its inventory and pushes what is missing.
- **Edge Runner**: small and disposable, with no database and no key that can make a page. A new, empty runner is filled by the
  cache within a minute. It listens on two ports: a public one for customers and a push one for the cache only.

The app also refills the cache: a minute after start and every `cacheSyncMinutes`, it sends the cache every live page it lacks,
so a new or emptied cache fills again by itself.

All four run from this one codebase (`node src/cli.ts app|cache|runner <settings.json>`), so they are built, tested and shipped
together.

## What is signed

The app's **signing key** is ECDSA P-256. The cache and runners hold only its public half.

| Text | Signed when | Checked by |
|---|---|---|
| `quotes-seal-v1\|{issue}\|{quote}\|{content hash}\|{key id}` | the quote is sent | the app (the seal over the manifest, what was sent) |
| `quotes-page-v1\|{page hash}` | the quote is sent | the cache and the runners, before keeping and before serving |
| `quotes-push-v1\|{token hash}\|{label}\|{page hash}\|{policy hash}\|{key id}\|{expires}` | each push | the cache and the runners |
| `quotes-step-v1\|{issue}\|{seq}\|{step hash}` | each step of the chain | the app |
| `quotes-statedoc-v1\|{document hash}` | each state answer | the runner, before passing it to the page |

Hashes are lower-case hex SHA-256; signatures are base64 in the IEEE P1363 form. The edge's copies of these texts are written
apart, in `src/edge/seal-check.ts`, and a test checks they agree with the app's.

**Links.** A customer's link is `/q/{label}-{guid}.html`. The label is the quote number, for people to read; it is compared, never
trusted. The guid is the secret: an HMAC of the issue id with the **link key**. It is never stored anywhere: the app keeps the
SHA-256 of it and works the link out again when staff need it, and the cache and runners keep pages under that hash. A copy of any
disk or the database holds no working link.

**Expiry.** A link stops working 90 days after sending, to the second. The date is inside the push signature, so every cache and
runner stops serving the page and deletes it by its own clock, even when it cannot reach the app. The app's staff copy is kept.

**The chain.** Each issue has numbered steps: step 0 is the state it was sent in, and each later step is one thing the customer did
(today only *accept*). Each step's hash covers the one before (step 0's covers the manifest's hash), and the app signs each one, so
the record links back unbroken to what was sent. A page or a step changed in the database is refused, never answered.

**A customer's tap.** The page sends `{fromState, action}` to its runner. The runner checks the tap is small and known, adds the hash
of the page *it holds* (the page cannot carry its own hash), and passes it to the app. The app refuses a tap from an old step
(`fromState`), on a replaced page, after acceptance, or after expiry, and answers with a signed state document. The runner passes
that back only when it is signed by the app and names this page; it keeps the newest one, so when the app cannot be reached the
page still shows what the customer did.

**Sending again.** A quote sent again gets a new issue and a new link. The earlier page still opens until it expires, but says it
has been replaced and cannot be accepted.

## Settings

Every role reads one JSON file at start and refuses to start when something required is missing or wrong.

### app

| Setting | Required | Meaning |
|---|---|---|
| `port`, `host` | port | where staff reach it (`host` defaults to 127.0.0.1) |
| `databasePath` | yes | the SQLite file; schema steps are applied at start |
| `signingKeyPath`, `linkKeyPath` | both or neither | the keys; without them everything works except sending |
| `publicBaseUrl` | to send | where customers open links (the runners' public address) |
| `edgeCacheUrl` | to publish | the Edge Cache; without it pages are kept but not published |
| `relayAllowedAddresses` | for taps | the runners' addresses; anyone else gets 404 from `/api/sealed` |
| `cacheSyncMinutes` | no (10) | how often the app refills the cache |
| `sessionHours` | no (12) | how long a staff sign-in lasts |
| `secureCookies` | no | set when staff reach the app over https |
| `devMode` | no (false) | for running on your own computer: no sign-in, every page is used as a built-in local account. Refused unless `host` is 127.0.0.1, ::1 or localhost. `npm run dev` turns it on in `config/dev/app.json`. Never set it on a real install: one behind a reverse proxy also listens on 127.0.0.1 |

### cache

| Setting | Required | Meaning |
|---|---|---|
| `port`, `host` | port | |
| `storePath` | yes | where pages are kept |
| `publicKeyPath` | yes | the app's public key |
| `appAddresses` | yes | the app's addresses; anyone else gets 404 |
| `runners` | no | `[{ "name": "runner1", "url": "http://runner1:5211" }]`: each runner's **push** port |
| `syncSeconds` | no (60) | how often every runner is compared even when nothing new came |

### runner

| Setting | Required | Meaning |
|---|---|---|
| `publicPort`, `pushPort`, `host` | ports | customers on one, the cache on the other; they must differ |
| `storePath`, `publicKeyPath` | yes | |
| `pushAllowedAddresses` | yes | the cache's addresses; anyone else gets 404 on the push port |
| `appUrl` | for taps | the app, over a private link; without it pages are served but taps cannot be made |
| `requestsPerMinute`, `actionsPerMinute` | no (60, 20) | limits per customer address |
| `clientAddressHeader`, `clientAddressFrom` | both or neither | behind a tunnel on the runner itself (for example Cloudflare Tunnel's `CF-Connecting-IP` from `127.0.0.1`): the customer's address for the limits comes from that header, only from those addresses |

## Keys

`node src/cli.ts keys <folder>` writes `signing.pem` and `link.key` (secret, app only, mode 600) and `public.pem` (for the cache and
runners). It never overwrites. Changing the signing key means every page must be sent again; changing the link key means every
existing link stops working.

## Running the runners outside the firewall

- A runner needs only its public key, its store folder and its settings. It is safe to delete and remake: the cache refills it.
- Every connection between inside and outside is opened from inside, except the runners' calls to `appUrl` for state and taps:
  give them a private link to the app (a tunnel or VPN) and list their addresses in the app's `relayAllowedAddresses`.
- Put the public port behind HTTPS (a reverse proxy or a tunnel); the push port should be reachable from the cache only.
