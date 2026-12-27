# Public-service security baseline — November 18, 2026

> Moved from [anthony-firn/evolvetech.dev](https://github.com/anthony-firn/evolvetech.dev) on December 5, 2026.
> `tools/build_legal.py`, `tools/test_legal.py` and `tools/check_site.py` named below are in that repository.

This release makes improvements that require no business registration, account
registration, agent filing or contact with an organization. It does not make
applicable law disappear before the first donation, and it is not a legal or
security certification.

## Changes

- Factual privacy, project-support/use, reporting and security-limit pages,
  linked from public app shells. The generated-page sandbox and signed hosting
  examples are left intact; the surrounding product links provide context.
- Corrected claims that health encryption prevents breaches or legal demands,
  that keyword filters invariably block illegal content, and that the built-in
  wallet is already post-quantum secure.
- Support confirmations identify the development recipient, distinguish project
  support from investment/charitable deductibility, describe independent relay
  splits and disclose that payments remain public even without social receipts.
- Fairground conversion budgets execute in dependency-free Rust/Wasm, including
  range checks, reserve preservation, fee limits and authority/activation gating.
  Existing transaction validation, quotes, fresh-state checks and durable pending
  recovery remain in force.
- Bend model laws are checked by Bend and its separate BendTT kernel. The
  [exact source and limits](https://github.com/anthony-firn/fairground/tree/codex/legal-security-baseline/proofs/fund-policy)
  distinguish model proofs from testing of Rust. A deliberately false conservation
  law was rejected. CI rebuilds the Wasm and rejects generated-byte drift.
- Malformed full account recovery codes are rejected rather than silently
  generating a different post-quantum identity. Unsafe/rounded JSON wallet
  balances are rejected before signing.
- The private inbox login links its privacy notice. No inbox contents or private
  keys are included in the published website.

`tools/build_legal.py` reapplies site navigation after source builds; the build
metadata discloses that overlay and updates affected file hashes. It does not
modify signed hosting examples. Run `python3 tools/test_legal.py` and
`python3 tools/check_site.py` after syncing builds.

## Important remaining limits

1. The existing donation account remains under its original Ed25519 authority.
   `node tools/check-wallet-authority.mjs` in Fairground checks public mainnet
   authority without signing. Native Falcon support is not enough: compatible
   payments, independent secret generation, recovery rehearsal, fees, pending
   recovery and migration must be validated together before a rekey. No rekey,
   new funds transfer or new mining/trading activity was performed for this release.
2. Health's X25519 sharing and Ed25519 identity are classical. A future hybrid
   key agreement needs maintained cryptographic implementations, a versioned
   protocol, downgrade rejection and migration/recovery tests. A new cipher name
   or a hand-written replacement would not establish protection.
3. Fairground stores signing secrets in browser storage. Apps sharing an origin
   share a security boundary. Separate origins and encrypted-at-rest unlock need
   an intentional, tested account migration. Neither the Rust policy nor Bend
   prevents a compromised browser/application from stealing a key.
4. No end-to-end formal proof, independently audited cryptographic implementation,
   verified compiler/ABI, post-quantum TLS guarantee or external-provider security
   guarantee is established. Hardware, runtime, identity-key trust, protocols,
   issuer controls and consensus remain separate dependencies.
5. Publishing reporting contacts is only part of compliance. Actual request
   review, valid-request removal, preservation, retention and incident duties
   still need operational handling. No DMCA agent registration or safe-harbor
   status is claimed. No statutory deadlines or obligations are waived.
6. Business/name/health/payment classification, intended audiences, geographic
   coverage, provider-retention settings, comprehensive IP/license review and
   manual accessibility work remain unresolved where documented in the review.
   No registration, filing, outreach, donation or interview was represented as
   completed or required solely because this release exists.

## December 19, 2026 audit fixes

A code-reading audit found the problems below. Each fix has a test of the shared code that shows the attack, except
the Android backup rules and the index signing workflow, which are configuration and have none. How the app's screens
use that code is checked only by reading their source, apart from vault sync, whose test loads the app module.

- Campaign rows (`app/src/screens/Campaigns.tsx`) show and pay only an acceptance and a read that pass `checkDeal`
  (`validDeal` in `src/sponsorship.ts`): by the creator the offer was made to, post-quantum signed, before the
  deadline. Anyone else's acceptance or read for the same offer is left out, and Pay names who it pays. Once the
  advertiser has a receipt for one of the creator's acceptances, that one stays shown, so a second acceptance can't
  bring Pay back.
- A seller's incoming order counts as paid only when it asks to be paid at one of the seller's own addresses (payout
  address, their listings, store or quotes), for at least the seller's own prices (`checkOrders` in
  `src/commerce.ts`), and its order number is its own. Each transfer is counted once. Before, a buyer could pay a
  second wallet of their own, price a $500 item at one micro-dollar, or reuse a paid order's number, and the seller
  saw "Paid, confirmed on the chain". An order carries the nonce behind its number, so a copy of a paid order's public
  number sent by someone else counts for nothing and doesn't block the real order; orders from older apps without a
  nonce count only when no other order uses their number. A quote prices only orders from the person it was sent to.
  An order for a listing the seller's app can't find is shown as unchecked, not refused.
- Network parameters from the Algorand node are refused unless they name mainnet (genesis id and hash) and ask for at
  most 10,000 microALGO per transaction (`MAX_FEE` in `src/wallet.ts`, 10x the minimum fee). Before, a node could
  make every payment, opt-in and pass-through transaction burn the ALGO balance as fees.
- Router quotes are refused, before anything is signed, unless they price one ALGO between $0.03 and $10
  (`ALGO_PRICE_BAND` in `src/swap.ts`). The band is independent of the router: ALGO has traded between about $0.07
  (March 2026) and about $3.5 (June 2019). It stops a compromised router API from taking a deposit for next to nothing
  (before, a quote of 10 micro-dollars for 10 ALGO passed every check); it does not detect a worse-than-market price
  inside the band. A second live price source, such as a pool read from algod, would tighten it.
- The podcast gateway fetches only what stitching needs (`src/gateway.ts`). It still fetches public HTTPS audio that
  any member names in their own signed events, so it is a bounded fetcher, not a closed one. Stitched downloads fetch
  only from public HTTPS hosts on the default port (loopback, private, link-local, carrier-grade NAT, multicast,
  single-label and local names refused), check every redirect hop (three at most), accept only audio or
  `application/octet-stream` responses, stitch at most 500 MB of episode and twelve reads of up to 10 MB, refuse
  negative or endless byte ranges, and read at most 10 MB into a file to throw away when its host ignores Range
  (`discardBytes`). Each creator key has a daily stitched-byte budget per gateway instance (10 GB by default,
  `dailyStitchBytes`), shared by all its shows and charged for the bytes actually streamed; past it, downloads
  redirect to the creator's file. A read plays only when its whole deal passes `checkDeal`, so a creator can no longer
  label reads with an offer the advertiser didn't sign. Not covered: a public name that resolves to a private address
  (edge platforms have no DNS lookup), and per-IP rate limits, which are left to the hosting platform.
- Adding a passkey (or recovery code) gives the vault a new data key (`newVaultKey` in `src/vault.ts`). Before, the
  key never changed, so anyone who had saved a password-only version could, with the password, decrypt every later
  version too. A vault can now require the passkey from sign-up, so no password-only copy is ever published. Another
  device that was signed in before the passkey was added checks the vault before each backup and, finding it
  re-keyed, stops backing up and says so (Account screen and a message) instead of publishing a password-only
  version. Remaining limits: that check and the write are two steps, so if the other device read the vault just
  before the passkey was added, one password-only version can still land after it; and versions published before the
  passkey stay openable with the old password and hold the account key (and so the wallet key) as it was; only new
  account keys remove that.
- Index values: clients refuse a value for a month still to come (as of the payment, when checking one), a value
  further from BLS's 317.671 for January 2025 than 1% for each month in between (`INDEX_ANCHORS`), and a value that
  moves more than 3% a month from the last accepted one, either way, where a gap counts as three months at most
  (`resolvedValues` in `src/pricing.ts`). Before, a stolen publisher key could sign 100 times the CPI for a first or new month, or
  contradict its own earlier months to stretch the gap, and every indexed price followed. A payment check takes both
  index values as they stood when the payment confirmed. The publisher refuses to sign a value outside these bounds.
  Limits: within them a stolen key can still move prices (up to 9% in one step), and an index other than US CPI-U
  has no bound on its first value.
  The signing workflow pins its actions by commit and installs with `npm ci --ignore-scripts` and no shared cache,
  so no dependency code runs at install time in the job that holds `FAIRGROUND_INDEX_KEY`. CI pins the same actions.
- The gateway answers `/health` from a 30-second cache, so anyone polling it no longer opens a connection to every
  relay per request, and a malformed episode path is a 404 instead of an error. The payment bridge counts IPv6
  clients by /64, so rotating addresses inside one allocation no longer evades its limit or fills its table. Not
  done: rate limits inside the gateway for feed requests with made-up show names (each still queries the relays
  once per cache period), and the same /64 change in the site's edge function copy.
- Payment addresses are checked when listings, stores, quotes, support pages and relay payouts are read, so a
  malformed `payto` makes them unpayable instead of breaking the payment sheet.
- Paying without a balance counts the extra again right before the final payment group, so money that lands
  while converting is asked about instead of closing out to the first recipient.
- Received private messages are keyed by the hash of their content, not the id their sender wrote, so a
  correspondent can't replace an earlier message (an order or quote) in the thread by reusing its id.
- A `?relay=` link moves a release build only to relays on the same machine (`linkedRelays` in
  `src/relayhealth.ts`); before, a link could move all reads, posts, vault sync and sign-in lookups to any relay.
  Development builds still take any relay, and the Relays screen is unchanged.
- Android: `allowBackup="false"` and data extraction rules that exclude all app data from cloud backup and
  device-to-device transfer, so the WebView storage holding the account and wallet keys is not copied off the phone.

Known limits found in review and not fixed:

- Open redirect: a download with no reads to stitch answers with a redirect to the audio URL in the creator's signed
  episode (`plain` in `createGateway`, `src/gateway.ts`). Any member can publish a show, and the URL only has to start
  with `https://`, so a gateway link can send a listener to any HTTPS page.
- Vault replacement with the password alone: the key that publishes the vault comes from the username and password
  only (`deriveCredentials` in `src/vault.ts`), even when a passkey is required to open it. Someone who learns the
  password can't read the account, but can publish a replacement vault: a password-only one that the next password
  sign-in on a new device would open as if it were the account, or one that hides the real vault. Signed-in devices
  notice the changed vault and stop backing up. Keep the password strong even with a passkey.

## December 25, 2026 audit fixes

- Every built page carries its own Content-Security-Policy (`app/csp.ts`, put in by `app/vite.config.ts`), so the iOS
  and Android apps, which get no HTTP headers, now have one: scripts only from the app (and WebAssembly on the app
  page), no inline script or eval, connections only over HTTPS and secure WebSockets plus a local Ollama and
  WebSockets on the same device, and Trusted Types required. The one script the app starts from code, the model's
  worker, goes through the one policy allowed, `fairground-worker` (`app/src/lib/trustedTypes.ts`), which accepts only
  the worker's built URL, not the rest of the origin, which on the website also serves other apps. On the website the
  site's header applies as well, so Trusted Types are now enforced there too.
  The `/leaf/` page, which receives account keys, allows no Trusted Types policy and connects only to algod. The
  build refuses a page without a policy, with an inline script, or with an inline `<style>` its policy blocks, and CI
  checks that each built page carries exactly its policy (`tools/check-built-csp.ts`).
  Not covered: the app page still connects to any HTTPS or secure WebSocket host, which reader-chosen relays, media
  and Blossom servers need, and it still allows inline styles. A policy in a `<meta>` tag also does less than a
  header: browsers ignore `frame-ancestors`, `sandbox` and reporting there, so it can't stop the pages being framed or
  report violations; on the website only the site's header can. And a worker takes its policy from its own response,
  not from the page, so inside the apps the model's worker runs without one (on the website the site's header covers
  it).
- Sponsor links are complete `https:` URLs only (one that parses, with a host: `isHttpsUrl` in `src/tags.ts`). Players
  ignore a placement's `r` that is not one (`parsePlacement` in `src/ads.ts`); `createCampaign`, `trackedUrl` and
  `createPlacement` refuse one, and the campaign form says so before saving. A campaign saved earlier with another
  link sends no offers and says so once; a read recorded for an offer made earlier drops such a link rather than
  failing.
- These tag values from relays are checked to be strings before use, so a value of another type is skipped, not
  thrown on: a placement's `r` and each spot's URL and type; `imeta` entries; an episode's show address and audio
  URL; an audio post's `hls` and image; a listing's store (`a`) tag. An acceptance's embedded offer counts only when
  it is a well-formed event whose hash is the id its `offer` marker names (`acceptedOffer` in `src/sponsorship.ts`).

## December 27, 2026: private reports and a signed gateway blocklist (both off by default)

Neither changes anything until the operator configures it (README, Operations).

- Private reports (`src/reports.ts`, `app/src/lib/safety.ts`, `tools/report-inbox.ts`). With the app built with the
  moderators' Nostr key, X-Wing key and relays (`VITE_REPORT_INBOX`, `VITE_REPORT_INBOX_KEM`, `VITE_REPORT_RELAYS`),
  every report goes to that key as a NIP-17 rumor in a NIP-59 seal, inside a gift wrap whose NIP-44 v2 conversation
  key is derived with HKDF-SHA256 from both the secp256k1 ECDH secret and an X-Wing (ML-KEM-768 + X25519) shared
  secret, bound to the KEM ciphertext (`docs/protocol.md`, The post-quantum gift wrap). Relays can't read a report or
  see who signed it. The app publishes it only to the pinned relays, on a connection of its own that never signs in,
  and keeps no copy. Child sexual abuse and intimate-image reports are never published as public events; other
  reasons are also published as before. The inbox tool refuses a wrap without the KEM ciphertext, ignores anything
  that isn't a well-formed report addressed to it, keeps a report's time within the three days before it saw it,
  flags reporters without a key binding, caps open tickets at 10 per reporter, and writes tickets through a new file
  created exclusively with mode 0600, refusing symbolic links. Its printed summary leaves out the reported text and
  control characters.
- Signed blocklist (`src/lawful.ts`, `gateway/audit-file.ts`, `tools/sign-list.ts`). The gateway applies a list only
  from an issuer whose Nostr and ML-DSA-65 keys are pinned in its settings, with both signatures valid, for the
  expected list id, unexpired, not older than the one in force (a different list under the same version is refused
  too) and at most ten billion versions above it. After a restart the floor is the highest version the audit log
  shows for an issuer still trusted. Lists are fetched over https only (http on the same machine, for tests), without
  following redirects, with a 5-second timeout and a 10 MB cap; the URL's query never reaches the logs. A refused
  list or a failed fetch keeps the last good list in force and is logged and audited. With none in force, the gateway
  refuses what the list governs with a 503 and logs it, unless set to serve (fail closed is the default; `/health`
  shows `blocklist: null` then). Entries for child sexual abuse and intimate images must be blinded (a salted SHA-256
  of the id, with a random salt in the signed list); the signing tool blinds them and copies only known fields.
  Blinding stops casual reading only (see below), so such lists must be hosted privately. Shows and episodes can be listed by author and identifier, so an edit stays down, and a
  listed advertiser's reads aren't stitched in. The audit log is append-only and hash-chained, records list versions
  and entry ids, never content, addresses or request details; the gateway won't start on a broken chain, except that
  a last line cut short by a crash is logged and dropped. Signing keys are read at run time from a file or an
  environment variable; keygen never overwrites a key file and creates it readable only by its owner.

Not covered:

- Images, audio and video are still not scanned, and nothing is matched against hashes of known abuse material. The
  text filters match known abuse terms only.
- Relays can't read a report or see who signed it, but the relay that takes one sees the connection it came on: the
  reporter's IP address, and the account, had that connection signed in (the app's doesn't). A relay, or anyone
  watching the network, can tie a report's arrival to an IP address and a time. Reporters who need more should use a
  VPN or Tor.
- A report's seal is signed with Schnorr only: who sent it is protected by post-quantum encryption, but a future
  quantum computer could forge a seal. Reports are plain-text tickets on the moderators' machine.
- Anyone can send reports; keys and key bindings cost nothing, so the per-reporter cap and the member flag sort and
  slow floods but don't stop many keys. A report's 48-hour clock starts no later than when the inbox first sees it, so
  the operator must pull at least daily. There is no CSAM procedure beyond the ticket: reporting to the CyberTipline
  and preserving material are manual.
- The audit log's hash chain has no key: it catches damage and edits to part of the file, but whoever can write the
  file can rebuild a chain that checks out, and a chain can't show records cut from its end. Keep the file writable
  only by the gateway and a copy of the latest record id elsewhere. Without an audit log (edge platforms have no
  files), a restart forgets the version floor, so whoever controls the list URL can serve any unexpired older version
  then: keep lists short-lived.
- An attacker who controls the list URL can't forge a list or roll back the one in force, but can withhold newer ones.
  A list that expires in a running gateway stays in force (logged), since it only ever blocks; a gateway that starts
  after expiry refuses it.
- Blinding is not protection. Event ids and public keys can be collected by crawling relays, so anyone who gets a
  list can hash every candidate and recover every blinded entry (a review recovered one from 200,000 candidates in
  0.6 seconds). It only stops someone reading the list casually. Until blinding uses a secret key, a list that
  carries child sexual abuse or intimate-image entries must be hosted privately, readable only by the gateways.
- Reports past the cap of 10 open tickets per reporter are currently dropped: the inbox tool looks back only three
  days, so they are not picked up once tickets close.
- Trusting several issuers lets any one of them raise the shared version floor (by at most ten
  billion a step) until it is no longer trusted.
- The app doesn't read the blocklist; it governs the gateway only.

## Direction for later work

Prefer small, independently testable Rust modules with narrow interfaces over a
whole-system rewrite. Specify invariants first; keep proof assumptions explicit;
use reviewed cryptographic libraries and protocol formats; measure deployment
artifacts and reject drift. Prioritize recovery, origin separation, actual
post-quantum signer interoperability and versioned health sharing before any
marketing claim of complete formal or post-quantum security.
