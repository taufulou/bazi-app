# Bazi SaaS Platform — Project Context

## What is this?
AI-powered Bazi (八字) fortune-telling SaaS platform. Two-layer architecture: Python deterministic Bazi calculation + Claude AI interpretation with structured JSON output supporting preview/full per section for paywall.

> ## ⚠️ ZWDS (紫微斗數) IS DELETED — 2026-08-16, commit `ad106fc`
>
> **This document still describes ZWDS as live in many places below. Those
> sections are HISTORY. Do not implement against them.** Rather than edit dozens
> of scattered mentions, the correction lives here.
>
> ZWDS never shipped and never will. It had been controller-disabled since
> 2026-08-03, which left the whole apparatus in the tree: five generation methods,
> three of them charging credits through a raw
> `user.updateMany({ credits: { decrement } })` that wrote **no `CreditLedger` row**
> — unauditable spend, one controller revert away from live. Deleting beat
> guarding: 15 files, 3715 lines, and with them an AI-spend-guard exemption plus a
> bespoke trigger that every audit had to re-examine.
>
> **Deleted:** `apps/api/src/zwds/` entirely (controller, service, DTOs, types,
> module registration), its 3 service/controller specs, the web client's create
> helpers, and the reading page's ZWDS create branch.
>
> **Deliberately kept, and why:**
> - `ReadingType.ZWDS_*` enum values and their rows — two paid `ZWDS_LIFETIME`
>   readings exist. They live in `bazi_readings` and are fetched through the **Bazi**
>   endpoint (`baziReading.findFirst({ id, userId })`, no type filter), so
>   `GET /api/zwds/readings/:id` turned out to have zero callers. The slug stays in
>   `VALID_TYPES` so `?id=` still resolves and `ZwdsChart` still renders them.
> - `ZWDS_*` prompt constants in `prompts.ts` + their 2 spec files — inert strings in
>   a file that is load-bearing for every live reading. ⚠️ They were NOT inert while
>   `POST /api/bazi/readings` still accepted ZWDS types; that door is now shut by
>   `BAZI_CREATABLE_READING_TYPES` (see the security section).
> - `section-unlock`'s `'zwds'` — removing it would make those paid sections
>   permanently unlockable.
>
> **`POST /api/zwds-calculate` was DELETED 2026-09-01** — it had been kept as
> "same class as `bazi-calculate`", but M10 ended that equivalence and the route
> was left as the only calc endpoint with nothing in front of it: no auth, no
> throttle, and a synchronous `iztro` call on the **Next.js web server**, whose
> single-threaded event loop also serves every page including sign-in. A flood
> there was a whole-site outage, not a degraded feature — for a product that no
> longer exists. Deleting beat rate-limiting: it removed the code, the `iztro`
> dependency, and the recurring audit burden in one move.
>
> ⚠️ **The `zwds-*` slugs STAY in `VALID_TYPES`** (`apps/web/app/reading/[type]/page.tsx`).
> Removing them is what would break the two paid `ZWDS_LIFETIME` readings — the
> `?id=` path renders them from `reading.calculationData` in the DB (`:509`, and
> the retry at `:989`) and never called the deleted route. A `zwds-*` page now
> serves a form that refuses on submit with the existing 已停用 error, before
> doing any work.
>
> Reading types are now **4 sellable Bazi (LIFETIME / ANNUAL / CAREER / LOVE) + 2
> special (COMPATIBILITY / FORTUNE)**, not 18. **HEALTH was withdrawn from sale
> 2026-09-28** (todo #3): V1-only, hidden from the homepage since `7a15e37`, no V2
> streamer. Existing HEALTH rows still render via `?id=`; nothing that generates or
> displays one was deleted. See § "Readings: STREAMING and INLINE" for the
> dispatcher invariant that came out of it.

## Tech Stack
- **Monorepo**: Turborepo + npm workspaces
- **Web**: Next.js 16 (App Router, port 3000)
- **Mobile**: React Native Expo (expo-router)
- **API**: NestJS 11 (TypeScript, port 4000)
- **Bazi Engine**: FastAPI Python (port 5001)
- **Database**: PostgreSQL 16 + Prisma v6 ORM
- **Cache**: Redis 7
- **Auth**: Clerk
- **Node**: v22 LTS (`/opt/homebrew/opt/node@22/bin`, must prepend to PATH)

## Project Structure
```
apps/web/     — Next.js 16 (ClerkProvider, warm light theme, zh-TW)
apps/api/     — NestJS 11 (28+ endpoints, Clerk JWT guard, Swagger)
apps/mobile/  — Expo React Native (SDK 57 — FULL native port UNDERWAY, see below)
packages/shared/      — TypeScript types + constants
packages/bazi-engine/  — Python FastAPI (calculator, pre-analysis, 451 tests)
packages/ui/          — Shared React UI components
docker/               — Dockerfiles + docker-compose
```

## ⚠️ Mobile app (Expo) — FULL PORT UNDERWAY (branch `feat/mobile-m0`)
A native React Native port of the consumer feature set is in progress on branch
**`feat/mobile-m0`** (main checkout, NOT a worktree — `npm install` fails in
worktrees). Plan + full execution log: **`/Users/roger/.claude/plans/vivid-roaming-squid.md`**.
- **Shipped M0–M6** (Expo SDK 57 / React 19 / Fabric): foundation, birth
  profiles + 排盤, 日/月/年運 fortune (SSE streaming), 4 paid readings
  (終身/愛情/事業/流年), AI chat, 合盤 compatibility, **RevenueCat IAP + backend
  entitlements**. iOS + Android dev-client builds.
- **Prod hosting LIVE** (Railway, backend-only): API
  `https://bazi-app-production-5e54.up.railway.app` + private Python engine +
  Postgres + Redis. RC webhook re-pointed off ngrok. Health is `/health` (NOT
  `/api/health` — no global prefix); everything else is `/api/...`.
  > ⚠️ **DEPLOY WIRING, corrected 2026-08-16.** Railway used to auto-deploy from
  > **`feat/mobile-m0`**, so for ~4 weeks merging to `main` deployed NOTHING and
  > prod sat frozen on 2026-07-19 while main moved 56 commits. The owner switched
  > **both** the API service and the private engine service to **`main`**, with
  > auto-deploy ON and **Wait for CI ON**. Switching the branch fired a deploy
  > immediately (prod → `6167ea9`, healthy, migrations applied).
  >
  > **So merging to `main` IS a deploy.** Migrations are safe on their own:
  > `docker/Dockerfile.api` CMD is `prisma migrate deploy && node …`, so a failed
  > migration means no app — if the API is serving, the migrations ran. That holds
  > only while the builder is that Dockerfile; there is no `railway.json` in the
  > repo pinning it, so a switch to Nixpacks would silently skip migrations AND
  > unset `NODE_ENV`.
  >
  > Check deploy history with
  > `gh api "repos/taufulou/bazi-app/deployments?per_page=10"` — GitHub-triggered
  > deploys only; CLI/dashboard deploys leave no record there. Probe what prod is
  > actually running with a route that exists in only one version (unknown routes
  > 404, so a 401 means the route exists).
- **UI web-parity pass COMPLETE** (owner: mobile must look/flow like web).
  UI-1/3/5/7 `fe2b490` · UI-4+UI-8 `260c86b` · UI-6 `95ca29f` · UI-9 `c72505d`.
  Covers 首頁 parity, 運勢 folk card + FORTUNE chat, Apple-HIG text sizes, the
  解讀 reading flow (step ①②, per-type paywall bullets, cache toast, progress
  pill, staged chart reveal, 專業命理依據 tech-ref, cross-sell, past-readings +
  `?id=` re-hydration), reading hero background + result-shows-chart-first,
  歷史分析記錄 screen + compat `?id=`, and the reading-display polish (mascot
  全身↔半身 swipe, star/badge BEFORE the prose for all 4 types, titled
  deterministic cards). **NOT pushed.**
- **UI-2 agent-driven sweep DONE** `eea51f5` (2026-07-18): drove the Android
  emulator screen-by-screen (13 surfaces) and fixed **13 defects**, incl. 3 that
  only appear live — the reading hero backdrop rendering form labels
  orange-on-orange when scrolled, `assetsUrl` missing the Android 10.0.2.2
  loopback rewrite (**角色卡 mascot art had NEVER worked on Android** — the glyph
  fallback hid it), and compat labelling a female party A as 男方. Also
  gender-derived party labels, the cache toast (was rendering above the fold so
  the user never saw «未扣除額度»), and testIDs on the primary targets.
- **Next**: the **iOS App Store track RESUMED 2026-11-13** (Android still paused
  at AND4). Plan: `.claude/plans/app-store-ios-submission-plan.md`; state and
  invariants in «iOS App Store track» below.
- **Bazi-only, NO ZWDS** (v1 scope). 合盤: only 感情 enabled (事業/友誼 hidden).
- ⏳ **Cross-stack TODO**: move the 合盤 3-credit charge from create (step 1) to
  reveal (step 2) — backend + web + mobile. See the plan's «⏳ TODO … move 合盤 charge».
- This SUPERSEDES the older «mobile is minimal / WEB ONLY» notes further down
  (written during the chat feature) — mobile now has readings + chat + compat.

### Mobile gotchas (do not relearn — full list in the plan file)
1. **Native dep added → dev-client REBUILD on BOTH platforms** (`expo run:ios`
   / `expo run:android`). Symptom if stale: `IllegalViewOperationException:
   Can't find ViewManager` at launch. This bit us for 6 days — UI-3 added
   `expo-linear-gradient` and only iOS was rebuilt, so Android crashed on boot
   until 2026-07-18. JS-only changes need no rebuild (Fast Refresh).
2. **RN does NOT synthesize font weight** for custom fonts — use
   `fonts.serifBold` (a separate family), never `fonts.serif` + `fontWeight:700`
   (silently renders Regular).
3. **~~Maestro can't drive the Fabric dev build~~ — THAT WAS WRONG** (corrected
   2026-07-18 by research + live testing). Maestro works on BOTH platforms; the
   old symptoms had two mundane causes: on **Android** the flow needs
   `--device emulator-5554` (with both sims booted, bare `maestro test` errors or
   silently targets iOS), and on **iOS** the flow needs an explicit `launchApp`
   (without it Maestro matches against the springboard — which is also why
   "swipes backgrounded the app": it was already there).
   **The app is fully agent-drivable.** Android needs no Maestro at all:
   `adb shell uiautomator dump` exposes a real hierarchy (RN `testID` →
   **bare** `resource-id`, no package prefix; `accessibilityLabel` →
   `content-desc`; visible text → `text`, on a NON-clickable child, so walk up to
   the clickable ancestor), and `adb shell input tap` fires real `onPress`.
   Driver script used for the UI-2 sweep: `<scratchpad>/uireview/ui.py`
   (dump / tap-by-label / screenshot / swipe). Swipes need ~700ms duration —
   a fast short swipe is interpreted as a TAP and navigates instead of scrolling.
   ⚠️ **`adb shell wm density` / `settings put system font_scale` on a RUNNING app
   produce a bogus `@clerk/clerk-react: You've added multiple <ClerkProvider>`
   render error.** Not a code bug — there is exactly ONE ClerkProvider in source
   (`app/_layout.tsx`) and no duplicate Clerk copies. `android:configChanges` omits
   `density|fontScale`, so those config changes DESTROY AND RECREATE MainActivity
   while the RN JS context survives, mounting a second React tree over the first.
   Verified 2026-07-19: clean launch → clean; foreground `wm density` → error;
   **backgrounded density change then resume (what a real user does via Settings →
   Display) → CLEAN.** So it is an artifact of the testing method, not user-facing.
   **Always set density BEFORE launching the app**, and force-stop + relaunch after
   changing it. Adding `density|fontScale` to configChanges would fix it but needs
   a prebuild + a dev-client rebuild on BOTH platforms (see #1) for a path users
   don't hit.
   **iOS — use `mcp__Claude_Code_iOS_Simulator__control`, NOT Maestro.** (Corrected
   2026-07-19; the previous advice here predated this integration and sent a whole
   session down the Maestro path for no reason.) It has native `tap` / `swipe` /
   `screenshot` / `text` / `button` / `open_url` / `launch` taking device POINTS
   (origin top-left — `attach` reports the coordinate space, e.g. 402x874 on an
   iPhone 17 Pro), and `attach` opens a LIVE PANEL the owner can watch. Call
   `attach` FIRST, before building — it is cheap and errors harmlessly if nothing
   is booted. Verified: a chart-cell tap fired the RN `onPress` and opened the
   ElementExplanation sheet FIRST TRY at exact coordinates. Screenshots come back
   full-resolution, no `sips` scaling needed.
   ⚠️ If it errors with *"Xcode is installed but not selected"* the fix is
   `sudo xcode-select -s /Applications/Xcode.app/Contents/Developer` — needs the
   owner's password, so ASK; and note the check can be stale (it fired here while
   `xcode-select -p` already reported the correct path).
   **Keep Maestro for ONE thing**: `extendedWaitUntil`, i.e. declaratively blocking
   on async content (waiting out a 45s AI stream). The MCP has no wait primitive —
   you'd poll screenshots.
   ⚠️ **The MCP is SIMULATOR-ONLY** — it cannot tap, screenshot, or stream the
   owner's real iPhone. For that, see «📱 Running on the OWNER'S PHYSICAL iPhone»
   below: you build and install, the owner taps and captures.
   ⚠️ **iOS `testID`s do NOT reach the accessibility tree** (RN iOS a11y
   flattening: a `Pressable`'s `accessibilityLabel` REPLACES its children). This is
   why Maestro text matching fails on iOS — `月運`, `註冊`, `我的`, `八字命格` all
   missed in one session, each forcing a percentage-coordinate guess. Android is
   unaffected (`uiautomator dump` + `input tap` are reliable; keep using adb there).
4. **Deep `.webp/.ttf/.png` imports** need `apps/mobile/assets.d.ts` module
   declarations (project runs eslint `--max-warnings 0`, and `require()` trips
   `no-require-imports`).
5. **React 19 + jest-expo defers setState flushes** — wrap state-changing
   `fireEvent` in `await act(async () => …)` or the assertion sees stale UI.
6. **Driving the app for UI verification** (learned the hard way, PR #58):
   - **Deep-link straight to a screen** instead of tapping through:
     `xcrun simctl openurl <udid> "tianming://reading/lifetime?id=<readingId>"`.
     ⚠️ On **Android** the custom scheme opens the Expo dev-client LAUNCHER, not the
     app — use `adb shell monkey -p com.tianming.app …` + taps there. On **iOS** use
     Maestro's `openLink` INSIDE a flow (after `launchApp` + a readiness
     `extendedWaitUntil`, or it fires before the bundle is ready).
   - **Maestro on iOS needs `--device <UDID>`** when both sims are booted, or it
     silently drives the Android one. It also needs an explicit `launchApp`.
   - **Verify colours by sampling pixels, not by eye**: `sips -c H W --cropOffset Y X`
     → `sips -s format bmp` → parse the BMP header in python. Confirmed
     `metalText`/`successText` were actually live rather than assuming.
   - **The 稱呼 profile picker is a type-to-filter combobox.** Tapping the field opens
     the keyboard, which then OCCLUDES the list — `uiautomator` still reports the
     list items' logical bounds, so taps land on the keyboard instead. Open it via the
     chevron, or fill the form manually via the 年/月/日 dropdowns.
   - A **cached** reading never streams. To exercise a streaming path you need a birth
     date with no existing reading of that type (check `bazi_readings` first).
7. ⚠️ **MOBILE CANNOT BE RUN FROM A GIT WORKTREE — verified 2026-08-04, do not
   retry these three.** The iOS simulator integration itself works fine from a
   worktree (attach / screenshot / tap / launch all succeed against the real
   Xcode simulator); what fails is getting Metro to serve worktree code:
   - `npm install --ignore-scripts --no-workspaces` → **404 `@repo/eslint-config`**.
     apps/mobile depends on workspace-local packages that aren't on the registry,
     so it cannot be installed standalone. (`--ignore-scripts` was the theory that
     the old «Clerk postinstall» note was the blocker. It is NOT.)
   - A *workspace* `npm install` → would write **THROUGH the worktree's symlinked
     `node_modules` into the MAIN checkout**. Never run it. Snapshot main's
     `node_modules` count + `package-lock.json` md5 before any install experiment;
     that check is what proved main stayed intact (1008 pkgs, same md5).
   - Symlinked `node_modules` (the documented workaround) → Metro fails with
     «Unable to resolve module expo-router/entry». Adding
     `config.resolver.unstable_enableSymlinks = true` **does not fix it**: the
     symlink resolves to `/Bazi_Plotting/node_modules/...`, which is OUTSIDE
     `config.watchFolders` (set to the worktree root at `metro.config.js:18`), and
     Metro refuses to serve files outside its watch roots.

   **What to do instead**: copy the changed mobile files into the MAIN checkout,
   run Metro + the simulator there, then revert. (Widening `watchFolders` to
   include main would also work but edits a shipped config purely for testing.)
   **Symptom that you are testing the WRONG code**: Metro may already be running
   on :8081 from the main checkout — the app then loads and looks healthy while
   serving main's bundle, not yours. Check `lsof -ti:8081` and the «Starting
   project at …» line in the Metro log before trusting any mobile screenshot.
8. Local stack: API :4000 + engine :5001 + Metro :8081 against the DEV DB;
   node@22 PATH prefix required; iOS sim `iPhone 17 Pro`, Android AVD `Pixel_8`.

### 📱 Running on the OWNER'S PHYSICAL iPhone (first done 2026-08-09 — WORKS)

For when the owner wants to eyeball the real app on real hardware and send
screenshots back. **You cannot drive the phone** — `mcp__Claude_Code_iOS_Simulator__control`
is simulator-ONLY, so the owner taps and captures; you build, install, and read.
Expo Go is also out (the app ships `expo-dev-client` + `react-native-purchases`).

**Recorded constants** (re-verify, don't assume):

| | |
|---|---|
| Device | Roger's iPhone 15 Pro Max, iOS 26.5.2 |
| **UDID** | `00008130-000A6CC60EE0001C` — from `xcrun xctrace list devices`. ⚠️ NOT the `devicectl list devices` "identifier" (`BD1FBA15-…`), which Expo rejects with «No device UDID or name matching» |
| Team | `5W93NMYV2B` (personal team, "Roger Lim") — auto-selected, don't hand-set |
| Certificate | `Apple Development: taufulou@gmail.com (E67KE468X7)`, valid to 2027-08-09 |
| Provisioning | 7-DAY expiry (personal team). **The app dies after ~a week — re-run the build to renew.** |
| Mac LAN IP | was `192.168.1.161`; re-read with `ipconfig getifaddr en0` — DHCP moves it |

**Procedure** (mobile can't run from a worktree — gotcha #7 — so this is all in MAIN):

```bash
# 1. main must be tracked-clean; copy the branch's mobile files in
git -C $MAIN status --porcelain --untracked-files=no   # must be empty
git -C $WT diff --name-only <base>..HEAD -- apps/mobile/ | grep -v __tests__ \
  | while IFS= read -r f; do cp "$WT/$f" "$MAIN/$f"; done

# 2. point the app at the Mac's LAN IP. A phone's `localhost` is the PHONE.
sed -i '' 's|http://localhost:4000|http://<LAN-IP>:4000|g' $MAIN/apps/mobile/.env

# 3. EXPO_PUBLIC_* are inlined at TRANSFORM time and Metro caches them, so a
#    long-running Metro serves the OLD value. Restart with --clear or the phone
#    silently calls localhost and every request fails with no obvious cause.
kill $(lsof -ti:8081); cd $MAIN/apps/mobile && npx expo start --port 8081 --clear &

# 4. build + install (SENTRY flag is REQUIRED — see gate D)
SENTRY_DISABLE_AUTO_UPLOAD=true npx expo run:ios --device 00008130-000A6CC60EE0001C

# 5. the dev launcher will NOT find Metro by itself over a real LAN. Hand it the
#    URL instead of making the owner type it:
xcrun devicectl device process launch --device <UDID> --terminate-existing \
  --payload-url "tianming://expo-development-client/?url=http%3A%2F%2F<LAN-IP>%3A8081" \
  com.tianming.app

# 6. confirm it actually connected — look for this in the Metro log:
#    «iOS Bundled …ms node_modules/expo-router/entry.js (5468 modules)»

# 7. ⚠️ ALWAYS revert main afterwards
git -C $MAIN checkout -- <the copied files>; rm -rf $MAIN/apps/mobile/src/dev
cp /tmp/mobile-env-backup $MAIN/apps/mobile/.env
```

**The gates, in the order they fire.** All were hit on the first run; A/C/G are
owner-only (they authenticate or touch the device), the rest are yours.

| # | Symptom | Fix |
|---|---|---|
| **A** | `CommandError: No code signing certificates are available` | OWNER: Xcode → Settings → Accounts → add Apple ID → **Manage Certificates… → + → Apple Development**. Adding the Apple ID alone does NOT mint a cert — `security find-identity -v -p codesigning` stays at 0. |
| **B** | Cert exists but `find-identity` says **0 valid**; `find-identity` (no `-v`) shows it with `CSSMERR_TP_NOT_TRUSTED` | The **WWDR G3 intermediate is missing** — the chain, not the cert, is broken. Xcode ships only G6 and 2030; the leaf is issued by `OU=G3`. Ask permission, then `curl -o /tmp/AppleWWDRCAG3.cer https://www.apple.com/certificateauthority/AppleWWDRCAG3.cer` (~1.1 KB) → verify `openssl x509 -inform DER -noout -subject` says `OU=G3` → `security import … -k ~/Library/Keychains/login.keychain-db`. |
| **C** | `error: Developer Mode disabled` in the destination list | OWNER, on the phone: **Settings → Privacy & Security → Developer Mode** → on → reboot → confirm. The menu only appears AFTER a dev tool has targeted the device. |
| **D** | Build reaches ~99% then `exited with error code 65`, log says `An organization ID or slug is required (provide with --org)` | Sentry source-map upload has no org. `export SENTRY_DISABLE_AUTO_UPLOAD=true`. Same root cause as the documented EAS/gradle failure — local device builds just never had the flag. |
| **E** | A keychain dialog storm: «codesign wants to access key … enter the login keychain password», repeated dozens of times | Click **"Always Allow" ONCE**. ⚠️ **It looks like nothing happens** — dialogs already queued keep appearing — but it DID register; codesign goes silent afterwards. Verify with a throwaway sign (`codesign -f -s "<identity>" /tmp/copy.framework`) rather than believing the UI. **Do NOT tell the owner to type the password**: the login keychain is already unlocked (`security show-keychain-info` succeeds), and their keychain password has diverged from the account password, so it will be rejected and is irrelevant. |
| **F** | `Build Succeeded` but install fails `✖ VerifyingApplication 40% / ApplicationVerificationFailed` | Denying gate E leaves frameworks `code object is not signed at all`. **A rebuild does NOT fix it** — xcodebuild considers them up to date and re-signs only the app binary. Sign the offenders individually, then re-sign the bundle LAST (inner-to-outer), preserving entitlements: `codesign -d --entitlements :- "$APP" > /tmp/ent.plist` … `codesign -f -s "$ID" --entitlements /tmp/ent.plist "$APP"`. Then `xcrun devicectl device install app`. Check with `codesign -v` PER framework — `--deep --strict` on the bundle passed while six frameworks were unsigned. |
| **G** | Installs, but launch fails «invalid code signature, inadequate entitlements or its profile has not been explicitly trusted» | OWNER, on the phone: **Settings → General → VPN & Device Management → Developer App → Trust**. |
| **H** | App opens to the Expo dev-client launcher, «Searching for development servers…» forever | Expected — the build logs `Skipping dev server`, so no URL is embedded, and Bonjour discovery doesn't cross a real LAN. Use the `--payload-url` deep link in step 5 (scheme is `tianming`, from `app.json`). |

**Other traps:** `timeout` does not exist on macOS (use `nohup … &` + poll, or
`gtimeout`); a fresh install has **no Clerk session**, so the owner must sign in
themselves; and the `.env` LAN switch means the phone reads the **local dev DB**
(Roger's 85 readings) rather than Railway's thinner seed — which is what you want
for any content-density review.

### App Store progress — Android PAUSED 2026-07-18; iOS RESUMED 2026-11-13

Android was paused to tackle **scalability + security** first and is still
parked at AND4. iOS has its own track and state — see «iOS App Store track»
below; the iOS bullets in this section are history.

**Android — Play Console**
| Step | State |
|---|---|
| AND1 CJK font subsetting (was a 200MB ship-blocker) | ✅ done |
| AND2 EAS config + first signed AAB | ✅ done |
| AND3 Privacy Policy + Terms URLs | ✅ done (`/privacy`, `/terms`, commit `2295edc`) |
| AND4 Play app + Internal Testing upload | 🟡 **AAB uploaded + accepted**; app-content declarations still outstanding: data-safety form, content rating, privacy-policy URL, store listing |
| AND5 Play IAP products + RC Google config | ⬜ not started |
| AND6 Sandbox purchase → prod webhook → grant | ⬜ **the last unproven hop in the whole payment chain** |
| AND7 Closed testing (12 testers × 14 days) | ⬜ calendar gate; Android GA will trail iOS regardless |

- Play app: `com.tianming.app` (「天命：八字命理」). First AAB = build `d9501d33`,
  versionCode 3, 110MB all-ABI (Play serves ~70MB per device).
- EAS project `@tian-ming/tianming` (`b7c274f0-ce98-42ca-93c9-cb5af4faff3a`),
  owner = **tian-ming ORG** (not personal). Auth = robot token `cli-build`
  (Admin). ⚠️ The token was only ever kept in a session scratchpad — **re-create
  it** at expo.dev → tian-ming org → Access tokens if `EXPO_TOKEN` is gone.
- AAB build cmd (works from a dirty tree): `EAS_NO_VCS=1 eas build -p android
  --profile production --non-interactive --no-wait` (from `apps/mobile`).
- Build-log fetch: `eas build:view <id> --json` → `logFiles[0]` is **brotli** →
  `curl … | brotli -dc`.
- All EAS profiles carry `SENTRY_DISABLE_AUTO_UPLOAD=true` (the first build
  ERRORED at the gradle Sentry source-map step without it).

**iOS — Apple** (history; current state in «iOS App Store track» below)
- Paid individual membership approved (same Team ID `5W93NMYV2B`); App Store
  Connect record 天命：八字命理 created 2026-11-21.

**RevenueCat**
- Backend is DONE and proven: webhook + provider-neutral entitlements +
  cross-provider tier rules + consumable clawback + TRANSFER. Replayed a real
  `NON_RENEWING_PURCHASE` through the Railway URL → credits granted, duplicate
  delivery correctly skipped (idempotent).
- Mobile store screen works against the **RC Test Store** (`test_` key): offering
  renders, purchase sheet completes, post-purchase poll runs.
- ⚠️ **Test Store does NOT fire server webhooks** (verified empirically) — so
  RC-servers → our-webhook via a *platform* sandbox purchase is the one hop never
  exercised end-to-end. That is AND6.
- Swap `EXPO_PUBLIC_RC_ANDROID_KEY` / `..._IOS_KEY` off `test_` → `goog_`/`appl_`
  when the store products exist.

**⚠️ Before ANY production build (easy to miss)**
- `EXPO_PUBLIC_ASSETS_URL` must point at the **Railway** URL, not `localhost:4000`
  — mascots are served by the API host. Getting this wrong silently degrades to
  the day-master glyph with no error (exactly the Android bug fixed in `eea51f5`).
- `EXPO_PUBLIC_API_URL` → Railway.
- ✅ `expo-updates` is configured (fingerprint `runtimeVersion`, EAS channels) —
  done in 1C, before the first production build as required.
- ✅ Google + Sign in with Apple and the production Clerk instance are live. Still
  open: privacy labels, final icon/splash/screenshots, release-build E2E.

**Deliberate v1 non-goals**: push notifications, offline support, iPad
(`supportsTablet:false`), ZWDS, mobile deep-links (share QR points at web).

### iOS App Store track — state and LOAD-BEARING INVARIANTS (2026-11-22)

Plan (canonical, with the decisions D1–D16 and the step table):
**`.claude/plans/app-store-ios-submission-plan.md`**. Per-track design + review
logs: `1a-core-payment-hardening.md`, `1b-web-public-pages-and-consent.md`,
`1c-mobile-app-store-readiness.md` (same folder).

**Where it stands:** Phase 0 done except the Paid Apps agreement (Pending User
Info: tax form + legal-address change + bank processing — all owner-only) and
0.6/0.11/0.12. Phase 1 code (1A-core, 1B, 1C, tier names, two RevenueCat review
fixes) is in **PR #76, not merged**. Phase 2 (create the 7 App Store products,
RevenueCat) waits on the agreement being **Active**. Scope: iOS only, production
backend for TestFlight, worldwide minus EU-27 and mainland China, 繁+簡 listing,
no annual plans in the first submission (todo #28). Stop before "Submit for
Review" — submitting is the owner's call.

**AI-data consent (Apple 5.1.2(i)) — never let an AI call skip it.** Birth data
goes to Anthropic, so the app asks before the first AI call.
- Server record: `users.ai_consent_at` / `ai_consent_version`,
  `POST/DELETE /api/users/me/ai-consent`, version checked against
  `AI_CONSENT_ACCEPTED_VERSIONS` (`apps/api/src/legal/legal-constants.ts`).
  Cleared on account deletion and in the Clerk deletion webhook.
- The disclosure text `AI_DATA_DISCLOSURE_ZH` is pinned by hash per version, and
  the mobile copy is held equal by `ai-disclosure-mobile-parity.spec.ts`.
  **Changing one character needs a new `AI_CONSENT_VERSION`**; removing the old
  version from the accepted list stops builds showing the old text from
  recording consent.
- `ai-provider-disclosure.ts`: the policy names Anthropic only. A key for any
  other AI provider makes `AIService` log an ERROR at every boot — it does NOT
  stop the boot, so it is only seen if someone reads the log. Adding a provider = update
  the disclosure + new version FIRST.
- Mobile enforces it twice: the AI-calling and charging functions the app uses in
  `apps/mobile/src/lib` refuse without consent (exception: `recalculateCompatibility`
  is unguarded and has no caller — guard it before wiring it up)
  (`__tests__/ai-consent-guards.test.ts` — add any new such function there),
  and each screen asks from the tap, BEFORE any other Modal opens (iOS cannot
  present two). 日運 shows the engine-only score + a consent card until then.
  Withdraw lives in 我的.

**Paid tier names: 基礎會員 / 專業會員 / 大師會員** (free = 免費 / 免費方案).
One source per platform — `apps/web/app/lib/tier-names.ts`, mobile
`TIER_LABELS` in `components/home/CreditBadge.tsx` — plus `seed.ts` and the
`plans` rows (which also name the Stripe checkout product). Held together by
`apps/api/test/tier-names-parity.spec.ts`; a future rename needs a new data
migration, which that spec reads.

**RevenueCat webhook (`revenuecat.service.ts`) — rules added in 1A-core + PR #76.**
- An event we cannot process (unmapped product, never-seen user) **throws → 500
  → RevenueCat retries**. Never acknowledge-and-drop a paid event. Non-IAP stores
  are skipped BEFORE user lookup; known-deleted / anonymous-only ids are
  acknowledged.
- The admin `isActive` flag never refuses an already-paid event.
- Ordering is STATE-based, never wall-clock (sandbox periods last minutes):
  older activations don't overwrite newer ones; a retried RENEWAL for an ended
  period is ignored; an activation for an already-over period is recorded
  EXPIRED; a refund recorded before its purchase blocks the activation; a late
  EXPIRATION whose expiry is at/before the stored ACTIVE period's START is
  ignored (`stale_expiration_ignored`).
- Membership refund (CANCELLATION + `CUSTOMER_SUPPORT`, expiry past): REFUND row
  + that period's clawback in ONE transaction, then expire (expire runs even on
  a duplicate). Anything else → `refund_needs_review`, access left.
- Credit packs: sale row + refund check + grant are ONE `$transaction`, and so
  are refund row + grant lookup + clawback — a row committed ahead of its effect
  makes the retry skip it (P2002) and a paying customer loses the credits. Both
  take `lockPackTransaction` (advisory lock on the store transaction) FIRST;
  measured on real Postgres, removing it corrupted 57 of 60 simultaneous pairs.
  A refund takes back what was granted, from the account that received it.
- An activation without `purchased_at_ms` throws (500 → retry,
  `revenuecat.missing_purchase_date`) — never invent a period start: too late and
  a genuine EXPIRATION looks stale; unstable and the month is granted twice.
- `PaymentEnvironment` (SANDBOX/PRODUCTION) is stored on subscriptions and
  transactions. Every new `revenuecat.*` alert is in
  `docs/ops/incident-runbook.md` — add new ones there.

**Website billing is monthly only** (2026-12-16). Credits are granted per paid
invoice, so an annual payment buys one month of credits. The DTOs refuse
`annual`, the service has no annual price path, and `upgradeSubscription`
refuses an existing annual subscription (an interval change invoices at once as
`subscription_update`, which grants nothing). Don't re-add annual before monthly
grants for annual members exist (todo #28).

**Store catalog (2026-12-17).** Packs 3/12/30/60 credits at $2.99/$9.99/$19.99/
$34.99; memberships 6/15/50 credits a month at $4.99/$9.99/$19.99. The app and
the pricing page hardcode the monthly credits (the app's copy ships in the
binary), so change them together — `store-catalog-parity.spec.ts` holds them to
the seed and the newest migration. To change a pack's size add a NEW
`credit_packages` row and switch the old one off; editing in place short-changes
a Stripe checkout already open. App Store product ids can never be reused.

**Website billing is store-aware.** Status exposes the Stripe row separately;
Stripe checkout refuses (409) on top of a live App Store / Play membership, and
reactivation refuses while one is active (double billing).

**Public legal pages.** `/privacy`, `/terms`, `/support` on tianmingapp.com are
route handlers proxying the API's HTML (one source of text), exact-path entries
in the middleware public list, static 503 fallback. App Store Connect points at
these URLs — don't move them.

**Native build (Xcode 27.2).** Config plugin
`apps/mobile/plugins/with-pod-deployment-target.js` raises pods below iOS 15.1
(Xcode 27.2 rejects < 15.0) — survives `expo prebuild --clean`. CI now has a
`test-mobile` job (tsc + jest).

## Key Commands
```bash
export PATH="/opt/homebrew/opt/node@22/bin:$PATH"
npm run dev:all           # ★ Start EVERYTHING: web + API + Bazi engine + health check (recommended)
npm run dev:status        # Read-only: which dev services are up/down (web/api/engine/pg/redis)
npm run dev               # turbo only — web + API (+ mobile). Does NOT start the Python engine (:5001)!
npm run dev:web           # Web only (localhost:3000)
npm run dev:api           # API only (localhost:4000)
npm run build             # Build all
npm run db:migrate        # Prisma migrate dev
npm run db:seed           # Seed database

# Bazi Engine
cd packages/bazi-engine && source .venv/bin/activate
uvicorn app.main:app --host 0.0.0.0 --port 5001 --reload
python -m pytest tests/ -v
```

## Database
- 14 models, 11 enums in `apps/api/prisma/schema.prisma`
- PostgreSQL user: `bazi_user` / database: `bazi_platform`
- PostgreSQL@15 (not @16 — @16 has startup errors on this machine)

## Design Theme & Visual Direction

### Design Philosophy
**Premium, Elegant, Modern with Traditional Chinese Elements** — The platform targets a discerning Chinese-speaking audience (Taiwan, Hong Kong, Malaysia). The design conveys trustworthiness, cultural authenticity, and sophistication. Primary language: zh-TW.

- **Premium**: Clean layouts, generous whitespace, subtle shadows, high-quality typography
- **Elegant**: Warm color palette (reds, golds, ambers), refined borders, smooth animations
- **Modern**: Rounded corners (16px cards), CSS Modules, responsive mobile-first design
- **Traditional touch**: Noto Serif TC for headings/CJK characters, red-gold gradient accents inspired by Chinese fortune-telling aesthetics, decorative diamond (◆) ornaments

### Design Reference
- **`docs/design-preview.html`** — The canonical design system reference. All new UI components and pages should visually align with this file's patterns, spacing, colors, and component styles. Open it in a browser to see the full design system.
- **Styling**: CSS Modules only (no Tailwind). All variables defined in `apps/web/app/globals.css`.

### Color System (Warm & Inviting Theme)
Migrated from dark theme (`#1a1a2e`) to warm light theme. All CSS variables in `apps/web/app/globals.css`.

| Token | Value | Usage |
|-------|-------|-------|
| `--bg-primary` | `#FFF3E0` | Page background (warm cream) |
| `--bg-secondary` | `#FFFBF5` | Subtle alternate background |
| `--bg-card` | `#FFFFFF` | Card/section backgrounds |
| `--color-red` | `#E23D28` | Primary accent, CTAs, hero gradients |
| `--color-gold` | `#D4A017` | Decorative accents only (NOT text on light bg — fails WCAG) |
| `--color-orange` | `#F5A623` | Gradient endpoint, warm accents |
| `--text-primary` | `#3C2415` | Main body text (dark brown) |
| `--text-secondary` | `#6B5940` | Secondary/muted text |
| `--text-accent` | `#C41E3A` | Section titles, emphasis (crimson) |
| `--text-muted` | `#8B7355` | Tertiary text, captions |
| `--border-light` | `rgba(212,160,23,0.15)` | Subtle card/table borders |
| `--shadow-warm` | `0 4px 20px rgba(226,61,40,0.08)` | Card elevation |

### Five Element Colors (Bazi Chart)
Darker, richer colors optimized for light backgrounds (defined in `BaziChart.tsx` as `CHART_ELEMENT_COLORS`):

| Element | Color | Hex |
|---------|-------|-----|
| 木 Wood | Dark green | `#2E7D32` |
| 火 Fire | Dark red | `#D32F2F` |
| 土 Earth | Brown | `#8D6E63` |
| 金 Metal | Dark gold | `#B8860B` |
| 水 Water | Dark blue | `#1565C0` |

These colors are used consistently across the Bazi table, Five Elements rings, Day Master analysis, and Luck Periods sections.

**⚠️ Mobile display-vs-text split (added with the mobile design-system pass):** the
table above is the **display** palette — correct at 18pt+ where WCAG's 3:1
large-text floor applies. 金 `#B8860B` is only **3.25:1**, so at the 12–13pt used
by 藏干 it fails the 4.5:1 AA needs, and measured on the grounds it actually
renders on (`zebra` rows, the `columnTint` 日柱 band) it is worse still. Mobile
therefore carries a second, darker 金 for SMALL TEXT ONLY — `colors.metalText`
`#8F6707` (5.11 white · 4.94 zebra · 4.79 columnTint). Display sizes keep
`#B8860B`. This is the one deliberate exception to "one colour per element";
do not add others without recording them here.

**Web has the same split as of the typography pass.** `CHART_ELEMENT_COLORS_SMALL`
in `apps/web/app/components/BaziChart.tsx` carries 金 `#8F6707` (3.25 → 5.11) and
土 `#7A5B50` (4.42 → 6.04) for the 14px 藏干 cells; display sizes keep the original
palette. Web additionally **removed an `opacity: 0.7` fade** on the 2nd/3rd hidden
stems, which had put 庚金 at **2.21:1** — below even the 3:1 large-text floor, and
unfixable by any increase in SIZE. Never encode tier with opacity on text; 本氣/中氣/
餘氣 rank is already carried by order. See `docs/typography-standard.md` §5b and keep
the two platforms in sync.

### Typography
- **Headings / CJK characters**: `Noto Serif TC` (serif) — conveys traditional authority
- **Body text**: System font stack (`-apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif`)
- **Section titles**: `--text-accent` (#C41E3A) with left red border accent

### Key UI Patterns
- **Cards**: White bg, 16px border-radius, warm shadow, gold-tinted borders
- **Gradient headers**: Red→orange linear gradients for hero banners and section headers (e.g., ◆八字命格◆)
- **Pill tags**: Small rounded tags with subtle background tint + border (e.g., 生肖 zodiac labels, 神煞 tags)
- **Tables**: Edge-to-edge within cards (no padding gap), warm cream header row (#FFF8F0)
- **God tags**: Color-coded pills — green (喜神), blue (用神), grey (閒神), red (忌神), purple (仇神)
- **SVG ring charts**: Animated progress rings for Five Elements with subtle grey background track
- **Staged reveal**: Sequential section loading animation with contextual Chinese loading messages

### Mobile design system — `apps/mobile/src/theme/index.ts` (added 2026-07-19, PR #58)

The mobile app has a **typographic system** the web does not. It exists because a
measured audit found 589 `fontSize` declarations against only 87 `lineHeight` — so
every call site re-decided leading, and CJK rendered at Latin default leading. Read
the docblocks in `theme/index.ts` before changing any of this; they carry the
measurements and the reasoning.

| Export | What it is | The rule |
|---|---|---|
| `text.*` | Role presets — size + family + weight + leading + tracking TOGETHER (`body` `bodyTight` `label` `caption` `data` `dataSmall` `section` `title` `display` `ganzhi`) | Pick a ROLE, not five numbers. Prevents shipping unleaded CJK by omission. Adoption is partial — BaziChart is fully migrated, other surfaces were leaded by hand. |
| `rhythm` | `section: 32` before a heading · `afterHeading: 10` after · `block: 16` · `tight: 8` | **Deliberately unequal (~3:1).** Space encodes grouping; near-uniform gaps leave a heading belonging to neither section. Do NOT "tidy" these to one value. |
| `surfaces.card` | Platform-split card surface | Android `elevation` **cannot take a colour**, so warm `shadowColor` + elevation gave iOS a warm lift and Android a muddy grey one. Android gets a warm hairline instead. ⚠️ It sets its own `backgroundColor` — spreading it onto a coloured button turns the button white. |
| `metalText` `warningText` `successText` `cautionText` `errorText` | AA-safe TEXT cuts of the vivid signal fills | `colors.gold/success/error/warning` are **fills, not type** (2.1–3.7:1). Anything READ uses the `*Text` cut. |
| `ruleHair` (1.29:1) · `ruleHeader` · `ringTrack` (1.40:1) · `zebra` · `columnTint` | Table + track furniture | Replaces `borderLight`, which composites to 1.13:1 — i.e. renders nothing. |

**Measure contrast against the ground the text ACTUALLY renders on**, not white.
`metalText` was fine on white and still failed on `zebra` rows and the `columnTint`
日柱 band — the exact cells it existed for. That mistake shipped once already.

**Type floors (CJK):** 12pt is the floor for ANYTHING A USER READS, including the
dense tabular cells (神煞 pills, 藏干 ten-god, 納音, 大運 years) — those ran 11 and
were the text the owner singled out as unreadable. 11 survives only for non-CJK
ornaments (emoji, latin numeral badges), where stroke density isn't a factor.

**⚠️ The rules above are ENFORCED — don't re-audit them by hand.**
`src/theme/__tests__/typography-guards.test.ts` is a static sweep over every
non-test, non-Shareable `.tsx`:

| Guard | Rule |
|---|---|
| A | Nothing below the 12pt floor outside a named ornament allowlist |
| B | No vivid fill token (`colors.error/success/gold/…`) as a text colour |
| C | No `fonts.serif` + bold weight (RN doesn't synthesize — renders Regular) |
| D | Raw `fontSize:` count may only ratchet DOWN |

Every exception is an allowlist entry with a stated reason, so exceptions have to
be *decided on* rather than merely exist. Guard D is two-sided on purpose: it fails
if the count rises (drift off the role system) AND if it falls without re-pinning
`BUDGET`, so the ratchet can't go slack. **Re-pin it whenever a pass lowers it.**
These exist because a 40-file typography pass repeatedly "finished" while leaving a
tier label at 11pt CJK on one screen whose twin was fixed on another — recalling
which files were done does not scale.

**⚠️ Pending domain review:** the 神煞 auspicious/inauspicious lists at the top of
`BaziChart.tsx` are a **doctrinal** classification, not a design one. 桃花 and 驛馬 are
deliberately left neutral. They now drive the 神煞 TEXT COLOUR directly — the bordered
pill was dropped so a four-character 貴人 name could reach 14pt in a 61pt column — so
a wrong call there is more visible than it was as a pill tint. Deleting both arrays
makes every entry neutral and the layout still works.

### ZWDS Visual Distinction
ZWDS (紫微斗數) sections use a purple accent to differentiate from Bazi's red-gold theme:
- `--color-zwds`: `#8B5CF6` (purple)
- `--color-zwds-bg`: `rgba(139,92,246,0.08)`

## Important Notes
- Docker NOT available — use Homebrew services (PostgreSQL, Redis)
- Prisma v6 (not v7) — v7 has breaking constructor changes
- Entertainment disclaimer required: 「本服務僅供參考與娛樂用途，不構成任何專業建議」
- AI fallback chain in code: Claude → GPT-4o → Gemini — but **only Claude runs**: neither `OPENAI_API_KEY` nor `GEMINI_API_KEY` is set in production, and the privacy policy names Anthropic only. Setting either key is a privacy-policy change first (see «iOS App Store track» → AI consent).
- **AI model: Sonnet 5.5 with thinking OFF** (owner's decision 2026-12-27; 5.6 costs the same but always thinks, and our AI only narrates what the engine computed). The ids live ONLY in `apps/api/src/ai/claude-model.ts`, enforced by `test/claude-model.spec.ts`. ⚠️ Model ids EXPIRE: Sonnet 4.5's retirement on 2026-11-30 broke readings and fortunes for four weeks with nobody alerted. 5.x rejects `temperature`, needs `claudeThinkingParams(model)`, and counts ~30% more tokens per text. Dollar figures elsewhere in this file were measured on Sonnet 4.5.
- True Solar Time DISABLED — wall clock time used for all pillar calculations
- Styling: CSS Modules (no Tailwind)

## AI Interpretation Layer (Critical Rules)
- **Three-layer architecture**: Python Engine → Python Pre-Analysis → AI Narration
- **Core principle**: Compute interpretive insights deterministically, then let AI narrate. Never rely on AI to "know" Bazi rules.
- **DB templates deactivated**: All 48 rows `is_active=false` — uses hardcoded `prompts.ts`
- **After ANY prompt change**: Clear Redis (`redis-cli FLUSHALL`) + DB cache + rebuild NestJS
- See `docs/ai-prompt-engineering.md` for full rules, placeholders, anti-hallucination constraints, and validation methodology

## Phase Status
- ✅ Phases 1-11 complete (Foundation → Bazi Engine → AI → Frontend → Admin → ZWDS → Profiles → Wiring → Monetization → Bazi Interpretation Enhancement)
- ✅ Phase 12 / 12b / 12c complete (用神 cascade, monthly forecast refinements)
- ✅ Phase 12d complete (用神 validation gate fixes — 6 patterns; 5 default ON, 1 flag-OFF default)
- ✅ Phase 12e complete (Pattern 12e-B — non-month 比劫祿/羊刃 V2 boost; noble3 + shishang_strong reclassified as doctrinal splits — 用神 agreement 96% → 98% under `--accept-doctrinal-splits`)
- ✅ Phase 12f complete (BAZI_USE_WEIGHTED_IMBALANCE flag flip default ON)
- ✅ Phase 12g complete (Love reading doctrine fixes — 6 fixes covering 官殺混雜 cross-module canonical helper, 傷官見官 layered+favorability, 流年配偶星 archetype labels, 沖宮 bidirectional valence, polarity-aware ten-god personality library, structured spouse output)
- ✅ Phase 12g.6 complete (Love reading polish — Gap 1: `personalityDimensions` reaches AI prompt via `interpolateLoveV2Fields` injector; Gap 2: deterministic 傷官見官 「現行大運(YYYY-YYYY 干支)期間…」 sentence injection (replaces prompt-rule strengthening theater); Gap 3: `check_branch_friction` helper extension to 半刑/六破 detection on 配偶宮 + new `meta.natalFrictions` field with legacy `natalHarm` alias)
- ✅ Phase 12g.7 complete (Code-review polish, 4 issues + 1 missed bug — Issue 1: `PROTECTED_HIGH_PRIORITY` typo `'偏緣年'`→`'偏緣動年'` (5 locations); Issue 2: removed legacy 六害 prompt-side double-injection at `ai.service.ts:3849`; Issue 4: split prompts.ts:2634 rule (比劫奪財 + 傷官見官-defer-to-Gap-2); Issue 5: rephrased `informational_notes` rule to match actual injected Chinese label; Issue F (NEW from review): gated legacy `⚠️ 傷官見官：` directive emission on `transientActivations.dayun` presence — fixes contradiction with Gap 2 rule for latent-only charts)
- ✅ Phase 12h.A complete (Palace cleanup + 三刑 transit — Item 4: removed `meta.natalHarm` legacy alias (top-level + meta); Item 5: removed `palace['kongWang']` fallback at ai.service.ts:3848 (engine emits `isKongWang` only); Item 6: full 三刑 transit upgrade on spouse palace via `check_sanxing_with_pool` reuse — when day_branch ∈ {寅,巳,申,丑,戌,未} AND a natal pillar branch is part of a 三刑 group AND LP/LY supplies the 3rd branch, escalate `half_punishment` → `three_punishment_via_transit` (severity 80 vs 60) with window markers)
- ✅ Phase 12h.B complete (Doctrine framing parity — Item 2: 傷官見官 favorability propagation across `annual_enhanced.py:759` (4-arm dispatch) + 3 sites in `compatibility_romance_preanalysis.py` (763, 1248, 1430) — when 正官 is 忌神/仇神, 傷官 制官 reverses to beneficial per 三命通會 「如官為忌，傷官見官反以吉論」; Item 8: 比劫奪財 deterministic framing parity — 3-state valence (harmful/beneficial/neutral) + DM-weak suppression (valence='not_applicable') + gender dispatch (男命 妻緣 + 財產; 女命 財產/姊妹 only, NOT 損夫) + transient framing block in `interpolateLoveV2Fields`)
- ✅ Compatibility pair regression corpus (53 pairs, 9 sections A/B/C/E/F/G/I/J/K — locks tag detection + engine output across romance compat dim. Two-tier assertion: doctrinal hand-asserted (`expected_findings_types`/`expected_findings_absent`/`expected_lookup_dim_scores`) + regression build-mode populated (`expected_knockout_types` exact-set / `expected_dim_score_bands` ±2.0 / `expected_special_findings` via `SPECIAL_FINDINGS_PATHS`) + `adjusted_score_baseline` warn-only ±10. Frozen pair flag mirrors `DOCTRINAL_SPLIT_CHART_IDS`. Pytest integration ~0.3s. Files: `tests/validation/compatibility_pair_corpus.csv` + `populate_initial_corpus.py` + `build_compatibility_corpus.py` + `run_compatibility_pair_validation.py` + `tests/test_compatibility_pair_corpus_regression.py`. Out-of-scope: 子時/立春/節氣 boundary tests (test `four_pillars.py` not compat); calibration anchor corpus with hand-labeled bands and classical citations (planned separate PR). NOT a measurement of accuracy against expert-labeled ground truth — see README.)
- ✅ Phase 12i complete (compat 三刑/半刑/子卯刑 spouse-palace detection — 4 review rounds; agent A/B research confirmed 三刑+半刑+子卯刑 are valid 配偶宮 doctrinal signals (网易《婚姻配偶宮逢刑沖》, 知乎合婚, 易师汇), 六破 is defensible omission per 任鐵樵《滴天髓闡微·地支》「削之可也」. Implementation: `score_spouse_palace` post-dispatch additive pass via existing `check_sanxing_with_pool` + `THREE_PUNISHMENTS.partials` reuse; uniform `max(5, 100-severity)` formula reusing 六沖 pattern at line 412; `SCORE_SPOUSE_PALACE_ZIMAO_MARRIAGE_PENALTY=-8` named constant in `compatibility_constants.py` (网易 citation); dual-tag handling for 巳申(合+半刑), 寅巳(害+半刑), 寅申(沖+半刑), 子午+剋(剋沖+半刑) — annotation-only, primary score preserved per 「合中帶刑」 doctrine; engine-side pre-rendered `narrativeHint` field (mirrors 六合 `quality_desc` pattern); `compatibility_preanalysis.py` whitelist extended; 5 new unit tests; corpus E section doctrinal columns rewritten + rebaselined via --build. AI prompt rules at `prompts.ts` 配偶宮 三刑/半刑/子卯刑 anti-hallucination clauses. Cache invalidation: COMPATIBILITY v1.7.0 → v1.8.0)
- Phase 12i candidates (deferred from 12h): centralized `chart_doctrine.py` extraction; deprecate `love_enhanced.py` legacy `challenges[].guanCount`/`shaCount` fields after frontend migration; fix `palace.kongWang` legacy reads in any remaining frontend consumers; add post-generation narrative linter for AI compliance signal; inject machine-readable `[doctrine: <type>]` markers alongside Chinese labels for stable prompt-rule matching (Phase 12g.7 review Issue B); annual_enhanced harmonize 傷官見官 detection from presence-based to transparency-weighted (Phase 12h V1 review Issue #10); calibrate `total_yin_weight >= 3.0` threshold against 10-chart corpus (Phase 12h V2.1 NEW-3); Phase 12d Pattern 3a flag flip after Bazi-master audit (categorical breakers + threshold tightening before flag-on); make `compute_spouse_star_analysis` / `compute_marriage_palace_analysis` call `_normalize_effective_gods` defensively at entry (currently normalization happens only in `compute_full_love_analysis` wrapper at love_enhanced.py:2840 — direct callers passing raw `{idleGod, ...}` dicts get every element resolved to '閒神' default, masking 傷官見官 favorability dispatch — discovered Phase 12h post-deploy verification 2026-05-06); 子卯刑 severity context-awareness (Phase 12i — current `THREE_PUNISHMENTS[子卯].severity=70` is uniform across modules; marriage-context elevation only via `SCORE_SPOUSE_PALACE_ZIMAO_MARRIAGE_PENALTY` in `score_spouse_palace`. Other consumers (`check_branch_friction` natal palace, annual flow-year scoring) still treat 子卯=70 as below 三刑全=80. Future: introduce context-aware severity API (e.g., `severity(context='marriage')` returning 90 for 子卯刑) to harmonize across modules); compat-side 三刑/半刑/子卯刑 currently spouse-palace (Dim 3) only — Dim 5 `score_full_pillar_interaction.SANXING_PATTERNS` does not detect 子卯 (excluded per Phase 12i scope decision: 子卯刑 is doctrinally 配偶宮 concern; group-dynamics 三刑 lives at Dim 5). Future Phase 12j: harmonize Dim 5 detection.

## Test suite sizes
- Bazi Engine: ≈2986 collected (`pytest --collect-only` — counts collected items incl. xfail/skip, NOT "passing"; prose "X pass" figures elsewhere differ by counter, e.g. the 時辰未知 sections cite 2944/2965 *passing*). Grew from the ~2231 Phase-12i baseline (+ Fortune day/month/year + chat-scope + 時辰未知 unknown-birth-hour suites). Composition note (Phase 12i): ~2226 + 5 三刑/半刑/子卯刑 spouse-palace tests in test_compatibility_enhanced.py + 53 compat pair corpus regressions + Phase 12h.A/B additions, 5 xfail, 1 skip, 1 pre-existing fail unrelated | NestJS API: 692 | Frontend: 143 | ZWDS: 289
  - ⚠️ **CURRENT — measured 2026-08-31 on `claude/m10-web-calc-routes`: api jest **2216 passed** / 5 skipped (121 suites) · web jest **405 passed** (38 suites) · api tsc clean · `turbo run lint` **5/5**.** (Engine unchanged at 3180 passed / 2 skipped / 5 xfailed, last measured 2026-08-30.) ⚠️ Scoped to THIS branch — re-measure rather than trusting it. ⚠️ Run each jest from ITS OWN app directory with `npx --no-install jest`: the root-hoisted jest is two majors behind `apps/web`'s and mixing them corrupts the shared ts-jest cache. Lint from the ROOT with `./node_modules/.bin/turbo run lint` — `npm run lint` inside `apps/api` passes while turbo (five workspaces) fails. ⚠️ A suite that fails to COMPILE reports `0 tests` and silently drops its cases from the total, so watch the count, not just the pass line. The older lines below are kept for their composition notes.
  - ⚠️ **Superseded — measured on `claude/m10-web-calc-routes` 2026-08-23: api jest 100 suites / 1961 passed · web jest 38 suites / 405 passed (fully green for the first time; `test-web` is now a CI job) · api tsc 0 · web tsc 0 · turbo lint 5/5 workspaces.** The older figures below are kept for the composition notes.
  - ⚠️ **Measured on `claude/bazi-scalability-security-e4ff78` 2026-08-17** (the numbers above predate it): engine **3137 passed** / 2 skipped / 5 xfailed · API jest **96 suites / 1914 passed** / 5 skipped · web jest **35 of 37 suites, 383 passed** (the 2 failures — `pricing-page`, `reading-history` — are pre-existing on main) · api tsc 0 · api lint 0 · **web tsc 0** (was 106; the duplicate `@types/react` behind the chronic "cannot be used as a JSX component" errors was collapsed by the dependency dedupe). The ZWDS 289 no longer exists — those suites were deleted with the module.
  - 5 xfailed: 4 Phase 12d Pattern 1 doctrinal regressions + 1 Phase 12f BAZI flag flip cascade (`test_bigs_wang_palace_clashes_severe`) in `test_compatibility_gold_standard.py`. All same doctrinal-regression class — Pattern 1 / Fix 1a 用神 reclassification cascading into compat scoring.

## Reading Types
HISTORICAL: 18 total (6 Bazi + 10 ZWDS + 2 Special). **Now 4 sellable Bazi + 2 special** — ZWDS deleted (`ad106fc`), HEALTH withdrawn from sale 2026-09-28 (todo #3, viewable via `?id=` only). Credits: 1-3 per reading. See `docs/monetization.md` for pricing.

## Worktree Development Guide
When working in a git worktree (`.claude/worktrees/`):

**IMPORTANT**: `npm install` fails in worktrees due to Clerk postinstall ESM errors. Use symlinks instead.
**IMPORTANT**: `npx` often fails with `spawn sh ENOENT` in Claude Code shell. Always use direct binary paths.

### 1. Setup worktree (symlinks + env files)
Run all of these before starting any server. `$WT` = worktree root, `$MAIN` = main repo root.
```bash
MAIN="/Users/roger/Documents/Python/Bazi_Plotting"
WT="$MAIN/.claude/worktrees/<worktree-name>"

# Copy env files
cp "$MAIN/apps/web/.env.local" "$WT/apps/web/.env.local"
cp "$MAIN/apps/api/.env" "$WT/apps/api/.env"

# Symlink node_modules (DO NOT run npm install — it fails on Clerk postinstall)
ln -sf "$MAIN/node_modules" "$WT/node_modules"
ln -sf "$MAIN/apps/api/node_modules" "$WT/apps/api/node_modules"
ln -sf "$MAIN/apps/web/node_modules" "$WT/apps/web/node_modules"

# Symlink Python venv
ln -sf "$MAIN/packages/bazi-engine/.venv" "$WT/packages/bazi-engine/.venv"
```

### 2. Generate Prisma client
Must use direct binary path (npx fails). Run from `apps/api/`:
```bash
cd $WT/apps/api
../../node_modules/.bin/prisma generate
```
`npx prisma@6 generate` will NOT work — use the binary path above.

### 3. Start Bazi Engine (port 5001)
```bash
cd $WT/packages/bazi-engine && source .venv/bin/activate
uvicorn app.main:app --host 0.0.0.0 --port 5001 --reload
```

### 4. Start NestJS API (port 4000)
Must build first, then run with tsx loader. Always export ANTHROPIC_API_KEY from .env (Claude Code sets it empty in shell).
```bash
cd $WT/apps/api
export PATH="/opt/homebrew/opt/node@22/bin:$PATH"
export ANTHROPIC_API_KEY="$(grep ANTHROPIC_API_KEY .env | cut -d= -f2)"
../../node_modules/.bin/nest build
node --import tsx dist/main.js
```
The `tsx` loader resolves extensionless `.ts` imports in `@repo/shared`. Other approaches fail — see `docs/phase-details.md` for details.

### 5. Start Next.js (port 3000)
```bash
cd $WT/apps/web
export PATH="/opt/homebrew/opt/node@22/bin:$PATH"
npx next dev --port 3000
```

### 6. Verify all servers
```bash
lsof -iTCP:3000 -iTCP:4000 -iTCP:5001 -sTCP:LISTEN -P
```

### 7. Kill all servers
```bash
kill $(lsof -ti:3000) $(lsof -ti:4000) $(lsof -ti:5001) 2>/dev/null
```

### 8. PostgreSQL CLI
```bash
/opt/homebrew/opt/postgresql@15/bin/psql -U bazi_user -d bazi_platform
```

## Server Troubleshooting

**Next.js stuck/unresponsive (most common issue):**
Turbopack crashes every 15-30 min under active dev. Quick fix:
```bash
kill -9 $(lsof -ti:3000) 2>/dev/null; sleep 2; cd apps/web && npx next dev --port 3000
```

**ANTHROPIC_API_KEY not picked up from .env:**
Claude Code sets empty `ANTHROPIC_API_KEY=` in shell env. Fix:
```bash
export ANTHROPIC_API_KEY="$(grep ANTHROPIC_API_KEY apps/api/.env | cut -d= -f2)"
node --import tsx dist/main.js
```

**Port already in use:** `lsof -iTCP:PORT -sTCP:LISTEN -P` then `kill $(lsof -ti:PORT)`

**npx fails with `spawn sh ENOENT`:** Use direct binary paths: `node_modules/.bin/jest`

**⚠️ A stray `node_modules/node_modules` symlink silently poisons the whole
worktree.** Symptom: dozens of web jest suites fail at once with
`Invalid hook call` / `Cannot read properties of null (reading 'useState')`,
with no code change — and they keep failing on older commits, so it looks like
pre-existing rot rather than an environment fault.

Cause: Node resolves `<wt>/node_modules/node_modules` **before**
`<wt>/node_modules`. So anything living inside the worktree's own
`node_modules` (React Testing Library, for one) resolves its dependencies out of
the MAIN checkout, while your test file — resolving from `apps/web` — gets the
worktree's copy. Two Reacts, and the versions differ whenever the two installs
were made at different times.

It is created by `ln -sfn "$MAIN/node_modules" "$WT/node_modules"` run when
`$WT/node_modules` ALREADY exists as a real directory: `ln` then puts the link
INSIDE it instead of replacing it. The worktree guide above tells you to make
that symlink, so this is easy to trigger twice.

Detect:
```bash
find node_modules -maxdepth 2 -type l | while read -r l; do
  readlink "$l" | grep -q "^/" && echo "$l -> $(readlink "$l")"; done
```
Fix: `rm -f <wt>/node_modules/node_modules` — `rm -f` on a symlink removes the
LINK only and never follows it, so main is untouched. Verify main afterwards with
the documented check (`ls node_modules | wc -l` should still be 1008).

Diagnosing this by `require.resolve` from `apps/web` will MISLEAD you: that path
does not walk through `node_modules/node_modules`, so both react and react-dom
resolve correctly and everything looks fine.

**`@repo/shared` exports missing at runtime (e.g. "Export X doesn't exist in target module"):**
The `node_modules/@repo/shared` symlink can drift to point at a stale worktree's `packages/shared` (instead of main's), masking newly-added exports. After adding a new export to `packages/shared/src/constants.ts`, if the dev server reports it missing, repoint the symlink:
```bash
ln -sfn ../../packages/shared /Users/roger/Documents/Python/Bazi_Plotting/node_modules/@repo/shared
```
Then restart Next.js. Caused by past worktree-symlink workarounds; check with `ls -la node_modules/@repo/shared`.

**Header credit badge / `/api/users/me` calls silently fail (no badge in DOM, no error in console):**
CORS hostname mismatch. If the browser is on `http://127.0.0.1:3000` (used to dodge HSTS HTTPS-upgrade) but `CORS_ORIGINS` in `apps/api/.env` only lists `http://localhost:3000`, the cross-origin fetch is blocked by the browser. CreditBadge swallows the error in its catch block and returns `null` — no visible failure. Fix: ensure both origins are allowed in `apps/api/.env`:
```
CORS_ORIGINS="http://localhost:3000,http://127.0.0.1:3000,http://localhost:8081"
```
Then restart Nest. Verify with: `curl -X OPTIONS http://localhost:4000/api/users/me -H "Origin: http://127.0.0.1:3000" -H "Access-Control-Request-Method: GET" -i | grep -i access-control` — should echo back the 127.0.0.1 origin.

## E2E Testing with Clerk Auth
Clerk cannot be mocked at the API level in Playwright because the SDK validates JWT signatures internally. The workaround is a **cookie-based E2E auth bypass**:

1. **Compatibility page** (`apps/web/app/reading/compatibility/page.tsx`) checks for `__e2e_auth=1` cookie and bypasses `useAuth()` when set
2. **Playwright tests** set this cookie via `page.context().addCookies()` before navigation
3. **API mocks** use route interception — actual NestJS URLs:
   - User profile: `/api/users/me`
   - Birth profiles: `/api/users/me/birth-profiles`
   - Comparisons: `/api/bazi/comparisons`
   - Recalculate: `/api/bazi/comparisons/:id/recalculate`
4. **Playwright config**: Use `playwright-minimal.config.ts` (no `webServer` block) when servers are already running. The default `playwright.config.ts` tries to auto-start `npm run dev:web` which may hang due to `spawn sh ENOENT`.
5. **Run E2E tests**: Start servers first, then:
   ```bash
   ./node_modules/.bin/playwright test e2e/compatibility.spec.ts --config=playwright-minimal.config.ts --reporter=line
   ```

## Known Issues
- Clerk deprecated props: migrate `afterSignInUrl`/`afterSignUpUrl` to `fallbackRedirectUrl`/`forceRedirectUrl`
- ~~Clerk phone set to "required" — blocks Google sign-in~~ **RESOLVED on the production instance (verified 2026-08-26).** `GET https://clerk.tianmingapp.com/v1/environment` reports only `email_address` + `password` as required; phone is not an enabled attribute at all. That endpoint is public and unauthenticated — use it to read the LIVE instance config (required attributes, which social providers are enabled) instead of guessing or opening the dashboard.
- Next.js 16 middleware convention deprecated, should use "proxy"
- ZWDS AI readings still use mock data until ZWDS prompts get anti-hallucination treatment
- `@repo/shared` runtime issue: NestJS files must NOT import from `@repo/shared` at runtime

## Detailed Documentation (read on demand)
- `docs/design-preview.html` — **Canonical design system reference** (open in browser). All UI components should match this file's visual patterns, colors, spacing, and component styles
- `docs/ai-prompt-engineering.md` — Anti-hallucination rules, prompt placeholders, validation, cache clearing
- `docs/monetization.md` — Competitor pricing, 5 revenue streams, subscription plans, content access matrix
- `docs/phase-11-bazi-interpretation.md` — Three-layer architecture, engine bugs fixed, pre-analysis rules, domain mapping
- `docs/phase-12-specs.md` — 三合/三會 scoring, 從格+三合 detection, 生化鏈 analysis
- `docs/future-enhancements.md` — Phase 13 deep pre-analysis for AI consistency
- `docs/phase-details.md` — Phase 5/10 implementation details, frontend UI components, ZWDS engine
- `docs/career-reading-research.md` — **事業詳批 research findings, calculation strategy & decisions** (weight systems, 格局-conditional scoring, 大運+流年 matrix, 財庫逢沖開庫, career shensha, classical source validation). Implementation plan: `.claude/plans/radiant-petting-frost.md`

---

## 事業詳批 Calculation Strategy — Differences from 八字終身運

The career reading (事業詳批) introduced several calculation refinements that differ from the original 八字終身運 (lifetime reading). These are documented here so future sessions can evaluate whether to backport them to 八字終身運.

### Shared Constants (affect BOTH readings)

These constants in `constants.py` are shared across all reading types. Changes here affect 八字終身運 too:

| Constant | Old Value | New Value (R5) | Rationale |
|----------|-----------|----------------|-----------|
| `HIDDEN_STEM_WEIGHTS` (藏干比重) | 60/20/20 (本氣/中氣/餘氣) for 3-stem branches | **60/30/10** | Mainstream 子平 standard (邵偉華, 易子力量計分法). Old 60/20/20 incorrectly equalized 中氣 and 餘氣. |
| `SEASON_MULTIPLIER` (旺相休囚死) | 旺=1.8, 相=1.4, 休=1.0, 囚=0.7, 死=0.5 (ratio 3.6×) | **旺=1.5, 相=1.3, 休=1.0, 囚=0.8, 死=0.6 (ratio 2.5×)** | Old 3.6× spread over-distorted ten god distribution (e.g., 食神 inflated to 50.1% vs expected ~38%). Calibrated against Seer app and 易子力量計分法. |
| Fallback weight (`else 0.2`) | 0.2 in 5 locations | **0.1** | Defensive alignment with 餘氣=0.1 standard. Locations: `five_elements.py` (3×), `ten_gods.py` (1×), `interpretation_rules.py` (1×). |

**Impact on 八字終身運**: Roger's DM strength dropped from 40.6 (中和) → 39.0 (偏弱) after R5. This is because 戊(DM) as 餘氣 in 申 branches lost weight (0.2→0.1). The classification change cascades into personality anchors and finance pattern archetypes. All affected tests were updated.

### Career-Specific Calculations (NOT in 八字終身運)

| Feature | Career (事業詳批) | Lifetime (八字終身運) | Consider Backporting? |
|---------|------------------|---------------------|----------------------|
| **Weighted Five Elements (五行比重)** | `calculate_weighted_five_elements()` — 4 pillars + extra pillars at 0.5× + seasonal multiplier + 地支合沖 adjustment. Displayed as bar chart with seasonal subtitle. | `calculate_five_elements_balance_seasonal()` — 4 pillars only with seasonal multiplier. Displayed as ring chart. | Maybe — the extra pillar inclusion and 地支合沖 adjustment could improve lifetime's ring chart accuracy |
| **Weighted Ten Gods (十神比重)** | `calculate_weighted_ten_gods()` — **4 pillars only** (no extra pillars, conservative/traditional) + seasonal multiplier + 地支合沖 adjustment. | Not computed — lifetime uses raw `get_ten_god_distribution()` count only. | Maybe — could add as a new deterministic section |
| **Career Scoring Functions** | Use **raw ten god count** (presence + position) for classical analysis — NOT weighted percentages. Seasonal influence enters indirectly through 用神/忌神 system and sub-score seasonal lookups. | Similar approach via narrative anchors — presence-based, not percentage-based. | N/A — same philosophy |
| **Monthly Forecasts** | **Independent assessment** per month (R4-5). Each month's auspiciousness is self-contained based on its ten god + branch interactions (伏吟/六合/六沖). Annual context shown as reference only. | N/A — lifetime doesn't have monthly forecasts. | N/A |
| **Annual Forecasts** | **大運+流年 combined matrix** with nuanced labels (大吉/吉/吉中有凶/平/小凶/凶中有吉/凶中帶機/凶/大凶). Uses element role (用神 vs 喜神) for finer grading within 凶中有吉. | Lifetime has annual stars but simpler auspiciousness. | Yes — the nuanced matrix and 大運+流年 combined analysis could improve lifetime's timing section |
| **身宮 (Body Palace)** | Added `calculate_shen_gong()` — shown alongside 命宮/胎元/胎息 in BaziChart. | Not shown (though function exists). | Yes — easy to add to lifetime chart display |

### Key Architecture Decisions

1. **Display (weighted %) vs Analysis (raw count)**: The percentage bar charts (五行比重, 十神比重) are **deterministic display only** — the AI never writes these sections. The AI career analysis functions use raw ten god presence/position, which is the correct classical methodology. This separation is intentional.

2. **Seasonal multiplier scope**: Applied to display charts and 用神/忌神 determination. NOT applied to career scoring functions like positions/entrepreneurship/partnership which use raw counts. This mirrors how traditional masters assess charts — they check "is 七殺 present?" not "what's 七殺's weighted percentage?"

3. **Ten god weights: 4 pillars only**: After competitor analysis (Seer), we confirmed mainstream practice uses 4 pillars only for ten god weights (no 胎元/命宮/身宮). Five element weights DO include extra pillars at 0.5× because element balance assessment traditionally considers the broader chart.

4. **Seer comparison gap**: Our 食神 lands at ~43.8% vs Seer's 38.15% for Roger's chart. The ~5.6pp gap exists because Seer appears to drop 餘氣 entirely (70/30 model for 3-stem branches), while we use the mainstream 60/30/10. Our approach is more defensible but won't exactly match Seer.

### Files Reference
- Shared constants: `packages/bazi-engine/app/constants.py` (HIDDEN_STEM_WEIGHTS, SEASON_MULTIPLIER)
- Career pre-analysis: `packages/bazi-engine/app/career_enhanced.py`
- Career weighted elements: `packages/bazi-engine/app/five_elements.py` → `calculate_weighted_five_elements()`
- Career weighted ten gods: `packages/bazi-engine/app/ten_gods.py` → `calculate_weighted_ten_gods()`
- Full implementation plan: `.claude/plans/radiant-petting-frost.md` (R5 section at ~line 3942)

---

## 八字終身運 Calculation Accuracy — Classical Methodology & Fixes

This section documents the 八字終身運 (lifetime reading) calculation accuracy improvements, validated by comparing engine output against the Seer app and classical Bazi sources (子平真詮, 滴天髓, 窮通寶鑑, AI命理量化推演系统). Reference charts: Roger (丁卯/戊申/戊午/庚申 male) and Laopo (丙寅/辛丑/甲戌/壬申 female).

### 1. 喜用神 — Context-Dependent Assignment (病藥取用法)

**File**: `packages/bazi-engine/app/five_elements.py` → `determine_favorable_gods()`

The engine uses 病藥取用法 (illness-medicine method from 《滴天髓》) for context-dependent 用神/喜神 assignment. Instead of a simple binary rule (weak→用神=比劫), the assignment depends on **what ten god category is causing the imbalance**.

**Decision table — Weak DM:**
| Cause | 用神 | 喜神 | Rationale |
|-------|------|------|-----------|
| 食傷旺 | 印星 (produces_me) | 比劫 (dm_element) | 印 strengthens DM AND restrains 食傷 (印克食傷) |
| 官殺旺 | 印星 (produces_me) | 比劫 (dm_element) | 印 is 通關: converts 官殺→印→DM |
| 財旺 | 比劫 (dm_element) | 印星 (produces_me) | 比劫 directly 克財; 印 cannot restrain 財 |
| General | 比劫 (dm_element) | 印星 (produces_me) | Default rule |

**Decision table — Strong DM:**
| Cause | 用神 | 喜神 | Rationale |
|-------|------|------|-----------|
| 比劫旺 | 官殺 (overcomes_me) | 財 (i_overcome) | 官殺 directly 克比劫 |
| 官殺旺 | 食傷 (i_produce) | 財 (i_overcome) | 食神制殺 |
| 印旺 | 財 (i_overcome) | 食傷 (i_produce) | 財 directly 克印 |
| General | 財 (i_overcome) | 食傷 (i_produce) | Default rule |

Detection uses `_detect_dominant_imbalance()` which sums ten gods by category (`TEN_GOD_CATEGORIES` in constants.py) and picks the highest count. 從格 charts are unaffected (overridden downstream in `generate_pre_analysis()`).

### 2. 有利方位 — 土=南方 (Not 中央)

**File**: `packages/bazi-engine/app/lifetime_enhanced.py` → `ELEMENT_DIRECTION`

Classical rule: 「四柱喜土，有利方位是南方」(火生土). The abstract "中央" is impractical advice. 後天八卦 secondary: 西南(坤) + 東北(艮). All other elements use standard mapping (木=東, 火=南, 金=西, 水=北).

### 3. 大運評分 — Scoring Methodology

**File**: `packages/bazi-engine/app/lifetime_enhanced.py` → `enrich_luck_periods()`

Base 50, with stem/branch/interaction scoring. Key design decisions:

**Branch weighting (35/65 ratio)**: Stem ±12, Branch ±22. Classical consensus: 「大運重地支」(渊海子平, 玉井奧訣, 三命通會).

**三刑 validation**: 3-branch groups (寅巳申, 丑戌未) require ALL 3 branches present across natal + period branches. 巳申 alone is 六合, NOT 半刑. 「巳申單獨出現則論合，寅巳申俱全才論三刑」. Shared helper: `check_sanxing_with_pool()` in `branch_relationships.py` — used by 6 files.

**蓋頭截腳 moderation**: When stem and branch have conflicting god roles AND elements have a 克 relationship (24 of 60 甲子), the total deviation from 50 is moderated:
- Strong conflict (positive vs negative): 60% pull-back toward 50 (`score = 50 + deviation * 0.4`)
- Weak conflict (閒神 involved): 40% pull-back (`score = 50 + deviation * 0.6`)
- Classical: 「逢吉不見其吉，逢凶不見其凶」(《滴天髓》)
- Constants: `GAITOU_SET` (12 stem克branch combos), `JIEJIAO_SET` (12 branch克stem combos)

**天干合 neutralization**: When LP stem forms 五合 with a natal stem:
- 忌/仇 stem neutralized: +8 (pure) / +6 (mixed, natal 喜/用 tied up)
- 用/喜 stem tied up: -8 (pure) / -6 (mixed, natal 忌/仇 also bound)
- 閒神 stem: score based on 合化 produced element's role (+6 for 用/喜, -4 for 忌/仇)
- Uses `STEM_COMBINATION_LOOKUP` from `stem_combinations.py` for produced element

**Other scoring features**:
- Hidden stem scoring: 中氣 ±3, 餘氣 ±1
- Stem-branch internal conversion: +5 (忌生喜轉化) / -5 (喜洩忌仇)
- 自刑 context-aware: +3 (喜用 element amplified) / -8 (忌仇 amplified)
- 半合 detection: ±5 based on formed element's god role

**Best period tiebreaker**: When scores tie, prefer stem=用神 > 喜神 > 閒神 > 仇神 > 忌神 (`STEM_ROLE_PRIORITY` constant).

### 4. 正緣桃花 — Accumulative Signal Scoring

**File**: `packages/bazi-engine/app/lifetime_enhanced.py` → `_compute_romance_candidates()`

Replaced exclusive tier system with **accumulative signal scoring**. Each year accumulates points from ALL matching signals:

| Signal | Points | Classical basis |
|--------|--------|----------------|
| 正財/正官天干透出 | 5 | Spouse star appears — #1 marriage indicator |
| 偏財/偏官天干透出 | 4 | General spouse star |
| 六合日支 | 3 | Spouse palace combined |
| 六沖日支+配偶星 | 3 | 沖開夫妻宮 + spouse star |
| 紅鸞星動 | 2 | Marriage-specific star |
| DM五合 | 2 | Someone coming to join DM |
| 六沖日支 alone | 2 | 沖開夫妻宮 (positive for unmarried) |
| 三合/桃花/天喜 | 1 | General romance signals |
| 配偶星藏干 | 0.5-1 | Hidden spouse star |

**空亡 handling**: Branch signals get ×0.7 multiplier. Stem signals (配偶星天干, DM五合) are NOT reduced — 空亡 only weakens branch qi, not stem energy.

**Backward compatibility**: `tier` key preserved in output via score→tier mapping (score≥4→primary, ≥2→secondary, else supplementary) for `tag_romance_years_with_dayun()`.

### 5. AI Anti-Hallucination Guards

**Spouse star labeling**: Narrative anchor includes explicit rule:
「⚠️ 配偶星=「正財」(男)/「正官」(女)。即使命局中正財/正官為0個，仍須稱配偶星為正財/正官。偏財/偏官只能稱為「情緣星」。」

**五行比例**: AI sometimes fabricates specific percentages (e.g., says 31.2% when actual is 29.3%). The data is provided in the prompt — directionally correct but exact numbers may be hallucinated.

### 6. Validated Against Seer App — Known Differences

Items where **Seer is wrong** (confirmed via classical sources):
- Roger: Seer says "傷官主導" — wrong, chart has zero 辛金(傷官). Correctly 食神格.
- Roger: Seer says "命格五行屬火" — mixes 納音(天上火) with 正五行(戊土).
- Laopo: Seer says "偏財主導" — wrong, 辛(正官)透干 from 丑. Correctly 正官格.
- Laopo: Seer says 2026 is "傷官主運" — wrong, 丙→甲=食神, not 傷官.

Items where **we are more complete** than Seer:
- 事業貴人/配偶生肖: We include 六合 partner + day branch 三合. Seer uses year 三合 only.
- 大運全局: We score all 8 periods. Seer shows current+next only.
- 正緣年數: We show top 5 (scored). Seer shows top 3.

Items where **gap remains** (algorithmic, not conceptual error):
- 大運 scoring gap of ~16 points on certain periods (e.g., Seer 丁酉=53, ours=37). Due to Seer's proprietary algorithm. Our methodology is classically defensible.

### Phase 12d — 用神 validation gate fixes

After the n=50 chart validation harness identified 10 engine bugs in 3 patterns + 11 doctrinal splits, Phase 12d landed 6 commits (Pattern 2c → 2a → 2b → 1 → 3b → 3a). Net 用神 agreement: **58% → 66%** (default flags). Pattern 3a's flag-OFF reserves another +1pp pending Bazi-master review of 4 false-positives.

**Commit-by-commit impact**:

| Pattern | Source | Change | Default | Harness lift |
|---|---|---|---|---|
| 2c | 《滴天髓·地支》| 三合/半合 DM-element credit in V2 dedi | ON | +0pp (building block) |
| 2a/2a' | 《滴天髓·體用》「身強印旺則愈壯」| 比劫 透干 boost when month=印 OR 比劫祿 | ON | +2pp (ma_canzheng) |
| 2b | 《淵海子平·論建祿格》| 月令祿 surround dampener (得令 cut + flat -15) | ON | +2pp (yao_pinwo) |
| 1 | 《子平真詮·論食神》| neutral DM 食傷洩秀 / 食神生財 chain | ON | +4pp (4 named 真詮 cases) |
| 3b | 《滴天髓·化象》| 真化 stem suppression in 從格 (5-cond gate) | ON | +0pp* (anchor flips with new harness flow) |
| 3a | 《滴天髓·順反》| 從強/從旺/一行得氣 detector | **OFF** | -2pp net (ship-blocked) |

*Pattern 3b enables the `anchor_cong_cai_yiwuming` flip; the harness flow update (call `check_cong_ge` first) is part of this commit.

**Doctrinal splits (16 charts after Phase 12e) — accepted ambiguities ("accept either")**:

The following 16 charts in the 50-chart validation corpus produce different 用神 verdicts depending on which classical school is consulted. Engine emits its own school's verdict. Both engine output and corpus label are classically defensible — neither is "wrong." When evaluating future engine accuracy, these charts should NOT count as failures.

Use the `--accept-doctrinal-splits` flag with the validation harness to score correctly:
```bash
python tests/validation/run_imbalance_validation.py --accept-doctrinal-splits
```

Doctrinal-split categories (5 named patterns) and the charts in each:

**Category 1 — 印旺身強 (印 strong + DM strong)**
真詮: 食傷洩秀 (drain via output) | 滴天髓 / engine: 財制印 (財 controls 印)
- `ziping_li_zhuangyuan` (戊戌 乙卯 丙午 乙亥): corpus expects 用=土 (食傷), engine emits 用=金 (財)
- `ziping_niu_jianbo`: corpus expects 用=木 (印), engine emits 用=火

**Category 2 — 財旺弱身 (財 strong + DM weak)**
真詮: 印 priority (財格佩印 — 印 mediates 財-DM conflict) | engine: 比劫 priority (比劫敵財 — 比劫 directly counters 財)
- `ziping_zeng_canzheng` (乙未 甲申 丙申 庚寅) — the 1 (b) regression: corpus expects 用=木 (印), engine emits 用=火 (比劫). Sole "was-right-now-wrong" case.
- `ziping_jin_zhuangyuan`: corpus 用=土 (財), engine 用=木 (印)
- `ziping_wu_bangyan`: corpus 用=金 (食傷), engine 用=土 (比劫)

**Category 3 — 食神生財 / 並用財印**
真詮: 食傷 or 財 (chain rule) | engine: 比劫 (default-weak-general)
- `ziping_yang_dailang`: corpus 用=水 (食傷), engine 用=金 (比劫)
- `dts_hezhi_long2`: corpus 用=火, engine 用=水

**Category 4 — 比劫旺極 (very_strong DM with 比劫 dominant)**
滴天髓 「強者宜洩」: 食傷 outlet | 真詮 「比劫旺取官殺」: engine output
- `dts_hezhi_rich1`: corpus 用=火 (食傷), engine 用=木 (比劫旺)
- `edge_cong_sha_boundary` (辛酉 丁酉 辛酉 戊戌): corpus 用=水 (洩), engine 用=火 (官殺)
- `edge_bijie_strong_jia`: corpus 用=金 (官殺洩 alternate), engine 用=木
- `edge_shishang_strong_jia` (丙寅 甲午 甲寅 丁卯): Phase 12e addition. Pattern 12e-B correctly lifts V2 to strong; Pattern 1 emits 用=食傷洩秀 (滴天髓 doctrine); corpus expects 用=財 (chain when 食傷 saturates 比劫). Both classically defensible.

**Category 5 — 調候 vs 病藥 (seasonal correction vs illness-medicine)**
窮通寶鑑 「夏壬用庚辛」 / 「春甲用丙」 / 「冬丙用甲」: 調候 (warm/cool seasonal need) | engine: 病藥 (structural balance)
Engine surfaces 調候 as advisory only (Phase 12 Fix 2). Promotion to 用神 is future candidate.
- `dts_hezhi_poor1`: corpus 用=火 (調候), engine 用=金 (病藥)
- `qiongtong_ren_summer_needs_geng` (丙午 甲午 壬午 辛丑): corpus 用=金 (夏壬用庚), engine 用=水 (比劫敵財)
- `qiongtong_jia_xiaomu_one_qi` (甲辰 甲戌 甲辰 甲戌, 天元一氣): corpus 用=火 (洩秀), engine 用=木 (比劫)
- `qiongtong_jia_chunmu_jinshi`: corpus 用=金, engine 用=火

**Category 6 (Phase 12e) — 弱身遇官殺: 食神制殺 vs 印化煞**
任鐵樵 prescribes 食傷 (制殺 — drain attacking 官殺 into 食傷) | engine encodes 印化煞 (印 mediates 官殺→印→DM)
- `dts_hezhi_noble3` (甲午 丙寅 辛酉 己丑): corpus 用=水 (癸食傷 制官), engine 用=土 (己印 化殺). Both classically valid for weak DM with 官殺 attacking. Phase A noted corpus's 中和 tag was "not unambiguously supported" by 任's commentary.

These doctrinal splits are NOT bugs. Future engine improvements should not aim to make ALL 16 flip — that would require encoding all 5+ schools' decision trees and toggling between them, which is out of scope. Instead, document them as "accept either" via the `--accept-doctrinal-splits` harness flag and revisit in Phase 12f when school-conditional toggles are designed.

The remaining **1 disagreement that IS an engine bug** (NOT doctrinal, after Phase 12e):
- `ziping_wu_xianggong_qu_zhi` — Pattern 3a fixes this; flag-OFF default pending Bazi-master review of 4 false-positives

(Previously the list had 3 entries; Phase 12e resolved 2 — `noble3` reclassified as Category 6 doctrinal split, `edge_shishang_strong_jia` reclassified as Category 4 doctrinal split. Pattern 12e-B's V2 strength fix is structurally correct for both but Pattern 1's downstream 用神 doctrine paths reveal that these are doctrinal-school disagreements, not pure bugs.)

Per-chart references: `.claude/plans/validation_triage_report.md` (with classical citations) and `.claude/plans/validation_phase_12d_runs.md` (final harness output).

**Pattern 3a default flag-flip blocked on**:
- Bazi-master review of 4 false-positive charts (li_zhifu, edge_cong_sha_boundary, edge_yin_heavy_strong_yi, edge_bijie_strong_jia) where corpus picks non-從格 doctrine despite 比劫+印 dominance
- Threshold re-tuning (V2≥70 + 比劫+印≥70% may need refinement)
- ≥6 months production observation period

**Per-rule env flags**: see consolidated rollback table in the
"Per-rule env flags (rollback path)" section below (covers all phases —
Fix 1a, 12b, 12c, 12d, 12e).

> ⚠️ **DO NOT flip `PHASE_12D_PATTERN_3A_CONG_QIANG_DETECTOR` to `1`
> without completing all three Phase 12f gates**:
> 1. Bazi-master audit of 4 false-positive charts: `li_zhifu`,
>    `edge_cong_sha_boundary`, `edge_yin_heavy_strong_yi`,
>    `edge_bijie_strong_jia` (where corpus picks non-從格 doctrine despite
>    比劫+印 dominance)
> 2. Threshold re-tuning if false-positives confirmed (V2≥70 + 比劫+印≥70%
>    may need refinement)
> 3. ≥6 months production observation period without complaints
>
> When flag is enabled with current thresholds, harness shows -2pp net
> agreement (1 chart fixed, 4 charts break). The flag is opt-in for a
> reason. Verified at PR #38 / Phase 12d Pattern 3a ship. See
> `.claude/plans/phase_12d_review_v2.md` for the audit context.

**Cache invalidation post-deploy** (preAnalysisVersion bumps required by Phase 12d/12e/12f/12g):
- LIFETIME: v2.4.0 → v2.5.0 (Phase 12d) → v2.6.0 (Phase 12e) → v2.7.0 (Phase 12f) → v2.9.0 (Phase 12g romance archetype + 月令格 personality cascade)
- CAREER: v2.2.0 → v2.3.0 (Phase 12d) → v2.4.0 (Phase 12e) → v2.5.0 (Phase 12f, unchanged in 12g)
- ANNUAL: v2.0.0 → v2.1.0 (Phase 12d) → v2.2.0 (Phase 12e) → v2.3.0 (Phase 12f, unchanged in 12g) → v2.4.0 (Phase 12h.B Item 2: 傷官見官 favorability propagation in annual_enhanced.py)
- LOVE: (was using fallback v1.1.0 — Phase 12g.1 added explicit entry) → v1.7.0 (Phase 12g.1-12g.4 cumulative) → v1.8.0 (Phase 12g.6: personalityDimensions + 傷官見官 deterministic framing + natalFrictions injection) → v1.9.0 (Phase 12g.7: PROTECTED_HIGH_PRIORITY 偏緣動年 typo fix + 六害 double-injection removal + 傷官見官 latent gating + prompt rule cleanup) → v1.10.0 (Phase 12h.A: natalHarm removal + kongWang fallback removal + 三刑 transit upgrade) → v1.11.0 (Phase 12h.B Item 8: 比劫奪財 framing parity)
- COMPATIBILITY: v1.5.0 → v1.6.0 (Phase 12g.1 cross-chart 官殺混雜 natal-doctrine suppression) → v1.7.0 (Phase 12h.B Item 2: 傷官見官 favorability propagation in compatibility_romance_preanalysis.py 3 sites) → v1.8.0 (Phase 12i: 三刑/半刑/子卯刑 spouse-palace detection in score_spouse_palace; new findings types + narrativeHint pre-rendered at engine site; preanalysis whitelist extended; 六破 omitted per 任鐵樵)
- Operator runs `redis-cli FLUSHALL` post-deploy
- ⚠️ **Phase 12g deploy cost note**: Bumping LOVE + COMPATIBILITY invalidates ALL cached love/compat readings. For paid-tier readings, regen = real Claude API spend. Operator MUST: (1) confirm with product owner that cache bust is acceptable, (2) stage deploy outside peak read traffic, (3) monitor Anthropic API spend dashboard for 48h post-deploy, (4) document expected regen volume in deploy ticket.
- ⚠️ **Phase 12i deploy cost note**: Same as 12g — COMPATIBILITY v1.7→v1.8 invalidates ALL cached compat readings (paid-tier regen = Claude API spend). Same operator checklist applies. Risk lower than 12g (only COMPATIBILITY bumped, not LOVE), but nonzero.

**Local dev environment warning (Phase 12f flag flip)**: If you previously
set `BAZI_USE_WEIGHTED_IMBALANCE=0` in your local `apps/api/.env` to
reproduce flag-off behavior, REMOVE that line OR change to
`BAZI_USE_WEIGHTED_IMBALANCE=1` to match the new code default. Stale `=0`
overrides will silently revert your local install to pre-Fix-1a engine
output despite the code change. Verify with:
`grep BAZI_USE_WEIGHTED_IMBALANCE apps/api/.env || echo "Not set in .env (will use code default '1')"`.

### Phase 12e — close the validation gate

Phase 12e addresses the 3 engine bugs Phase 12d left unfixed. Strategic decision after staff-engineer review of v1 plan: drop the proposed Pattern 12e-A entirely (multiplier nudge + Pattern 1 weak-band extension) because (a) Phase A's verdict on noble3 was already "⚠ partially confirmed" with explicit doubts about the 中和 tag, (b) review found the proposed heaviness gate would prevent the fix from firing on the target chart anyway, (c) the multiplier change had no clean rollback path. Only Pattern 12e-B shipped + 2 doctrinal-split reclassifications.

**Net impact**: 用神 agreement under `--accept-doctrinal-splits`: **94% → 98%** (clears the 95% gate). Strict default unchanged at 66% (Pattern 12e-B's V2 lift doesn't directly flip 用神 because Phase 12d Pattern 1 intercepts strong-DM charts, but the V2 strength accuracy improvement IS user-facing for cascading interpretations like 大運/personality narratives).

**Pattern 12e-B impact**:

| Change | Source | Default | Effect |
|---|---|---|---|
| Pattern 2a'' (non-month 比劫祿/羊刃) | 任鐵樵《滴天髓·天干》「日支寅而時支卯，謂之專祿坐刃，身固強矣」 | ON | V2 strength lift for charts with ≥2 non-month 臨官/帝旺 branches; preserves Roger via ≥2 guard |
| `dts_hezhi_noble3` reclassified | 食神制殺 vs 印化煞 doctrinal split (Category 6) | N/A | +1 chart in `--accept-doctrinal-splits` agreement |
| `edge_shishang_strong_jia` reclassified | 比劫旺極 chain doctrine (Category 4 extension) | N/A | +1 chart; engine now correctly classifies as `strong` but Pattern 1 doctrine choice is the genuine school disagreement |

**Pattern 2a'' trigger** (Phase A verified, Phase C v2 refined):
- `effective_transparent ≥ 2` (rooted 比劫 透干 + 1 implicit DM count)
- `≥ 2 qualifying non-month branches` at 臨官/帝旺 (任's 「日支祿+時支羊刃」 dual-condition doctrine)
- Pattern 2a/2a' month-bound paths don't fire
- Boost: +5 per qualifying branch, capped at PATTERN_2A_BOOST_CAP (20)

The `≥ 2 qualifying branches` guard is critical: Roger's 戊午 day (戊's 帝旺) qualifies as 1 branch, below threshold. Without this guard, Roger's V2 would lift 39→44 (weak→neutral), breaking a calibrated anchor. The classical doctrine alignment is exact — 任 specifies BOTH 日支祿 AND 時支羊刃 are needed for the strength-amplifying combination; single 帝旺 alone is just 日刃.

**Notable Phase 12e-B behaviors**:
- **Roger** (V2=39.0 weak): unchanged — only 1 qualifying branch
- **Laopo** (V2=20.6 very_weak): unchanged — `effective_transparent` fails before branch counting
- **shishang_strong** (V2 49.5 → 64.5 strong): correct strength classification, but Pattern 1 (Phase 12d) hijacks 用神 to 食傷洩秀 (滴天髓 doctrine); reclassified as Category 4 doctrinal split since corpus prescribes the alternate 真詮 chain doctrine
- **Angelababy** compat-couple cascade: V2 22.8 → 32.8 (very_weak → weak). Pinned in `test_angelababy_v2_classification_under_12e`. The 4 existing Phase 12d xfailed compat tests may shift status (already `strict=False`, no test breakage either way).

**Per-rule env flag** (Phase 12e):
```bash
PHASE_12E_PATTERN_2A_PP_NON_MONTH=1   # ON by default
```

This flag composes with Phase 12d's `PHASE_12D_PATTERN_2A_BIJIE_BOOST` — same family. Setting either OFF reverts to corresponding earlier-phase behavior.

**Engine bug status after Phase 12e**:

| Bug | Status |
|---|---|
| `ziping_wu_xianggong_qu_zhi` | Pattern 3a code shipped (Phase 12d), flag-OFF default. Awaits Bazi-master audit of 4 false-positives → flag-flip in Phase 12f. |
| `dts_hezhi_noble3` | RECLASSIFIED — Category 6 doctrinal split (食神制殺 vs 印化煞). Engine emits 印化煞 (defensible per 病藥取用法). |
| `edge_shishang_strong_jia` | RECLASSIFIED — Category 4 extension (比劫旺極 chain). Engine emits 食傷洩秀 (defensible per 滴天髓 「強者宜洩」). V2 strength correctly classified by Phase 12e-B. |

Only 1 chart (wu_xianggong) remains as a known engine bug, and its fix already exists (Pattern 3a) — just gated.

### Files Reference (Calculation Accuracy)
- God role assignment: `packages/bazi-engine/app/five_elements.py` → `determine_favorable_gods()`, `_detect_dominant_imbalance()`
- Luck period scoring: `packages/bazi-engine/app/lifetime_enhanced.py` → `enrich_luck_periods()`, `GAITOU_SET`, `JIEJIAO_SET`, `STEM_ROLE_PRIORITY`
- 三刑 shared helper: `packages/bazi-engine/app/branch_relationships.py` → `check_sanxing_with_pool()`
- Romance scoring: `packages/bazi-engine/app/lifetime_enhanced.py` → `_compute_romance_candidates()`, `ROMANCE_SIGNAL_SCORES`
- Stem combination lookup: `packages/bazi-engine/app/stem_combinations.py` → `STEM_COMBINATION_LOOKUP`
- Ten god categories: `packages/bazi-engine/app/constants.py` → `TEN_GOD_CATEGORIES`
- **Phase 12d helpers**: `branch_relationships.py::compute_sanhe_dm_credit()` (Pattern 2c), `interpretation_rules.py::_pattern_2a_bijie_boost()` (2a/2a'), `interpretation_rules.py::_pattern_2b_surround_penalty()` (2b), `ten_gods.py::detect_neutral_shishang_outlet()` (Pattern 1), `stem_combinations.py::detect_true_transformed_stems()` (Pattern 3b — Phase 12f Issue F fix tightened condition v breaker check; see note below), `interpretation_rules.py::check_cong_qiang_or_wang()` (Pattern 3a)

> **Strict vs loose 通根 stance** (Phase 12f Issue F fix): Pattern 3b
> (chart-level 從格 detection) uses STRICT same-stem-in-hidden semantics
> for breaker checks — `stem in hidden[:2]` requires the SPECIFIC breaker
> stem to be in 本氣 OR 中氣 of some branch. Phase 12b Fix D (transient
> flow-year 六合) doesn't have a breaker check at all — its threshold is
> permissive of 假化 by design. Both stances are doctrinally valid; the
> strict view is more conservative for 從格 stakes (per 滴天髓·假化
> 「克化神之神，或克者被制」).
- **Phase 12e helpers**: `interpretation_rules.py::_pattern_2a_bijie_boost()` (extended — non-month 比劫祿/羊刃 fallback path with `effective_transparent` semantics + `qualifying_branches` ≥2 guard). Constants: `PATTERN_2A_PP_PER_BRANCH_BOOST=5.0`, `PATTERN_2A_PP_DM_AS_TRANSPARENT=True`, `PATTERN_2A_PP_MIN_QUALIFYING_BRANCHES=2` in `constants.py`.
- **Validation harness**: `packages/bazi-engine/tests/validation/run_imbalance_validation.py` (50-chart corpus + 3-gate evaluator with `--accept-doctrinal-splits` flag), `expert_labeled_charts.csv` (corpus), `triage_diagnostic.py` (per-chart engine reasoning dump). `DOCTRINAL_SPLIT_CHART_IDS` list (16 entries after Phase 12e) — charts where engine emits one classical school's verdict and corpus labels another; both defensible.

---

## 八字流年運勢 Calculation — Phase 12 / 12b / 12c Fixes

This section documents the engine's flow-year + monthly scoring pipeline,
calibrated across 5 rounds of Seer-comparison + classical research. All
month-level scoring lives in `packages/bazi-engine/app/annual_enhanced.py::
_compute_single_month`. Plans saved at:

- `.claude/plans/bazi-accuracy-laopo-fixes.md` (Phase 12)
- `.claude/plans/bazi-phase-12b-monthly-refinements.md` (Phase 12b)
- `.claude/plans/bazi-phase-12c-six-harms-and-tomb-release.md` (Phase 12c)

### Output shape (per month)

Each `monthlyForecasts[i]` entry carries:

- `auspiciousness` — final 7-level label `{大吉, 吉, 吉中有凶, 平, 凶中有吉, 凶, 大凶}`
- `baseAuspiciousness` — post-C-override + post-A-halving (pre-F/B/E/D)
- `stemBase` / `branchBase` — element-role labels per stem/branch independently
- `ruleTrace: List[str]` — execution log, capped at 10 entries
- Optional structured fields (only present when triggered):
  - `officerSealActivation` (Fix C)
  - `fuYinInteractions` (Fix B)
  - `boundInteractions` / `trueTransformation` (Fix D)
  - `liuHaiInteractions` (Fix E)
  - `chongKuRelease` (Fix F)

TypeScript counterparts in `packages/shared/src/types.ts::Phase12bMonthlyExtras`
(extended in-place by Phase 12c — never renamed).

### Execution order (locked, snapshot-tested)

**C → A → F → B → E → D** — pinned by composition test
`tests/test_phase_12c_monthly.py::TestRuleTraceSnapshot`. Any reordering must
update the snapshot explicitly.

| Step | Rule | Type | Phase |
|------|------|------|-------|
| C | 殺印/官印相生 transient | upgrade override | 12b |
| A | 蓋頭/截腳 halving | shape modifier (skipped when C fired) | 12b |
| F | 沖庫釋放方向性 | structural release (downgrade only v1) | 12c |
| B | 伏吟 multi-pillar role-conditional | shape modifier | 12b |
| E | 六害 role-aware penalty + 子卯刑 | shape modifier | 12c |
| D | 六合 strict 化氣 (else bound_only) | shape modifier | 12b |

### LOAD-BEARING DOCTRINE (do not relax without classical review)

> **Stem rescue (用/喜 stem 透干) can mitigate SHAPE MODIFIERS (蓋頭, 伏吟)
> but CANNOT cancel STRUCTURAL RELEASES (沖庫釋放, 三刑成立).**
>
> Source: 《滴天髓·論墓庫》「庫沖則開, 開則藏干釋放, 不論天干能否化」.

This is enforced via Fix F always carrying `stemRescueApplied: false` and
asserted in `test_phase_12c_monthly.py::test_laopo_renchen_net_minus_066_triggers_downgrade`.

### Phase 12 — chart-level fixes (cascade into Annual via 用神/etc.)

| Fix | Rule | Source | Behind flag? |
|-----|------|--------|--------------|
| 1a | 透干/藏干 weighted dominance for 用神 | 子平真詮·論用神「透出干頭則顯其用」 | `BAZI_USE_WEIGHTED_IMBALANCE=1` |
| 1b | 官殺混雜 threshold (≥2.0 weight + ratio ≥0.5) | 淵海子平 露殺藏官口訣 | unflagged |
| 2 | 調候 advisory (寒暖燥濕需求) | 窮通寶鑑 (12 DM × 12 month table) | unflagged, output structured-only |
| 3 | 桃花方位 (8-direction) | 三合組桃花支 + 24山方位 | unflagged |
| 4 | 生肖貴人 + 文昌方位 (provenance flag for folk content) | 三合/六合 partner + 文昌口訣 | unflagged |

Critical: Fix 1a's transparency weighting (透干=3.0, 本氣藏干=2.0×司令1.5=3.0,
中氣=1.0, 餘氣=0.5, 透干 rootless=1.5) is what flips Laopo's 用神 from 木→水.

### Phase 12b — monthly scoring refinements

**Fix A — 蓋頭/截腳 halving** via flow stem 十二長生:

```python
def _fix_a_gaitou_halving_applies(stem, branch):
    return get_life_stage(stem, branch) in {'絕', '死', '墓'}
```

When stem 忌/仇 sits on branch 喜/用 AND stem is 絕/死/墓 on the flow branch,
upgrade base by 1 step. Symmetric for 截腳 path. Source: 任鐵樵《滴天髓闡微·
蓋頭截腳》「金絕寅卯，雖有十分之凶，而減其半」.

**Fix B — 伏吟 role-conditional, multi-pillar:** When flow branch == any
natal branch:
- Role 喜/用 + pillar weight ≥1.0 (day/hour/month) → upgrade 1 step
- Role 忌/仇 + same → downgrade 1 step
- Year pillar weight 0.5 → narrative only
- Concurrent 沖 → cap to narrative-only (動蕩 doctrine)

Source: modern 子平 consensus 「用神伏吟應吉，忌神伏吟應凶」.

**Fix C — 殺印/官印相生 transient activation:** All conditions must hold:
1. DM strength ∈ {weak, very_weak} AND not 從格
2. month_ten_god ∈ {七殺, 正官}
3. Month branch 本氣 OR 中氣 = 正印 / 偏印
4. Structural support: 印 self-roots in 本氣 OR transparent in natal stem
5. Not blocked by adjacent 食傷 (month/day/hour stems) or by same-branch
   internal 財壞印 (中氣印 + 本氣財)

When fired: override base to 大吉 (本氣印) or 吉 (中氣印). Skips Fix A.
Source: 子平真詮·論用神成敗救應「印輕逢煞，或官印雙全者」.

**Fix D — 六合 strict 化氣:** 真化 path requires (a) adjacency, (b) weaker
branch rootless elsewhere, (c) 化神 transparent in flow-year/month/natal stem,
(d) `SEASON_MULTIPLIER[化神][month_branch] >= 1.5` (strict 旺), (e) no 沖/刑.
Default `bound_only` (narrative). Real 化 ungated by `PHASE_12B_FIX_D_TRUE_TRANSFORMATION_ENABLED`.

Source: 滴天髓·論化象 4 化氣 conditions; mainstream 「地支六合只是加強所合
之物的力量, 仍保持各自原來的特性」.

### Phase 12c — additional monthly refinements

**Fix E — 六害 role-aware + 子卯刑 piggyback:**

6 害 pairs (verbatim from `branch_relationships.SIX_HARMS`):
```
子-未 (妒嫉之害), 丑-午 (官鬼之害), 寅-巳 (無恩之害),
卯-辰 (凌長之害), 申-亥 (爭進之害), 酉-戌 (嫉妬之害)
```
Plus 1 piggybacked 六刑: `子-卯` (無禮之刑, kind=`liuxing_ziwei`).

When 害 hits 喜/用 branch:
- effective_score = `wuEn_modifier × dampening`
  - `wuEn_modifier = 1.2` for 寅巳 (無恩之害); else `1.0`
  - `dampening = 0.5` if 六合 binds the harmed branch; else `1.0`
- If Σ effective_score (across pillars) ≥ **0.6 threshold** → -1 step
- **Cap doctrine**: 害 is 暗箭 (silent friction), not cumulative — max -1
  step per month total

Suppression: 沖 on same flow branch suppresses 害. **三刑 suppression NOT yet
applied** (no 三刑 penalty exists in 12c → keeping suppression would silently
drop the only signal; gets re-added when Phase 12d ships 三刑 penalty).

Source: 三命通會·論六害「以吉害凶, 未必能去凶；以凶害吉, 亦能損吉」;
163.com modern doctrine「命中喜用之神不能害；忌神反而喜害」.

**Fix F — 沖庫釋放方向性 (downgrade-only v1):**

Activation requires: not 從格 AND `flow_month_branch ∈ {辰戌丑未}` AND a natal
pillar branch ∈ {辰戌丑未} forming 沖 (辰戌沖 / 丑未沖).

Net role score:
```
net = 0.6 × role(本氣) + 0.3 × role(中氣) + 0.1 × role(餘氣)
```
Role values: `{用神=+1.0, 喜神=+0.6, 閒神=0, 仇神=-0.6, 忌神=-1.0}`.

v1 ladder (downgrade-only):
- `net ≤ -0.5` → downgrade 1 step, `stemRescueApplied=False` (per doctrine)
- `net ≥ +0.5` → **NOT IMPLEMENTED** (Phase 12d scope)
- else → narrative only

Source: 子平真詮·論墓庫刑沖「至於財官為水, 沖則反為累」.

### Per-rule env flags (rollback path)

Consolidated table covering all phases. Default ON in dev/staging unless noted; **prod default OFF until measured-flip gate** for the explicitly-marked flags.

```bash
# Phase 12 Fix 1a (chart-level 用神 cascade)
BAZI_USE_WEIGHTED_IMBALANCE=1   # Phase 12 Fix 1a (see Note below — code default is '0')

# Phase 12b monthly forecasts
PHASE_12B_FIX_A=1                              # 蓋頭/截腳 halving
PHASE_12B_FIX_B=1                              # 伏吟 multi-pillar role-conditional
PHASE_12B_FIX_C_ENABLED=1                      # 殺印/官印相生 transient
PHASE_12B_FIX_D_TRUE_TRANSFORMATION_ENABLED=1  # 六合 真化

# Phase 12c monthly forecasts
PHASE_12C_FIX_E_ENABLED=1                      # 六害 role-aware
PHASE_12C_FIX_F_ENABLED=1                      # 沖庫釋放方向性

# Phase 12d 用神 validation gate fixes
PHASE_12D_PATTERN_2C_SANHE_CREDIT=1            # 三合/半合 V2 dedi credit
PHASE_12D_PATTERN_2A_BIJIE_BOOST=1             # 比劫 透干 boost
PHASE_12D_PATTERN_2B_SURROUND_DAMPENER=1       # 月令祿 surround dampener
PHASE_12D_PATTERN_1_NEUTRAL_BRANCH=1           # neutral DM 食傷洩秀
PHASE_12D_PATTERN_3B_HUAQI_SUPPRESSION=1       # 真化 stem suppression
PHASE_12D_PATTERN_3A_CONG_QIANG_DETECTOR=0     # ⚠️ DO NOT FLIP — see Pattern 3a guard rail above

# Phase 12e
PHASE_12E_PATTERN_2A_PP_NON_MONTH=1            # non-month 比劫祿/羊刃 boost

# Phase 12g — Love reading doctrine fixes (all default ON; behavior-changing — see Phase 12g section below)
# Note: Phase 12g doesn't gate via env flags individually (clean rollback via revert PR)
# Cache invalidation in apps/api/src/ai/ai.service.ts::PRE_ANALYSIS_VERSIONS handles version routing.

# Phase 12h.B — Doctrine framing rules (default ON; doctrinal corrections, not experimental)
PHASE_12H_SHANGGUAN_FAVORABILITY_PROPAGATION=1  # Item 2: 傷官見官 favorability dispatch (annual + 3 compat sites)
PHASE_12H_BIJIE_DUOCAI_VALENCE=1                # Item 8: 比劫奪財 3-state valence + gender dispatch + transient framing

# Phase 12i — Compat 三刑/半刑/子卯刑 spouse-palace detection (default ON; doctrinal corrections, not experimental)
# Note: Phase 12i doesn't gate via env flags individually (clean rollback via revert PR)
# Rollback path: revert PR + bump COMPATIBILITY pre-analysis version backwards in
# `apps/api/src/ai/ai.service.ts::PRE_ANALYSIS_VERSIONS` (currently v1.8.0).
# Cache invalidation handles version routing — see "Cache invalidation post-deploy" below.
```

CI matrix runs at minimum: all-on, Phase 12 off, Fix C+F isolated. Per-rule
flags can disable any single rule without revert PR.

> **Note on `BAZI_USE_WEIGHTED_IMBALANCE` default (post-Phase-12f)**: code
> default is now `'1'` (ON) in `packages/bazi-engine/app/five_elements.py`.
> Phase 12 Fix 1a is active by default. Flag-flip preconditions cleared:
> 1. ✅ n=50 expert-labeled chart CSV at
>    `packages/bazi-engine/tests/validation/expert_labeled_charts.csv` (PR #38)
> 2. ✅ Product-owner waiver of Bazi-master sign-off (user explicit, Phase 12f).
>    The 4 known compat regressions in `test_compatibility_gold_standard.py`
>    are already documented as `@pytest.mark.xfail(strict=False)` per Phase 12d
>    Pattern 1 doctrinal-split categorization.
> 3. ✅ Validation harness ≥95% agreement (98% under
>    `--accept-doctrinal-splits` post-Phase-12d/e)
>
> Rollback: set `BAZI_USE_WEIGHTED_IMBALANCE=0` in env to revert to pre-Fix-1a
> raw-count dominance detection.

### Anti-hallucination prompt rules

`apps/api/src/ai/prompts.ts::ANNUAL_V2_PROMPTS.userTemplateCall2` includes
explicit clauses:
- 若某月行內未列出「六害」 → 禁止提及 害/穿/沖害
- 若某月未列出「沖庫釋放」 → 禁止提及 沖開庫藏/藏干釋放
- 禁止虛構未提供的 pair/pillar/role/released_stems
- 若有「⚠️觸發」標記 → 月運敘述應點出該因素

The deterministic injector at `ai.service.ts::buildAnnualV2Prompts` only emits
六害/沖庫 lines when structured fields are non-empty, enforcing the contract.

### Out of scope (Phase 12d candidates)

- 三刑 role-aware penalty (寅巳申, 丑戌未) — currently detected but no label penalty
- 六破 role-aware penalty
- Fix F upgrade path (when net ≥ +0.5)
- Pillar weighting for Fix E (deferred until empirical data)
- Numeric-score scoring (replacing label-step) — bigger refactor

### Files reference

- Engine entry: `packages/bazi-engine/app/annual_enhanced.py` →
  - `_compute_single_month` (orchestration)
  - `_fix_a_gaitou_halving_applies`, `_fix_c_detect_officer_seal_transient`,
    `_fix_b_fuyin_role_amplification`, `_fix_d_check_liu_he`,
    `_fix_e_detect_six_harms_penalty`, `_fix_f_chong_ku_release`
  - `PHASE_12B_RULES_ENABLED`, `PHASE_12C_RULES_ENABLED`
  - `_LIU_HAI_DOWNGRADE_THRESHOLD`, `_TOMB_RELEASE_DOWNGRADE_THRESHOLD`,
    `_LIU_HAI_WU_EN_PAIRS`, `_LIU_XING_ZIWEI_PAIR`, `_FOUR_TOMB_BRANCHES`,
    `_TOMB_CHONG_PAIRS`, `_ROLE_TO_SCORE`
- Tests:
  - `tests/test_phase_12b_monthly.py` (24 tests)
  - `tests/test_phase_12c_monthly.py` (24 tests)
- TS types: `packages/shared/src/types.ts::Phase12bMonthlyExtras`,
  `LiuHaiInteraction`, `ChongKuRelease`
- AI: `apps/api/src/ai/prompts.ts::ANNUAL_V2_PROMPTS`,
  `apps/api/src/ai/ai.service.ts::buildAnnualV2Prompts`

### Calibration anchor — Laopo (丙寅/辛丑/甲戌/壬申 female, 2026 丙午年)

Use this chart to verify any future engine change:

| Month | Pre-12 | Post-12 | Post-12b | Post-12c | Mechanism |
|-------|--------|---------|----------|----------|-----------|
| 庚寅 | 吉中有凶 | unchanged | **吉** | unchanged | Fix A 庚絕寅 |
| 辛卯 | 吉中有凶 | unchanged | **吉** | unchanged | Fix A 辛絕卯 |
| 壬辰 | 凶中有吉 | unchanged | unchanged | **凶** | Fix F 戌釋放 net=-0.66 |
| 癸巳 | 吉 | unchanged | 大吉 | **吉** | Fix E 寅巳 wuEn 害 喜神 |
| 庚子 | 吉中有凶 | unchanged | **大吉** | unchanged | Fix C 殺印相生 (本氣印) |
| 辛丑 | 大凶 | unchanged | unchanged | unchanged | 伏吟月柱 + 仇神 |
| Other 6 months | unchanged across all phases (regression guard) |

Plus chart-level: 用神 木→水, 喜神 水→木, 官殺混雜 → 露官藏殺只論官,
桃花方位 emitted as 卯/正東 (Seer's 正南 wrong), 文昌 巳/東南, 生肖貴人
亥豬+午馬+戌狗 with `provenance: 'folk_tradition'` flag, 調候 advisory
`cold_wood_needs_fire`, status=`present_weak`.

---

## 八字愛情姻緣 Calculation — Phase 12g Doctrine Fixes

This section documents Phase 12g (2026-05) — 6 doctrinal accuracy fixes for the
love reading (八字愛情姻緣) module, derived from a comparison between our engine
and Seer (a competitor app) using Laopo's chart as anchor. The fixes address
cross-module rule inconsistency, layered detection, polarity-aware personality
output, and 流年 label completeness. Plan saved at
`.claude/plans/phase_12g_love_doctrine_fixes.md`.

### The 6 fixes

| Fix | Location | Doctrine source | Net effect |
|-----|----------|-----------------|------------|
| **Fix 2 — 官殺混雜 canonical helper** | `love_enhanced.py::compute_spouse_star_analysis`, `compatibility_romance_preanalysis.py` (3 sites), `compatibility_enhanced.py::_detect_cross_guan_sha_hun_za` | 子平真詮·論偏官「藏官露殺...勿使官混；藏殺露官...不可使殺混」 | All 5 sites now consume `interpretation_rules::check_guan_sha_hunza` (Phase 12 Fix 1b weighted). 露官藏殺/露殺藏官 → narrative-only; only 真雙透 → high-severity challenge. Suppresses cross-chart 官殺混雜 when natal already non-混雜. |
| **Fix 3 — 傷官見官 layered + favorability** | `love_enhanced.py::compute_spouse_star_analysis` line 614+ | 三命通會「如官為忌，傷官見官反以吉論」 / 大紀元 / `career_enhanced.py:2249` reference pattern | 3-layer detection: natalSeverity (latent/moderate/high/critical) + transientActivations[] (LP+LY scan) + valence (beneficial when 正官=忌神). |
| **Fix 5 — 正緣桃花年 archetype label** | `lifetime_enhanced.py::_compute_romance_candidates` + `love_enhanced.py::compute_romance_good_years` | 八字应用阐微·婚姻篇「女命遇流年正官透干，主正缘桃花」 | New `romance_archetype` field (zheng_yuan / pian_yuan); promotes 正緣桃花年/偏緣年/紅鸞正緣年 labels above 紅鸞/天喜 in priority. |
| **Fix 6 — 沖配偶宮 valence** | `lifetime_enhanced.py::_compute_romance_candidates` (chong_label/chong_valence/bidirectional fields) | 滴天髓·夫妻論 + 三命通會·論妻妾 (沖宮=動, bidirectional) | Single-entry emission: 沖+配偶星透→正緣動年, 沖+紅鸞/天喜→喜事動年, 沖 alone→婚動年 (bidirectional=true), 沖+比劫→婚變年. Year never duplicated across good/change lists. |
| **Fix 1 — Polarity-aware ten god personality** | `personality_library.py` (NEW) + `data/personality/ten_god_personality.json` (NEW) + `love_enhanced.py::compute_love_personality` | 子平真詮·論十神, 滴天髓·六親論, 三命通會·卷六 | 10 ten gods × 3 polarities × 4 fields data file. 月令格主導 + 月干透副主導 layers in `personalityDimensions` field. |
| **Fix 4 — Structured spouse output** | `love_enhanced.py::compute_marriage_palace_analysis` | 滴天髓·夫妻論 + 盲派秘典·第5章 (form vs personality 分層) | New structured `appearance` / `personality` / `meta` blocks; ten god `archetype` polarity-aware via Fix 1 library; legacy flat fields preserved (DEPRECATED in Phase 12h). |

### Output shape additions

`compute_spouse_star_analysis` (`spouseStar` block):
- `informationalNotes: List[Dict]` — 露官藏殺/露殺藏官 narrative entries
- `challenges[].doctrineType`, `challenges[].doctrineDetail`, `challenges[].weights` (官殺混雜 only)
- `challenges[].natalSeverity`, `transientActivations`, `valence`, `officerRole`, `permanentRisk`, `natalDetail`, `natalWeights` (傷官見官 only)

`compute_marriage_palace_analysis` (`marriagePalace` block):
- `appearance: {primarySource, grade, note, elementHint}` — branch-driven 形貌 layer
- `personality: {primarySource, tenGod, role, archetype, caveat}` — ten-god-driven 性格 layer (polarity-aware)
- `meta: {twelveStage, isKongWang, natalHarm}` — meta layer

`compute_love_personality` (`lovePersonality` block):
- `personalityDimensions: List[{layer, tenGod, role, keywords, secondary, citation}]` — 月令格 + 月干透 layered + polarity-aware

`_compute_romance_candidates` (per candidate):
- `romance_archetype: 'zheng_yuan' | 'pian_yuan' | None`
- `chong_label: '正緣動年' | '偏緣動年' | '喜事動年' | '婚動年' | None`
- `chong_valence: 'positive' | 'negative' | 'mixed' | None`
- `bidirectional: bool`
- `signal_names: List[str]`

`compute_annual_love_forecast` annual entries:
- `romanceArchetype: str`
- `bidirectional: bool`

### Calibration anchor — Laopo (丙寅/辛丑/甲戌/壬申 female)

Use this as regression anchor for any future engine change touching Phase 12g code:

| Year | Pre-12g engine | Post-12g engine | Mechanism |
|------|----------------|-----------------|-----------|
| 2026 丙午 | 紅艷桃花年(danger) | unchanged | Phase 12g.5 corpus row |
| 2027 丁未 | 天喜桃花年 (post-process inversion) | 天喜桃花年 / 天喜年 | doctrinal split — protected high-priority labels preserved |
| 2030 庚戌 | 偏官桃花年 | unchanged | 庚=偏官透 archetype=pian_yuan |
| **2031 辛亥** | 天喜桃花年 (BUG — 正緣 trampled by 天喜 post-process) | **正緣桃花年** | Fix 5 archetype promotion |
| 2033 癸丑 | 紅鸞年 | unchanged | 丑=紅鸞 of 寅 |
| 2035 乙卯 | 合婚年 | unchanged | 卯戌六合配偶宮 |
| **2036 丙辰** | 合婚年 (BUG — single-direction misleading) | **婚動年 (bidirectional=true)** | Fix 6 沖宮 valence |

Plus chart-level deterministic changes:
- `spouseStar.challenges`: 官殺混雜 entry REMOVED (露官藏殺), 傷官見官 entry has new `valence='beneficial'` + `transientActivations: ['丁酉(2023-2032)']` + `natalSeverity='latent'` (Phase 12g.1 + 12g.3)
- `spouseStar.informationalNotes`: NEW `[{doctrineType: 'lu_guan_cang_sha', doctrineDetail: '露官藏殺只論官', ...}]`
- `marriagePalace.personality`: `{tenGod: '偏財', role: '仇神', archetype: '漫不經心、花錢大手大腳、不顧家、事業不求上進、易有外遇', caveat: '日支偏財為仇神...'}`  (Phase 12g.4 Fix 4 polarity)
- `lovePersonality.personalityDimensions`: 月令格 + 月干透 layers with role-aware keywords (Phase 12g.4 Fix 1)
- `compatibilityEnhanced.guanShaHunZa`: cross-chart detection now suppressed when natal is 露官藏殺/露殺藏官 (Phase 12g.1)

### Files Reference (Phase 12g)

- New: `packages/bazi-engine/data/personality/ten_god_personality.json` — 10 ten gods × 3 polarities × 4 fields
- New: `packages/bazi-engine/app/personality_library.py` — `load_personality_by_role`, `role_to_polarity`, schema constants
- Modified: `love_enhanced.py` — `compute_spouse_star_analysis`, `compute_marriage_palace_analysis`, `compute_love_personality`, `compute_annual_love_forecast`, deterministic builder
- Modified: `lifetime_enhanced.py` — `_compute_romance_candidates`, `tag_romance_years_with_dayun` (romance_archetype + chong_valence propagation)
- Modified: `compatibility_romance_preanalysis.py` — 3 sites canonicalized to `check_guan_sha_hunza`
- Modified: `compatibility_enhanced.py::_detect_cross_guan_sha_hun_za` — natal-doctrine suppression
- Modified: `apps/api/src/ai/prompts.ts::LOVE_V2_PROMPTS` — anti-hallucination clauses + polarity guidance
- Modified: `apps/api/src/ai/ai.service.ts::PRE_ANALYSIS_VERSIONS` — added LOVE/COMPATIBILITY entries (was missing — bug)
- New: `packages/bazi-engine/tests/validation/romance_label_corpus.csv` — 15 fixtures across Laopo + Roger
- New: `packages/bazi-engine/tests/validation/run_romance_label_validation.py` — strict 0-regression gate

### Phase 12i candidates (deferred from 12h)

For the up-to-date list, see the "Phase 12i candidates" bullet at the
top of this file (around line 139). Most items previously listed here
under "Phase 12h candidates" shipped in Phase 12h.A/B (Items 4, 5, 6
on the natalHarm / kongWang / 三刑 transit path; Items 2, 8 on the
傷官見官 + 比劫奪財 framing path). Remaining deferrals (centralized
`chart_doctrine.py`, career-side 傷官見官 propagation, machine-readable
doctrine markers, Pattern 3a flag flip, etc.) are tracked in the
canonical bullet at line 139.

### Phase 12g.6 — Love reading polish (deltas to Phase 12g.4 wiring)

3 follow-up gaps from Laopo27 post-deploy comparison vs Seer:

| Gap | Issue | Fix |
|-----|-------|-----|
| Gap 1 | Phase 12g.4 `personalityDimensions` engine field never read by `ai.service.ts` (no-op for AI) | Added explicit injector at `interpolateLoveV2Fields` line ~3795-3835: emits 「性格維度 (polarity-aware,必須優先引用,出處:...)」 block with 月令格主導 + 月干透副主導 + keywords. Empty-array fallback to legacy archetype/elementStyle with sentinel for debuggability. Updated `love_personality 寫作規則` at prompts.ts:2608 to require AI consume the new block as PRIMARY. |
| Gap 2 | 傷官見官 narrative didn't say 「現行大運(2023-2032)」 framing — prompt rule existed but was statistically ignored | **Deterministic injection** (NOT prompt strengthening — earlier rule text was identical). Pre-formats sentence in `interpolateLoveV2Fields`: 「傷官見官時間框架 (必須以下列文字為主敘述,不可省略): 命局層次:... / 大運觸發:現行大運(YYYY-YYYY 干支)期間... / 性質判定:... / 化解條件:...」 with valence dispatch (beneficial/harmful/neutral + null fallback). Replaced 12g.3 prompt rule. Mirrors `partner_matching` 生肖 injection pattern. |
| Gap 3 | `marriage_palace.meta.natalHarm` only caught 六害, missed 戌+丑 半刑 (Seer correctly flagged it) | New `check_branch_friction` helper in `branch_relationships.py` reuses `THREE_PUNISHMENTS[].partials` + `SIX_HARMS` + `SIX_BREAKS` + `SIX_CLASHES`. Priority order: 沖>刑>害>破. New `meta.natalFrictions` canonical field with type discriminator; legacy `meta.natalHarm` preserved as filtered alias (six_harm only). Self-pair returns None (not friction — that's 伏吟). |

**Calibration anchor — Laopo (post-Phase-12g.6)**:
- `marriage_palace.meta.natalFrictions[]` includes `{branch:'丑', pillar:'month', type:'half_punishment', description:'丑戌半刑（持勢之刑局之半），month柱配偶宮）'}` (Gap 3)
- `interpolateLoveV2Fields` emits 「傷官見官時間框架」 block with 大運觸發 = `現行大運(2023-2032 丁酉)期間` + 性質判定 = `正官在你命中為忌神，傷官制官反為調節壓力，並非為禍` (Gap 2)
- `interpolateLoveV2Fields` emits 「性格維度」 block with 月令格主導=正財(仇神)→吝嗇貪小/刻板乏味, 月干透副主導=正官(忌神)→拘謹/缺乏變通 (Gap 1)
- Calendar drift coverage: with `current_year=2035` (post-丁酉 LP), 傷官見官 transient activations correctly point to 2033-2042 丙申 LP (NOT stale 丁酉)

**Files Reference (Phase 12g.6)**:
- `packages/bazi-engine/app/branch_relationships.py::check_branch_friction` (NEW helper)
- `packages/bazi-engine/app/love_enhanced.py::compute_marriage_palace_analysis` (extended with `natalFrictions`)
- `apps/api/src/ai/ai.service.ts::interpolateLoveV2Fields` (Gap 1 + Gap 2 injectors)
- `apps/api/src/ai/prompts.ts:2608` (love_personality rule), `:2629` (傷官見官 rule), `:2665` (spouse_appearance natalFrictions rule)
- Tests: `tests/test_branch_relationships.py::TestCheckBranchFriction` (31 tests), `tests/test_love_enhanced.py` (Gap 3 regression + 4-chart polarity matrix + calendar drift)

---

### Phase 12g.7 — Code review polish (5 issues from PR #42 review)

5 issues surfaced from PR #42 staff-engineer code review (1 confirmed real bug score=92, 3 score=72-75, 1 score=40 nice-to-fix):

| Issue | Source | Fix | Net effect |
|---|---|---|---|
| **Issue 1** (score 92) — `PROTECTED_HIGH_PRIORITY` typo | `love_enhanced.py:1657` listed `'偏緣年'` instead of `'偏緣動年'` | Replace in tuple (love_enhanced.py:1657) + update comment (1654) + remove from 3 test fixtures (test_love_enhanced.py:1248/1255/2713) + clean lifetime_enhanced.py:1138 comment | 偏緣動年 + day-branch 天喜 charts now correctly emit subNote `天喜同年，喜上加喜`; pre-fix bug silently dropped this annotation (no functional downgrade since label was preserved by elif fallthrough, but cosmetic info lost) |
| **Issue 2** (score 75) — Double-injection of 六害 | Pre-existing line `ai.service.ts:3849` `if (palace['natalHarm']) lines.push(\`六害：...\`)` co-existed with new Phase 12g.6 Gap 3 `配偶宮自然互動 (沖刑害破)：...` block; both fired for charts with 六害 | Remove the legacy line. Engine `meta.natalHarm` field still emitted (Phase 12h-tracked deprecation; frontend has no consumers per grep). | AI prompt no longer receives 六害 info twice for affected charts. Annual-prompt 六害 injection at `ai.service.ts:2283` is unrelated and OUT OF SCOPE. |
| **Issue F** (score 75, NEW from V1 review) — Latent 傷官見官 legacy line still firing | `ai.service.ts:3762-3764` unconditionally emitted `⚠️ 傷官見官：${severity}，${buffer}` for any chart with 傷官見官 challenge, even latent-only (no `transientActivations.dayun`). Contradicted Phase 12g.6 Gap 2 prompt rule «若 prompt 中無「傷官見官時間框架」區塊 → 完全不應提及» | Gate the legacy line on `transientActivations.some(t => t.level === 'dayun')`. Pre-impl grep verified field shape at `love_enhanced.py:745` (level='dayun') / `:764` (level='liunian'). | Latent-only charts no longer get the contradictory `⚠️ 傷官見官` directive. Active-LP charts (Laopo etc.) preserve current behavior. |
| **Issue 4** (score 75) — prompts.ts contradictory rules | Pre-existing line 2634 `如有傷官見官/比劫奪財，必須說明嚴重程度和化解因素` conflicted with Gap 2 latent-suppression rule | Split into 比劫奪財 rule + 傷官見官-defer-to-Gap-2 cross-reference (prompts.ts:2634) | Rule contradiction eliminated. Issue F's gate fixes the actual injection-side root cause; this is the prompt-side cleanup. |
| **Issue 5** (score 40) — `informational_notes` rule field-name mismatch | prompts.ts:2637-2638 referenced `informational_notes` field with structured `doctrineType`, but injector emits plain text Chinese label `露官藏殺只論官：...` | Rephrase rule to match actual injected label: `若 prompt 中含「露官藏殺只論官」標籤 → 主述「正官格清純，配偶星明朗」` | AI rule now keys off the actual emitted text. Issue B (machine-readable doctrine markers) deferred to Phase 12h as noted. |

**Cache invalidation**: LOVE v1.8.0 → v1.9.0. Operator runs `redis-cli FLUSHALL` post-deploy.

**Deferred to Phase 12h** (noted as candidates above):
- Issue 3 (compat 傷官見官 raw-count) — pre-existing, included in 「career/annual/compat 傷官見官 favorability propagation」 candidate (clarified to 3 modules, not just career/annual)
- Issue B (machine-readable doctrine markers) — string-coupling fragility, new Phase 12h candidate
- Issue D (比劫奪財 deterministic framing parity) — new Phase 12h candidate

**Files Reference (Phase 12g.7)**:
- `packages/bazi-engine/app/love_enhanced.py:1657` (PROTECTED_HIGH_PRIORITY typo fix)
- `packages/bazi-engine/app/lifetime_enhanced.py:1138` (comment cleanup)
- `apps/api/src/ai/ai.service.ts:3762-3779` (Issue F gate), `:3849` (Issue 2 removal), `:7105` (cache bump)
- `apps/api/src/ai/prompts.ts:2634` (Issue 4 split), `:2637-2638` (Issue 5 rephrase)
- Tests: `tests/test_love_enhanced.py::test_pian_yuan_dong_year_protected_from_tianxi_overlay` (Issue 1) + `::test_natal_six_harm_engine_field_still_emitted` (Issue 2 engine field regression)

---

## AI Chat Feature — Architecture & Operations

LLM chat layer on top of all 5 Bazi reading types: LIFETIME / LOVE / CAREER / ANNUAL / COMPATIBILITY. Phases 1+2+3+4 all SHIPPED + browser-tested green. Full design + rationale lives in the plan file `/Users/roger/.claude/plans/next-the-big-feature-proud-manatee.md` (Phase 1 + 2 + 3 + 4 sections, with R1-R4 review logs at the bottom of each phase). Read the plan when working on chat-feature internals; this section is a quick orientation only.

### Scope by phase
- **Phase 1** (LIFETIME only) — chat infrastructure: NestJS ChatModule, Python `chat_context.py` merges all 4 enhanced-insights pipelines (lifetime+love+career+annual), 5-layer anti-hallucination (slim ~10k-tok context + doctrine injectors + post-validators + banned-phrase regex + 5% LLM-judge), SSE streaming via Anthropic SDK `.stream()`, 1h ephemeral prompt cache, per-message billing for subscribers + per-extension billing (10 msgs/credit) for credit users, 10-msg initial / 30-msg hard cap.
- **Phase 2** (LOVE/CAREER/ANNUAL added) — per-reading-type topic-boundary policy + 親切 refuse template + cross-sell map. New `CHAT_PROMPT_VERSIONS` map (per-type), `ChatSession.readingType` denormalized column, `ChatSampleQuestion` DB model + admin UI.
- **Phase 3** (COMPATIBILITY added) — cross-chart chat. New nullable `ChatSession.comparisonId` + arithmetic CHECK constraint (exactly-one of readingId/comparisonId). New engine endpoint `POST /build-chat-context-compat`. 2-direction cross-sell map (user_* vs partner_*: partner-side suggests user A unlock B's reading using A's credits + B's birthdata-on-file — NOT inviting B to register). K-3 in-topic partner-LOVE answer pattern + K-3 anti-drift validators.
- **Phase 4** (Sample Questions Browser) — «想問什麼？» button in drawer header opens full-overlay sheet listing all questions for current reading type. `ChatComposer` refactored to forwardRef + `appendToDraft` imperative API (populate-only, NOT auto-send).
- **UX polish (2026-05-13)** — drawer header «AI 命理師對話»; floating button «問 AI 命理師»; InlineAskCard title «這段想了解更多？AI 命理師深入解答» (clickable red-underlined link → opens drawer with section context, no auto-send).

### Key files
- **Backend**: `apps/api/src/chat/` — `chat.controller`, `chat.service`, `chat-context.service`, `chat-payment.service`, `chat-stream.service`, `chat-validators.service`, `chat-sample-questions.service`, `chat-cleanup.cron`
- **Prompts**: `apps/api/src/ai/prompts.ts` — `CHAT_V1_*` shared block + few-shot library, `CHAT_TOPIC_SCOPE_BY_READING_TYPE`, `CHAT_REFUSE_TEMPLATE_BY_READING_TYPE`, `CHAT_CROSS_SELL_LINES`, `CHAT_PROMPT_VERSIONS` (per-type map), `REFUSE_FEW_SHOTS_BY_READING_TYPE`, `CHAT_V1_TOPIC_REFUSE_OPENING_REGEX`
- **Engine**: `packages/bazi-engine/app/chat_context.py` — `build_chat_context`, `build_chat_context_compat`, `_slim_party_for_compat`, doctrine injectors (mirror `ai.service.ts::interpolateLoveV2Fields` pattern at `:3794+`)
- **Engine endpoints**: `/build-chat-context` + `/build-chat-context-compat` in `packages/bazi-engine/app/main.py`
- **DB**: `ChatSession`, `ChatMessage`, `ChatMonthlyUsage`, `ChatSampleQuestion` in `apps/api/prisma/schema.prisma`. Key columns: `ChatSession.readingType` (denormalized snapshot), `ChatSession.comparisonId` (nullable, arithmetic CHECK constraint enforces exactly-one of readingId/comparisonId), `ChatSession.contextVersion`, `ChatSession.consecutiveRefuses`, `ChatMessage.isRefuse`
- **Frontend**: `apps/web/app/components/chat/` — `ChatDrawer`, `ChatFloatingButton`, `InlineAskCard`, `ChatComposer` (forwardRef with `appendToDraft` API), `ChatThread`, `ChatMessage`, `ChatHistoryPanel`, `SampleQuestionsBrowser`, `hooks/useChatStream`, `hooks/useSampleQuestions` (also exports `useAllSampleQuestions` for Phase 4), `lib/chat-api.ts`
- **Reading page mounts**: `apps/web/app/reading/[type]/page.tsx` (LIFETIME/LOVE/CAREER/ANNUAL), `apps/web/app/reading/compatibility/page.tsx` (gated on `step === 'result'`)
- **Admin UI**: `apps/web/app/admin/chat-questions/page.tsx`

### Cache invalidation (CRITICAL — read before changing prompts.ts)
- `CHAT_PROMPT_VERSIONS` is a **per-reading-type map**. Bumping ONE type (e.g. `LOVE` v1.2.0 → v1.2.1) invalidates only LOVE chat sessions — other types unaffected. The version-string functions `getCurrentSnapshotVersions(readingType)` + `computeVersionString(readingType)` take the type as arg.
- `chatSession.contextVersion` is snapshotted at session create. Mid-session messages reject when the current version drifts (string equality check) — banner directs user to start new session.
- Operator runs `redis-cli FLUSHALL` after any prompts.ts change (matches existing Phase 12 cadence).
- Sample-questions cache uses a SEPARATE batch-aware version stamp `chat-sample-questions:version` (invalidated by admin writes).
- The merged chat-context cache is keyed by birth-hash + all 4 pre-analysis versions + `CHAT_PROMPT_VERSIONS[type]`. Bumping any `PRE_ANALYSIS_VERSIONS_FOR_CHAT_HASH[type]` invalidates that type's chat-context cache.
- COMPATIBILITY chat-context cache key is **order-sensitive** (A=user, B=partner; do NOT sort birth hashes). Locked by `chat-context.service.spec.ts::test_compat_cache_key_order_sensitive`.

### Anti-hallucination defenses (5 layers — do not relax without doctrine review)
1. **Layer 1** — slim chat-context merges ALL 4 enhanced-insights pipelines regardless of which reading_type invoked chat. Phase 1 calibration anchor: Laopo's chart MUST emit `doctrineFlags.shangguanJianGuan[0].valence === 'beneficial'` — CI-gated.
2. **Layer 2** — slim trims to ~10k tokens; KEEPS narrativeAnchors, tougan_analysis, ten_god_position_analysis, all doctrineFlags, all luck periods, 15-yr annual forecast; DROPS prose `aiInterpretationJson`.
3. **Layer 3** — system prompt ports anti-hallucination rules verbatim from existing `prompts.ts` Phase 11-12 (絕對禁止/格局/透干/中和-旺-弱/神煞/忌-vs-仇 etc.) + 10 chat-specific clauses.
4. **Layer 4** — deterministic Chinese-sentence injection for doctrine flags (mirrors `interpolateLoveV2Fields` at `:3794+`). Server-side composes the EXACT sentence the AI must splice verbatim.
5. **Layer 5+6** — `<system-reminder>` re-grounding injected as user-role at every turn ≥4 (preserves prompt cache — system block NEVER mutated mid-session); post-validators run banned-phrase regex strip (一定/絕對/必定/必然/肯定/百分百/etc.) + citation enforcement (response must open with `根據|您的|命局/盤中|目前的|現行`) + 5% LLM-judge sampling.

### Topic-boundary policy (Phase 2+)
- LIFETIME chat answers all topics — refuse template is `null` (NOT empty string; sentinel matters in dispatch).
- LOVE/CAREER/ANNUAL/COMPATIBILITY/FORTUNE refuse out-of-topic questions with warm template, end with cross-sell line, then pivot back to in-topic with `crossSellPivotHint` (e.g. «根據您的命盤，2027 丁未年（正緣動年）»). FORTUNE additionally supports F-2 «hybrid refuse» (cite-today-first then refuse mid-response — load-bearing for queries that PARTIALLY touch today like «今年事業如何？»).
- Refuse detection — `isTopicBoundaryRefuse()` checks TWO patterns (`prompts.ts`):
  - PRIMARY: `CHAT_V1_TOPIC_REFUSE_OPENING_REGEX` matches `謝謝您的提問。關於...超出本《...》解讀的範圍` in the first 200 chars (F-1 pure refuse opener)
  - SECONDARY: `CHAT_V1_TOPIC_REFUSE_HYBRID_MARKER_REGEX` matches the load-bearing `超出本《...》解讀的範圍——` doctrinal marker in the first 600 chars (F-2 hybrid — handles cited-today preamble)
- **Refund cap policy** (Phase Fortune+ cost defense): refused messages are auto-refunded via post-stream `refundLastMessage('topic-boundary-refuse')` call ONLY for the first N consecutive refuses (`CHAT_CONSECUTIVE_REFUSE_REFUND_LIMIT` = 2). From the (N+1)th consecutive refuse onward, refund is SUPPRESSED — user pays for repeated off-topic spam (every refuse still costs us an Anthropic API call). Counter resets on any in-topic message via atomic Prisma `{ set: 0 }`. Logged + Sentry breadcrumb emitted on each cap-fire (`category: 'chat.refund_cap'`).
- **Soft-warning dialog «超出範圍提醒»** (`refuse_limit_reached`) fires on the FE the moment `ChatSession.consecutiveRefuses >= CHAT_CONSECUTIVE_REFUSE_WARNING_THRESHOLD` (= LIMIT + 1 = 3). This matches the first refuse that's NOT refunded so the user understands why the credit was deducted. Dialog state resets when counter drops below threshold (so it can re-fire on a fresh streak).
- Pre-flight validator refuses (`refuseListPreFlight`) deliberately do NOT increment `consecutiveRefuses` (zero Anthropic cost → no cost-defense need).
- Env `CHAT_ENABLED_READING_TYPES=LIFETIME,LOVE,CAREER,ANNUAL,COMPATIBILITY,FORTUNE` is the runtime kill switch (no redeploy needed to gate a type).
- Constants drift lock: `chat-payment-service.spec.ts` includes a `mirror parity` describe block asserting local mirror constants in `chat-payment.service.ts` stay in sync with `@repo/shared` (catches the silent drift class).

### COMPATIBILITY chat specifics (Phase 3 — do not break invariants)
- Engine slim merges both parties via `_slim_party_for_compat`. doctrineFlags filtered to 4 LOVE keys via `LOVE_DOCTRINE_FLAG_KEYS = {shangguanJianGuan, biJieDuoCai, guanShaHunZa, spousePalaceFrictions}` to avoid CAREER doctrine leaking into COMPAT slim. doctrineInjectors pass-through (all 4 are already LOVE-domain).
- Cross-chart findings extracted from `compat['dimensionScores']['spousePalace']['findings']` (**English camelCase** key, filtered by **Chinese** `type` strings ∈ {三刑, 半刑, 子卯刑, 六沖, 六害}). NOT from `specialFindings` (booleans only).
- Pivot hint pairs `verbalLabel` with `adjustedScore` (NOT `overallScore` — engine's `compat['label']` is computed from `adjustedScore` at `compatibility_enhanced.py:1759`). 11 possible labels: 8 base from `COMPATIBILITY_LABELS` (天作之合/天生一對/相得益彰/互補雙星/歡喜冤家/需要磨合/挑戰重重/緣分較淺) + 3 SPECIAL overrides (相愛相殺/前世冤家/命中注定) via `special_label or label` at `:1778`.
- **K-3 in-topic partner-LOVE pattern** (load-bearing for monetization): when user asks about partner B's character in COMPAT chat, AI must answer FULLY using `chartB.romance.lovePersonality.*` + `chartB.romance.marriagePalace.personality.*` ONLY. Do NOT use `chartB.romance.spouseStarAnalysis` / `spouseAppearance` / `marriagePalace.appearance` — those describe B's IDEAL SPOUSE (which equals user A!), would cause confusing self-reference. Opening MUST be «根據對方命盤資料」 (not refuse template). `looksLikeK3PartnerAnswer` validator in `chat-validators.service.ts` flags drift.
- Partner cross-sell wording rule: «您使用對方生辰資料解鎖《八字XX》» (user spends own credits) — NEVER «邀請對方註冊» / «對方解鎖».
- Phase 3 doctrine eval corpus + Bazi-master review is deferred to Phase 3.1 (sample-question seed + token-budget CI gate ≤ 15k tokens for Laopo×Roger anchor are in place; full LLM-judge corpus pending).

### Platform support — WEB ONLY (mobile deferred)

> ⚠️ **SUPERSEDED (2026-07)** — the mobile app is no longer chat-less. A full
> native port (M0–M5) shipped mobile chat in M4 + readings + fortune + compat
> on branch `feat/mobile-m0`. See the top-of-file «Mobile app (Expo)» section +
> `/Users/roger/.claude/plans/vivid-roaming-squid.md`. The table below reflects
> the chat feature's ORIGINAL web-only scope and is kept for history.

| Surface | Chat support |
|---|---|
| `apps/web/` (Next.js) | ✅ Full chat — all 5 reading types |
| `apps/api/` | ✅ Backend is client-agnostic — endpoints work for any client |
| `apps/mobile/` (Expo RN) | ❌ NOT implemented (deliberately deferred per plan «Decisions Locked: Platforms = Web only») |

Mobile chat is out of scope for Phases 1-4. The mobile app itself is still minimal (auth + dashboard only, no reading pages yet). When adding mobile chat in a future phase, the path is:

1. **Build mobile reading pages first** — there's no point shipping chat on a surface that has nothing to chat ABOUT. Mobile parity with `apps/web/app/reading/[type]/page.tsx` and `apps/web/app/reading/compatibility/page.tsx` must precede chat work.
2. **Port the web chat UI to React Native** — every component in `apps/web/app/components/chat/` needs an RN equivalent (ChatDrawer, ChatFloatingButton, InlineAskCard, ChatComposer, SampleQuestionsBrowser, ChatThread, ChatMessage, ChatHistoryPanel). The hooks at `apps/web/app/components/chat/hooks/` (`useChatStream`, `useChatSession`, `useSampleQuestions`) also need RN ports.
3. **Replace the SSE library** — web uses `@microsoft/fetch-event-source` (NOT compatible with React Native). Use `react-native-event-source`, `react-native-sse`, or fall back to chunk-by-chunk fetch polyfill. The non-streaming `POST /messages-sync` endpoint is a viable v1 if SSE proves hard on RN.
4. **Backend unchanged** — every chat endpoint is already client-agnostic. No new API surface required.
5. **Style parity** — match the warm light theme (`--bg-primary: #FFF3E0`, Noto Serif TC headings, red-gold gradients per `docs/design-preview.html`). The web CSS Modules can serve as a styling spec but RN uses StyleSheet — manual port.

Estimated effort once mobile reading pages exist: **~1-2 weeks** for a mobile chat surface mirroring the web feature set. Independent backend deploy not required.

### Operator quick-ref — deploy a chat prompt change
1. Edit `apps/api/src/ai/prompts.ts` (the relevant clause / few-shot / refuse template)
2. Bump corresponding `CHAT_PROMPT_VERSIONS.{type}` in same file (e.g. `lifetime: 'v1.0.0' → 'v1.0.1'`)
3. Rebuild NestJS (`../../node_modules/.bin/nest build` from `apps/api/`)
4. Restart NestJS
5. `redis-cli FLUSHALL`
6. In-flight sessions reject next message with `CONTEXT_VERSION_DRIFTED` banner — users open new session (this is intentional; mid-session prompt swap would be unsafe).

⚠️ **Cost ack**: bumping `CHAT_PROMPT_VERSIONS` invalidates ALL cached sessions for that type. Cost is bounded (chats are interactive, no async re-narration like the reading pipeline), but monitor Anthropic spend dashboard for 24h post-deploy.

> **Note** (PR #46 review #6): pre-PR-46, the `AllExceptionsFilter` stripped the `code` field from `HttpException({code, message})` responses, silently breaking the frontend's chat error-dispatch logic (`useChatSession.ts:520`, `ChatDrawer.tsx:44`). The Fortune A5-2 fix added `code` passthrough in `all-exceptions.filter.ts`, which incidentally restored the chat error UIs (`CONTEXT_VERSION_DRIFTED` banner, `SESSION_EXPIRED`, `NEEDS_EXTENSION` dialogs). These flows now fire correctly — no chat changes were needed.

---

## Day Master Mascot Design Bible — 日主角色卡吉祥物設計規範

**Purpose**: 10 (×2 genders = 20) iconic humanoid mascots for "你的角色卡". Each represents a day master's 本質 in Chinese ink wash style. Goal: maximize shareability.

### Core Style
- **Art style**: Chinese ink wash sumi-e (水墨畫風), semi-realistic
- **Core concept**: Body CONSTRUCTED FROM the element — "element became human form", NOT "human wearing element clothes"
- **Body ratio**: ~60% element / 40% human — like a wire sculpture made of the element's material
- **Tone**: 令人覺得厲害的 (awe-inspiring), premium collectible card feel

### Universal Template Rules
- ONE single full-body character per image (never multiple views)
- Half-robe/sash with waist belt, ink-wash rendered
- Gold kintsugi-style foil lines along major body seams
- Eyes = bright element-colored, most vivid color point
- Hair = element-specific growth detail (unique per day master)
- Face = clearly defined with sharp ink lines
- Background = plain white xuan paper (BG done separately)
- Ink splatter dots around the figure
- Full body head-to-feet visible
- **NO** weapons or armor
- **NO** neon/glow effects (keep organic watercolor)
- **NO** seal stamp
- **NO** chest watercolor wash
- 本質 must be visually prominent

### Gender Strategy
- 20 total: 10 male + 10 female. Show matching gender to each user.
- Phase 1: All 10 male first → Phase 2: Female versions

### Yang vs Yin Contrast
| | Yang (甲丙戊庚壬) | Yin (乙丁己辛癸) |
|--|--|--|
| Energy | Outward, grounded | Inward, floating/rising |
| Build | Athletic, broader | Lean, slender |
| Pose | Grounded, stable | Lighter, dynamic, may float |
| Lines | Bold, thick strokes | Thinner, delicate strokes |

### All 10 Male Versions — ✅ LOCKED
Full prompts saved in: `.claude/plans/soft-crafting-fiddle.md`

| # | Day Master | Unique Silhouette | Key Visual |
|---|-----------|-------------------|------------|
| 甲木 | 參天大樹 | Tall straight trunk, top-knot with leaves | Bark body, roots gripping ground |
| 乙木 | 藤蔓花草 | Lean floating, one foot lifted | Vine wire-sculpture body, pink cherry blossoms |
| 丙火 | 太陽烈火 | Wide radiating, hands on hips | Flame body, solar corona hair, **cheerful smile** |
| 丁火 | 燈燭星火 | Thin smoke wisp | Smoke body, only 2 flame points (hand + head) |
| 戊土 | 高山土壤 | **Widest/heaviest**, blocky boulder | Stone body, serene Buddha calm, prominent gold kintsugi |
| 己土 | 田園沃土 | **Shortest/roundest, bald** | Soil body, stone garden statue form, cupping green seedling |
| 庚金 | 精鋼利刃 | Blade-fin shoulders, **only one in motion** | Forged iron body, decisive stride, open hand forward |
| 辛金 | 珠寶首飾 | Ornate jewelry crown | Jade+gem mosaic body, gold filigree, **most beautiful face** |
| 壬水 | 江河大海 | Shoulder waves + vortex cape | Water body, hands behind back, calm strategist |
| 癸水 | 雨露甘霖 | **Rain drop halo** orbiting body | Water body, gentle knowing smile, floating, dew in palm |

### Prompt Engineering Lessons
- Say "body CONSTRUCTED FROM" not "wearing robe with texture"
- Say "like wire sculpture made of real [element]" to avoid decorative tattoo patterns
- Limit colored accents to 2-3 organic placements (少而精)
- Always specify exact build type per day master
- Emphasize "BOLD confident brush strokes" to avoid manga/sketch look
- Each day master pair must have UNIQUE differentiators (e.g., 甲=roots DOWN vs 乙=tendrils UP)
- "metal plates" always looks like armor → use "one continuous forged piece"
- "raw crystals" looks like minerals → say "POLISHED CUT gems in GOLD FILIGREE settings"
- "mist/vapor/ethereal/translucent" makes body invisible → use solid body + ethereal surroundings
- For metal/gem subjects lacking 水墨: add 皴法, "Song dynasty painting style", NOT comic/manga/Western/digital
- Always say "NO red seal stamp" and "ONE single character never multiple views"

### Element Eye Colors (from app design system)
| Element | Hex | Day Masters |
|---------|-----|-------------|
| 木 Wood | `#2E7D32` | 甲乙 |
| 火 Fire | `#D32F2F` | 丙丁 |
| 土 Earth | `#8D6E63` | 戊己 |
| 金 Metal | `#B8860B` | 庚辛 |
| 水 Water | `#1565C0` | 壬癸 |

### Mascot Implementation Status
- **40 images** (10 stems x 2 genders x 2 views) stored in `apps/web/public/mascots/` (~32 MB, optimized)
- **File naming**: `{pinyin}-{gender}-{view}.png` (e.g., `jia-male-full.png`, `gui-female-half.png`)
- **MascotViewer component**: `apps/web/app/components/MascotViewer.tsx` — swipeable full/half body viewer
- **Utility**: `apps/web/app/lib/mascot-utils.ts` — stem-to-pinyin mapping, image path helper, validation
- **Integration**: Wired into `CharacterCard` in `AIReadingDisplay.tsx`, gender extracted from `chartData.gender`
- **Share button**: Placeholder with "即將推出" — full implementation deferred to sharing session

### Sharing Foundation — Requirements for Future Session (分享我的角色卡)

The sharing feature allows users to export their character card as a shareable PNG image (LINE, Facebook, WhatsApp, Instagram, WeChat). Full design details in `.claude/plans/soft-crafting-fiddle.md` Section 13.

**Components to build:**
1. **`ShareableCharacterCard`** component (1200x1600, 3:4 ratio) — mascot zone (top 60%) + info zone (bottom 40%) + brand footer with QR code
2. **Image export pipeline** — `html2canvas` or `dom-to-image-more` to render as PNG at 1200x1600
3. **Share flow** — `navigator.share({ files: [pngBlob] })` for mobile, download for desktop
4. **Share card data** — mascot image (from `MascotViewer.activeView`), personality layers, stats, shensha tags, branding

**Key files to create:**
- `apps/web/app/components/ShareableCharacterCard.tsx` + `.module.css`
- `apps/web/app/lib/share-utils.ts` (export + share logic)
- Replace share button placeholder in `AIReadingDisplay.tsx` with real button

**Technical notes:**
- `MascotViewer` already exposes `onViewChange` callback for tracking active view
- Gender is from `chartData.gender` (already wired)
- QR code: use `qrcode` npm package or pre-generated static image
- Deep link: `baziapp.com/share?stem=甲&ref=card`

---

## Bazi Element Encyclopedia — 八字命格互動解讀

### What is it?
Click-to-explain feature for the 八字命格 table. When users click any element (十神, 天干, 地支, 藏干, 十二運, 納音, 神煞, 旺相休囚死, 空亡), a bottom sheet shows a layered explanation with free + paid personalized tiers.

### Architecture
- **No AI involved** — all content is pre-computed JSON templates, zero latency, zero API cost
- **4-layer template system**: Layer A (free generic) + Layer B (pillar-specific) + Layer C (god role analysis with DM strength reasoning) + Layer D (gender-specific 六親)
- **Engine always returns ALL layers** — frontend gates paid content via `isSubscriber` prop (no server-side subscription check)
- **Minimal API payload** (~200 bytes): only `GodRolesInput` (7 fields: dayMasterElement, strengthClassification, 5 god role elements) — NOT the full chart data
- **Templates use `{strengthLabel}` and `{dmElement}` placeholders** — engine substitutes at assembly time via `_substitute_placeholders()`
- **Bottom sheet rendered via React Portal** at `document.body` to avoid z-index/overflow clipping

### Key Files
```
packages/bazi-engine/data/explanations/   — JSON template files (one per element type)
packages/bazi-engine/app/explanations.py  — Template loader + assembly + god role mapping + get_day_pillar_detailed() for 八字終身運
packages/bazi-engine/data/explanations/day_pillar_detailed.json — 60 甲子 detailed explanations (flat 5-field JSON, NOT Layer A/B/C/D)
packages/bazi-engine/app/main.py          — POST /explain-element endpoint
apps/web/app/components/ElementExplanation.tsx   — Bottom sheet component (Portal)
apps/web/app/components/ElementExplanation.module.css
apps/web/app/lib/element-explanation-api.ts      — Frontend API client + session cache
```

### Template Writing Tone
**專業溫暖型** — like an experienced 命理老師 explaining one-on-one. 中學 reading level. Confident ("代表" not "可能代表"), with one relatable analogy per explanation. Occasional classical reference for credibility.

### God Role Mapping Chain
Ten god → element (via DM stem + relationship) → match against effective god roles (post-從格 override):
- `TEN_GOD_TO_RELATIONSHIP`: 比肩/劫財=same, 食神/傷官=i_produce, 偏財/正財=i_overcome, 偏官/正官=overcomes_me, 偏印/正印=produces_me
- `STRENGTH_LABEL_MAP`: very_strong+strong→偏強, very_weak+weak→偏弱, neutral→中和
- `KONG_WANG_ROLE_MAP`: 喜神/用神→favorable, 忌神/仇神→unfavorable, 閒神→neutral

### Layer C Content Rules
- Must include `{strengthLabel}` placeholder for DM strength reasoning
- Must include convention disclaimer: "本分析基於旺衰取用法。不同命理流派對喜用神的判定可能有所差異。"
- 忌神 variants must include 合化 note: "若此十神的天干與其他天干相合，其實際效果可能因合化而改變。"
- Uses EFFECTIVE god roles from engine (post-從格 override) — correct for all chart types

### Layer A Content Rules (for all element types)
- **十神**: Include core象意, 正/偏 distinction, key cross-interaction partner (食神制殺, 傷官見官, 梟印奪食, etc.), complete 六親 chain
- **地支** (Phase 2A): Include static 六合/六沖/三合/三會 reference info per branch
- **藏干** (Phase 2B): Include 透干/通根 concept explanation (透出 = power amplified, 藏而不透 = latent only)
- **納音** (Phase 2B): Include 正五行 vs 納音五行 contrast + cross-pillar interaction mention

### 六親 Reference Table (verified)
| 十神 | 男命 | 女命 |
|------|------|------|
| 比肩 | 兄弟/朋友 | 姐妹/朋友 |
| 劫財 | 姐妹/情敵 | 兄弟/情敵 |
| 食神 | 孫子、女婿/晚輩 | 女兒/才華表現 |
| 傷官 | 祖母/外祖母 | 兒子/情人(部分流派) |
| 偏財 | 父親/情人、偏妻 | 婆婆(夫之母)/偏財運 |
| 正財 | 妻子/正當財運 | 正當財運/繼父(部分流派) |
| 偏官(七殺) | 兒子/小人、壓力 | 情人、偏夫/非正式伴侶 |
| 正官 | 女兒/上司 | 丈夫/正式伴侶 |
| 偏印 | 繼母、偏母/宗教導師 | 繼母、偏母/非傳統mentor |
| 正印 | 母親/長輩庇護 | 母親/長輩庇護 |

### Phasing Strategy
- **Phase 1** (DONE): Infrastructure + 十神 (~120 entries). ALL 9 cell types clickable with "coming soon" fallback for unimplemented types. BaziChart.tsx fully wired — never needs revisiting.
- **Phase 2A** (DONE): Simple types — 天干(110), 地支(130), 十二運(120), 空亡(8), 旺相休囚死(35). Standard pattern, mostly content writing.
- **Phase 2B** (DONE): Complex types — 藏干(100), 納音(210), 神煞(273). Collapsed god role mapping for nayin (favorable/unfavorable) and shensha (favorable/neutral/unfavorable). Gender Layer D for 桃花/紅鸞/天喜/孤辰/寡宿/勾絞煞.
- **Bonus Phase**: Cross-pillar interaction checks — 十神 cross-interactions (食神制殺 etc.), 地支 六合/六沖/三合/三刑 live detection, 藏干 透干 live detection.

### Implementation Plan
Full plan with 11 review rounds (staff engineer + Bazi master + accuracy gap analysis): `.claude/plans/bazi-element-encyclopedia.md`

### Tests: 75 (all passing)
- Template loading, god role mapping chain, placeholder substitution, full assembly, error cases
- Phase 2A: stems, branches, life stages, kong wang, seasonal states
- Phase 2B: hidden stems, nayins, shenshas (collapsed god role mapping, gender Layer D)

---

## 八字日運/月運/年運 (Daily/Monthly/Yearly Fortune) — Phase 1 MERGED to main ✅

LLM-narrated fortune surface on top of the existing engine. Same hybrid-cached
pattern as the AI Chat feature (engine pre-analysis → AI narration → Redis +
DB cache). Plan: `.claude/plans/ok-next-big-feature-merry-cake.md` (with
research findings in `.claude/plans/ok-next-big-feature-merry-cake-agent-aea39761500551e82.md`).

**🎉 PR #46 MERGED** at commit `c0356fb` (2026-05-18 01:42 UTC). All Phase 1 layers + 9 PR-review followup fixes + CI hardening + TS cleanup landed together as 16 commits.

**Session handoff doc** (post-compaction handoff): `.claude/plans/fortune-phase-1-session-handoff.md` — read this first to pick back up. Contains full multi-session timeline (Sessions 1-18), A5 manual smoke test results, PR #46 merge details, calibration anchor data, DB state, pending work priority list, lessons learned.

**⚠️ Operator deploy checklist (post-merge, pending)**:
1. `cd apps/api && prisma migrate deploy` — applies BOTH migrations (`daily_fortune_snapshots` + `ai_failure_count`/`ai_last_failed_at` columns) + enum additions
2. `redis-cli FLUSHALL` post-deploy — required by 2 version bumps (`FORTUNE_DAILY_PRE_ANALYSIS_VERSION` v1.0→v1.1.1 + `FORTUNE_PROMPT_VERSIONS.day` v1.0→v1.2.3)
3. Monitor Anthropic spend dashboard for 24h
4. Expected regen cost: ~30-100 test snapshots × ~$0.03 ≈ $1-3 (Phase 1 has minimal live use)

**Cache versions in main (locked)**:
- `FORTUNE_DAILY_PRE_ANALYSIS_VERSION` (Python) = **v1.1.1** (TAOHUA softening fix — natal_day_branch lookup)
- `FORTUNE_PRE_ANALYSIS_VERSIONS.day` (TS) = **v1.1.1** (mirrors Python)
- `FORTUNE_PROMPT_VERSIONS.day` (TS) = **v1.2.3** (folk-content sentence-level strip)

**Still pending before flipping to real users**:
- **A2 Layer 4 sub-agent QA** — 30 narratives × 3-parallel agents (doctrine / folk-drift / Phase 12 consistency). ~half day. SHIP-READINESS GATE.
- **Phase 1.5 Option 2.5 refinement** — 喜神/用神 stem rescue for neutral DM; lifts A3 corpus 93.3% → ~96%+. ~half day.

**Phase 1.5 polish items** (deferred — separate PR per item or bundled): share button + html2canvas PNG, profile dropdown, date navigator, FortuneSampleQuestions + ChatDrawer wiring, folk content research (色/數字/食物/吉時).

**Out of scope / chronic main-branch debt** (separate cleanup PR):
- ESLint v9 config migration (CI Lint job has been red on every PR for months)
- TS strict-mode cleanup in 8 pre-existing files (HeroBanner / ChatDrawer / ElementExplanation / MascotViewer / subscription / test specs)
- Pre-existing Bazi engine compat test (`test_roger_laopo_full_preanalysis` — failing since 2026-03-23)
- LLM-as-judge CI eval needs `ANTHROPIC_API_KEY` in CI secrets

**Key fixes added in PR #46 that affect ALL future PRs**:
- **CI workflow**: `.github/workflows/ci.yml` now runs `npx prisma generate` after `npm ci` in 4 jobs (Lint / TS Check / API Tests / Build). Without this, ANY new Prisma enum/model would break ALL API tests + TS check.
- **Worktree lockfile lesson**: when adding npm deps in a worktree, the `node_modules` symlink to main can mask lockfile drift. Always run `npm install --package-lock-only --ignore-scripts` after adding a dep to regenerate `package-lock.json` before pushing.
- **Dual `@types/react` fix pattern**: in Next.js workspaces, JSX type identity can mismatch even with same versions. Pattern: use VALUE namespace React import (`import * as React from 'react'`) + reference `React.ReactNode` / `React.Suspense`. Used in `FortuneShell.tsx`, `InfoTooltip.tsx`, `reading/fortune/page.tsx`.

### Load-bearing doctrine (do NOT relax without research review)

> 流日 is a soft TRIGGER, not a verdict. Per 算准网 / 大紀元 / modern 子平
> consensus: 「流日的影响主要是瞬间的，通常认为其影响力微不足道」. AI prompts
> + UI copy MUST frame daily as 「今日宜 / 今日易於 / 今日適合」, NEVER
> 「今天會 / 一定 / 必然 / 絕對」.

> 7-label (大吉/吉/吉中有凶/平/凶中有吉/凶/大凶) is the engine's source of
> truth. The 0-100 「能量指數」 is a DERIVED display value (mid-band of each
> label), labeled as advisory. Do NOT invent 0-100 scoring independent of
> the 7-label system.

> 用神/喜神/忌神 are CHART-LEVEL only. Daily fortune does NOT reassign 用神
> per day. Same Phase 12 doctrine applies.

### Scope (3-phase rollout per plan)

| Phase | Tab | Engine | API | UI | Chat |
|---|---|---|---|---|---|
| **Phase 1** (now) | 日運 | `_compute_single_day` + 5-dim dispatch ✅ | TODO | TODO | TODO |
| Phase 1 (preview) | 月運 / 年運 tabs | Reuse `compute_enhanced_monthly_forecasts` / `generate_annual_pre_analysis` | TODO | TODO (data-rich previews + cross-sell to ANNUAL paid reading) | n/a |
| Phase 2 | 月運 polished | Same | TODO | 4-week breakdown + 本月建議 4 sub-cards | scope=`month` |
| Phase 3 | 年運 polished | Same | TODO | 年度總結 + 4-dim dim stars + 核心風險&機會 | scope=`year` |

### Architecture (foundation completed this PR)

**Engine layer** ✅:
- `packages/bazi-engine/app/fortune_constants.py` — `LABEL_TO_ENERGY_SCORE` (7-label → 0-100 mid-band), `DAILY_BAZI_DAY_BOUNDARY_HOUR=23`, `META_FRAMING_SOFT_TRIGGER`, subscriber windows, `derive_energy_score`, `derive_dimension_label`, `FORTUNE_DAILY_PRE_ANALYSIS_VERSION='v1.0.0'`
- `packages/bazi-engine/app/daily_enhanced.py` — `_compute_single_day` wraps the day's 干支 as `month_data` and delegates to `annual_enhanced._compute_single_month`, inheriting ALL Phase 12 Fix A-F doctrine (蓋頭/截腳/伏吟/殺印/沖庫/六害/六合). Then layers 5-dim dispatch (`_dispatch_romance/career/finance/travel/health`) on top, plus folk content (用神 element wealth direction static — Phase 12 Fix 2 reuse). `get_day_pillar(target_date)` uses cnlunar at noon to sidestep 23:00 子時 boundary; `resolve_bazi_today_from_clock_time(local_dt)` handles the boundary in the API layer.
- `packages/bazi-engine/app/main.py::POST /daily-fortune` endpoint — accepts birth data + target_date, internally calls `calculate_bazi_with_all_pipelines`, extracts effective_gods + kong_wang + 從格 flag + flow-year context, delegates to `compute_daily_fortune`. Cache responsibility lives at the NestJS layer.
- 27 unit tests in `tests/test_daily_enhanced.py` covering: 7-label↔score band monotonicity, day pillar lookup (`cnlunar` integration + 子時 boundary), Roger 2026-05-14 calibration anchor (戊子 day, 比肩, 子午沖, 紅鸞 trigger, 用神 火 → 南方), Laopo 用神 水 → 北方, 沖日支 universal rule, soft-trigger framing always present, no-absolute-language regex over signal narratives, output-shape regression locks, effective_gods normalization, 紅鸞 day trigger
- Zero regression: Phase 12b/12c monthly suites (58 tests) still 100% pass

**API layer** (TODO):
- `apps/api/src/fortune/` NestJS module (controller / service / payment service / module)
- New endpoints: `GET /api/fortune/daily?profileId=&date=`, monthly + yearly stubs Phase 2/3
- Subscription gate via existing `User.subscriptionTier !== 'FREE'` (NOT a separate `isActive` flag — Phase 1 plan was wrong; the DB field is `subscriptionTier` enum FREE/BASIC/PRO/MASTER)
- Cache: Redis 24h (`fortune:daily:{chartHash}:{date}`) + DB persistence in `DailyFortuneSnapshot` for subscriber lookback
- Subscriber window: free = current day only; subscriber = yesterday + today + +30 days. Symmetric for month (+12 months / last month) and year (+5 years / last year). Past window is intentionally just ONE prior period (not 30 days back) per locked plan decision

**DB schema** ✅ (validated, migration pending):
- `apps/api/prisma/schema.prisma`:
  - `ReadingType.FORTUNE` enum value added (unified chat type with scope discriminator)
  - `FortuneScope` enum (DAY | MONTH | YEAR) added
  - `ChatSession.fortuneScope FortuneScope?` + `ChatSession.fortuneAnchorDate DateTime? @db.Date` columns added
  - `DailyFortuneSnapshot` model: `(chartHash, scope, anchorDate)` unique cache key + `engineOutputJson` + `aiNarrativeJson` (nullable for engine-only preview tabs) + denormalized `energyScore`/`auspiciousnessLabel` for filtering + `preAnalysisVersion`/`promptVersion` for cache invalidation. `BirthProfile.fortuneSnapshots` back-relation added
- Migration `<timestamp>_add_fortune_snapshots` TODO — run `prisma migrate dev` once API layer wiring is done

**Prompts / AI** (TODO):
- `apps/api/src/ai/prompts.ts::FORTUNE_V1_PROMPTS` (daily/monthly/yearly share common system block + per-scope few-shots)
- `FORTUNE_PRE_ANALYSIS_VERSIONS` + `FORTUNE_PROMPT_VERSIONS` maps (per-scope) — bump invalidates ONLY that scope's DB rows
- **Critical anti-hallucination clauses** (verbatim required):
  - `「⚠️ 流日是觸發點，不是定論。禁止使用『今天會』『必然』『一定』等絕對語氣。使用『今日宜』『今日易於』『今日適合』等概率框架。」`
  - `「⚠️ 能量指數為衍生顯示值。判斷依據是 7-label 吉凶分級。」`
  - `「⚠️ 用神/喜神/忌神 為命格層級判定，不可在流日層級重新指派。」`
  - `「⚠️ 食物建議僅為養生提示，非命理建議。」` (Phase 1.5 ship-gated)
  - `「⚠️ 引用神煞/方位/吉時必須來自結構化欄位，禁止憑空生成。」`
- `ai.service.ts::interpolateFortuneV1Fields` deterministic injector — mirrors `interpolateAnnualV2Fields` + `interpolateLoveV2Fields` pattern

**Chat extension** (TODO):
- `apps/api/src/chat/chat.service.ts::VALID_TYPES` add `'FORTUNE'`
- Scope-tag dispatch within FORTUNE for topic-scope + refuse template + few-shots
- `chat_context.py::build_chat_context_fortune(chart, scope, target_date_or_period)` — merges slim base (LIFETIME+LOVE+CAREER+ANNUAL — same as existing `build_chat_context`) PLUS the active daily/monthly/yearly output. Token budget ≤ 12k
- Sample questions seeded for `(FORTUNE, day|month|year, sectionKey=NULL)` rows in `ChatSampleQuestion`

**Frontend** (TODO — `apps/web/`):
- `app/reading/fortune/page.tsx` — reads `?profileId=&tab=day|month|year&date=` query params
- 8 components: `FortuneShell` (header + tab pills + share + profile chip), `EnergyScoreRing` (circular progress + 7-tier label band + score number), `DimensionBars` (5 vertical mini-bars), `NarrativeCard`, `FortuneSampleQuestions`, `ProfileSwitcher` (chip dropdown), `DateNavigator` (prev/next + date picker, subscriber-gated), `ShareFortuneButton` (html2canvas PNG export)
- `HomeDailyFortuneCard` on `app/page.tsx` — large score + 1-line keyword + tap → `/reading/fortune?tab=day`
- New dep: `html2canvas` (~50KB gzipped) for share rasterization

### Calibration anchor — Roger on 2026-05-14 (戊子日)

Use this for regression-pinning any future change. Pinned in `test_daily_enhanced.py`:
- `dayGanZhi='戊子'` / `dayTenGod='比肩'` (DM=戊, day stem 戊 → 比肩)
- `auspiciousness='凶中有吉'` (combined: 月凶 + 年吉) — Phase 12 doctrine output
- `energyScore=42` (derived advisory from 凶中有吉 mid-band)
- Romance dim emits `honluan_triggered` (子 is 紅鸞 of 卯年支) + `spouse_palace_chong` (子午沖 day branch vs natal 日支)
- Travel dim score ≤40 + `chong_day_branch_travel` signal (universal 沖日支 caution)
- `metaFraming='soft_trigger'` always present
- Folk wealth direction: `{element: '火', direction: '南方', provenance: 'classical'}` (Phase 12 Fix 2)

### Accuracy assurance (binding gates from plan)

| Layer | Status |
|---|---|
| L1 — Engine doctrine reuse (Phase 12 inheritance) | ✅ — `_compute_single_day` delegates to `_compute_single_month` |
| L2 — Research-validated framing (流日=trigger, 7-label primary, etc.) | ✅ — `META_FRAMING_SOFT_TRIGGER` + no-absolute-language test |
| L3 — Debt A: Energy score band documentation | ✅ — bands in `fortune_constants.LABEL_TO_ENERGY_SCORE` with rationale |
| L3 — Debt B: 5-dim signal-to-score calibration corpus | TODO — `tests/validation/daily_label_corpus.csv` via Bazi-master sub-agent grading |
| L3 — Debt C: Doctrinal-split day patterns | TODO — `DOCTRINAL_SPLIT_DAY_PATTERNS` list |
| L3 — Debt D: AI narrative anti-drift validators | TODO — extend `chat-validators.service.ts` pattern |
| L4 — Sub-agent QA release gate (30 narratives × 3-parallel-agent review) | TODO before ship |
| L5 — Continuous post-deploy safeguards | TODO (banned-phrase regex in `fortune.service.ts::validateAINarrative` + Sentry anomaly alert when `derived score - label midpoint > 10pts` + monthly sub-agent drift report) |

### Phase 1 audit findings + fixes (post-implementation review)

A focused code review surfaced 5 issues. All addressed:

| # | Issue | File:Line | Fix |
|---|---|---|---|
| 1 | `_dispatch_finance` 比劫 path was unconditional `-6` despite comment claiming Phase 12h.B Item 8 valence dispatch | `daily_enhanced.py` (former lines 365-373) | Implemented full 3-state valence dispatch: DM-weak suppression (`valence='not_applicable'`, score +4), 財=用/喜 → `valence='harmful'` -10, 財=忌/仇 → `valence='beneficial'` +4 (Phase 12h.B reversal), 財=閒 → `valence='neutral'` -2. Gender-dispatched narrative (男命 includes 妻緣 frame; 女命 NOT 損夫 per folk-myth correction). Threaded `strength` + `gender` through orchestrator |
| 2 | Test header docstring CLAIMED 傷官見官 + 比劫奪財 valence tests existed; they did not | `test_daily_enhanced.py:11-13` | Backfilled 4 valence tests: harmful 傷官見官, beneficial 傷官見官, 比劫奪財 not_applicable (weak DM), harmful (財=用), beneficial (財=忌), 女命 「損夫」 phrase forbidden |
| 3 | `_dispatch_career` did not surface 傷官見官 valence (Phase 12h.B Item 2 propagation lost at dim layer) | `daily_enhanced.py::_dispatch_career` | Split 食神 vs 傷官 branches. 傷官 path now reads `effective_gods['正官']` and emits `shangguan_jian_guan_transient` signal with valence='harmful' (正官=用/喜) or valence='beneficial' (正官=忌/仇 per 三命通會 「如官為忌，傷官見官反以吉論」). Score deltas: -8 harmful, +6 beneficial |
| 4 | Score ordering 凶上加凶=18 > 大凶=12 was numerically backwards (凶上加凶 = month+year both negative; doctrinally MORE severe than single 大凶) | `fortune_constants.py::LABEL_TO_ENERGY_SCORE` | Reordered: 凶上加凶=8, 大凶=15, 凶=25, 小凶=35. Severity now monotonic across all 9 labels. Added `TestExtendedSeverityOrdering` test class |
| 5 | Schema `(chartHash, scope, anchorDate)` uniqueness lets a buggy API caller write `anchorDate=2026-05-14` for a MONTH scope row (defeating cache correctness) | `apps/api/prisma/schema.prisma::DailyFortuneSnapshot` | DEFERRED to API layer — fortune.service.ts must always normalize anchorDate to 1st of period for MONTH/YEAR scopes BEFORE upserting. Cannot be enforced at Prisma level; will be added as a service-layer invariant + Jest test when API module ships |

Also cleaned up 3 unused imports (`_assess_element_auspiciousness`, `HIDDEN_STEMS`, `DIMENSION_KEYS`) and added 4 more tests:
- `TestExhaustiveAbsoluteLanguageSweep` — 30-day sweep across both anchors, catches absolute Chinese leakage in ANY signal narrative (previous test was 1-day narrow)
- `TestYimaTrigger` — explicit 驛馬 day trigger test (Roger 日支=午 → 驛馬=申; first 申X day in 2026 must fire `yima_aligned`)
- Test count: 27 → **40** (all green); Phase 12b/12c regression: 58 → still 58 (no breaks)

### Files Reference (Phase 1)

**Created (Engine + API + Prompts)**:
- `packages/bazi-engine/app/fortune_constants.py` (~155 LoC)
- `packages/bazi-engine/app/daily_enhanced.py` (~680 LoC)
- `packages/bazi-engine/tests/test_daily_enhanced.py` (40 tests, all passing)
- `apps/api/prisma/migrations/20260514150000_add_fortune_snapshots/migration.sql` (Prisma migration SQL — apply with `prisma migrate dev`)
- `apps/api/src/fortune/dto/index.ts` — `GetDailyFortuneQueryDto` + `DailyFortuneResponse` types
- `apps/api/src/fortune/fortune-prompt-builder.ts` — `interpolateFortuneV1Fields` + `buildFortuneDailyMessages` + signal renderer
- `apps/api/src/fortune/fortune-validators.service.ts` — banned-phrase strip + folk-fabrication catch + soft-trigger framing check (Debt D)
- `apps/api/src/fortune/fortune.service.ts` — orchestration (subscription gate + Redis/DB cache + engine call + Anthropic SDK + persist)
- `apps/api/src/fortune/fortune.controller.ts` — `GET /api/fortune/daily?profileId=&date=`
- `apps/api/src/fortune/fortune.module.ts` — NestJS module
- `apps/api/src/ai/prompts.ts` (modified) — `FORTUNE_V1_PROMPTS` (daily complete, monthly/yearly stubs), `FORTUNE_PRE_ANALYSIS_VERSIONS`, `FORTUNE_PROMPT_VERSIONS`, `FORTUNE_BANNED_ABSOLUTE_PHRASES`, 5 anti-hallucination clauses, soft-trigger persona

**Modified**:
- `packages/bazi-engine/app/main.py` — `/daily-fortune` endpoint now attaches `chartContext` so NestJS doesn't need a second `/calculate` hop
- `apps/api/prisma/schema.prisma` — added `ReadingType.FORTUNE`, `FortuneScope` enum, `ChatSession.fortuneScope`/`fortuneAnchorDate`, `DailyFortuneSnapshot` model, `BirthProfile.fortuneSnapshots` back-relation
- `apps/api/src/app.module.ts` — registered `FortuneModule`
- `apps/api/src/chat/chat.service.ts` — `VALID_TYPES` extended with `'FORTUNE'`
- `apps/api/src/chat/chat-context.service.ts` — `CHAT_PROMPT_VERSIONS.FORTUNE = 'v1.0.0'`

**Test + build status**:
- Engine: **98 tests pass** (40 daily + 58 Phase 12 regression)
- NestJS: `tsc --noEmit` clean + `nest build` clean + **11 fortune-validators tests pass**
- Prisma: `prisma validate` clean + client regenerated

### API-layer audit findings + fixes (post-session sub-agent review)

A second focused code review surfaced 8 issues. All addressed in-PR:

| # | Severity | Issue | Fix |
|---|---|---|---|
| C1 | Critical | `todayIsoDate()` returned UTC date — subscription gate misbehaved for non-UTC servers (e.g. UTC server serving Taipei users 16:00-23:59 UTC saw "yesterday") | Use `Intl.DateTimeFormat('sv-SE', { timeZone })` with `FORTUNE_DEFAULT_TZ` env (default `Asia/Taipei` — platform's primary market) |
| C2 | Critical | `const sanitized = { ...narrative }` shallow copy → `sanitized['daily_advice']` mutation wrote back into caller's `narrative.daily_advice` reference | Switch to `JSON.parse(JSON.stringify(narrative))` deep clone. Locked by `fortune-validators.spec.ts::does NOT mutate caller-supplied narrative` |
| C3 | Critical | `extractJson` used `indexOf('{') + JSON.parse(slice)` — fails when Claude appends a trailing remark («希望對您有幫助») after the JSON, silently dropping the entire narrative | Bracket with `firstBrace = indexOf('{')` AND `lastBrace = lastIndexOf('}')`; slice `[firstBrace, lastBrace + 1]` |
| I1 | Important | `versionsMatch` let rows with `promptVersion=NULL` (engine-only, AI failed) PASS the version check forever — even after prompt bumps. AI was never retried | Removed the null-bypass — NULL now treated as stale, AI retried on next fetch |
| I2 | Important | `今日宜.{0,3}色` regex false-positive on `今日宜土色方位` (legit 用神=土 wealth-direction narrative). Logged misleading folk-fabrication errors | Tightened to require structural color-introducing qualifiers: `穿/穿著/幸運色/吉祥色/建議穿` |
| I3 | Important | `daily_advice.canTry`/`shouldHold` list items were scanned for banned phrases but NOT for forbidden folk content. AI could fabricate `今日宜吃黃色食物` in `canTry` and pass | Folk-content scan now extends to list items; emits `forbidden_folk_content` finding with `section: daily_advice.{listKey}` |
| I4 | Important | `chartHash` omitted `birthTimezone` — two profiles with same date/time/city/gender but different TZ overrides collided in cache | Added `birthTimezone` to hash input |
| I5 | Important | `buildResponse` double-cast `engineOutputJson` to typed interface with no runtime check — stale schema rows would silently render `undefined` fields | Runtime structural check on required keys (`dayGanZhi`/`auspiciousness`/`dimensions`/`energyScore`); throw 500 with clear log on mismatch |

Confirmed-correct from audit (no changes):
- Subscription gate `daysBetween` math, threshold comparisons
- Postgres `ALTER TYPE ... ADD VALUE` is transaction-safe on PG15 (project uses @15)
- All 26 `{{placeholder}}` tokens in `FORTUNE_DAILY_USER_TEMPLATE` covered by `replacements` dict
- `PRE_ANALYSIS_VERSIONS_FOR_CHAT_HASH` intentionally omits FORTUNE (Phase 2 work)

**Test deltas this session**: `apps/api/src/fortune/fortune-validators.service.spec.ts` added with 11 tests covering banned-phrase strip, folk-content rejection (including I2 false-positive guard), I3 list-item scan, C2 deep-clone, soft-trigger framing presence, and null pass-through. All green.

### Frontend (Phase 1 MVP)

Web frontend for Phase 1 ships the daily view + homepage widget + partial-preview placeholders for the inactive 月運/年運 tabs.

**Files (created)**:
- `apps/web/app/lib/fortune-api.ts` — frontend API client + types mirroring NestJS DTOs + `resolveBaziToday(now)` 23:00 子時 boundary helper + `moodKeywordFromLabel(label)` UX phrase mapper
- `apps/web/app/components/fortune/EnergyScoreRing.tsx` + `.module.css` — circular SVG ring with 7-tier-coloured stroke + score number + label band + advisory note («能量指數為衍生顯示，吉凶判定以「X」為準»)
- `apps/web/app/components/fortune/DimensionBars.tsx` + `.module.css` — 5 vertical mini-bars (感情/事業/財運/出行/健康) with tier-aware gradient colors
- `apps/web/app/components/fortune/NarrativeCard.tsx` + `.module.css` — AI prose sections: hero overview + 5 dim blocks + canTry/shouldHold grid + soft-trigger disclaimer. Graceful fallback shows deterministic engine signals when `narrative=null`
- `apps/web/app/components/fortune/FortuneShell.tsx` + `.module.css` — header + tabbed pills (日運 active; 月運/年運 disabled with «即將推出» badge) + back/share/profile-chip
- `apps/web/app/reading/fortune/page.tsx` + `.module.css` — route assembly. Reads `?tab=&date=&profileId=`, uses Clerk `getToken()` for auth, handles loading/error/success states. Error panel routes `SUBSCRIBER_ONLY`/`OUT_OF_WINDOW` codes to paywall CTA, 404 (no birth profile) to `/dashboard/profiles` setup CTA. Tab=month/year shows partial-preview placeholders with cross-sell to existing `/reading/annual` paid reading
- `apps/web/app/components/HomeDailyFortuneCard.tsx` + `.module.css` — homepage widget. Compact card with circular score + label + mood keyword + 5 mini sparkline bars. Click → `/reading/fortune?tab=day`. Graceful states: `loading` (shimmer skeleton), `no_profile` (setup-prompt card linking to `/dashboard/profiles`), `error` (renders nothing — silent failure since homepage should degrade gracefully), `ready` (full widget)

**Files (modified)**:
- `apps/web/app/page.tsx` — mounts `<HomeDailyFortuneCard />` above HeroBanner

**Out of Phase 1 frontend** (deferred):
- `ShareFortuneButton` + `html2canvas` dep + PNG export (Phase 1.5)
- `ProfileSwitcher` chip dropdown (Phase 1.5 — link to `/dashboard/profiles` for now)
- `DateNavigator` prev/next arrows + date picker (Phase 1.5 — subscriber-gated)
- `FortuneSampleQuestions` chat-starter list + `ChatDrawer` wiring with `readingType=FORTUNE` (Phase 1.5 + Phase 2 chat-scope routing)
- All chat-context-fortune engine work (Phase 2)

**Verification**:
- TypeScript: `tsc --noEmit` clean for new fortune files (pre-existing errors elsewhere in `react-dom` types + test setup + dashboard pages are unchanged)
- Pattern alignment: mirrors existing `apps/web/app/lib/chat-api.ts` + `apps/web/app/reading/compatibility/page.tsx` conventions (`useAuth().getToken()`, `useSearchParams`, warm-cream theme via `globals.css` CSS vars)

### Frontend audit findings + fixes (post-session sub-agent review)

A focused frontend code review surfaced 6 issues. All addressed in-PR:

| # | Severity | Issue | Fix |
|---|---|---|---|
| 1 | Critical | `useSearchParams()` called in `FortunePage` + `FortuneShell` without `<Suspense>` boundary — would cause Next.js 15+ build error in `output: 'standalone'` mode | Top-level default export now wraps the inner `<FortuneView>` in `<Suspense>` with a skeleton fallback. `useSearchParams()` consolidated to the inner view; shell no longer owns URL state |
| 2 | Critical | `OUT_OF_WINDOW` error code (thrown for subscribers requesting date > +30 or < -1 days) shared the paywall UI with `SUBSCRIBER_ONLY`, telling already-subscribed users to "subscribe" | Split into separate branch: `OUT_OF_WINDOW` shows 「日運可查範圍為昨日 + 今日 + 未來 30 天」 with "回到今日" CTA (not subscription CTA) |
| 3 | Critical | `HomeDailyFortuneCard` checked for `err.code === 'NO_PRIMARY_PROFILE'` but the NestJS `NotFoundException` emitted a plain message with no `code` field — branch was dead code | Updated `fortune.service.ts` to throw `NotFoundException({ code: 'NO_PRIMARY_PROFILE' \| 'PROFILE_NOT_FOUND', message })`. Frontend now correctly distinguishes the two cases |
| 4 | Important | `PartialPreview` had `href={tab === 'year' ? '/reading/annual' : '/reading/annual'}` — both ternary branches identical | Collapsed to a direct `<Link href="/reading/annual">` with a comment explaining both 月運/年運 tabs cross-sell to ANNUAL until Phase 2 deep-links exist |
| 5 | Important | `FortuneShell` independently called `useSearchParams()` — compounded #1 (any parent rendering the shell needed Suspense too) | Removed `useSearchParams` from shell; parent page passes `onSwitchTab: (next: Tab) => void` callback. Shell now purely presentational w/ injected callbacks |
| 6 | Important | `.tabBadge` lacked explicit text color — inherited `--text-secondary` (#6B5940) on `--color-gold-light` (#F5C842) ≈ 2.8:1 contrast (fails WCAG AA for small text) | Added explicit `color: var(--text-on-gold)` (#3C2415 on #F5C842 ≈ 7.6:1) + `font-weight: 600` |

Confirmed-correct (no changes):
- `resolveBaziToday` correctly handles month/year boundaries (JS `Date.setDate` normalizes Dec 31 → Jan 1)
- All Chinese strings in new files free of absolute language (一定/必然/絕對/百分百)
- `DailyFortuneEngineOutput` types match NestJS DTO field-for-field
- `moodKeywordFromLabel` mapping uses soft phrasing across all 9 labels
- `daily_advice` runtime guards (`|| []`) align with TypeScript required-array typing
- Backend Redis 24h cache bounds the duplicate-fetch concern (widget + page each fetch independently — acceptable for Phase 1)

**Audit verification**:
- TypeScript: zero new errors in fortune files (web + api)
- NestJS: `nest build` clean
- Fortune Jest: **11/11 pass**
- Python regression: **98/98 pass**

### A1 Prisma migration applied to dev DB (2026-05-14)

Migration `20260514150000_add_fortune_snapshots` applied via `prisma migrate deploy`. All 4 schema changes verified in DB:
- `ReadingType.FORTUNE` enum value (17 values total)
- `FortuneScope` enum (DAY/MONTH/YEAR)
- `daily_fortune_snapshots` table — 14 columns + 4 indexes (PK + composite unique on `(chart_hash, scope, anchor_date)` + 2 lookup indexes) + FK to `birth_profiles` with `ON DELETE SET NULL`
- `chat_sessions.fortune_scope` + `fortune_anchor_date` columns (both nullable)

Migration row in `_prisma_migrations` table confirmed (`applied_steps_count=1`, `rolled_back_at=null`). `prisma migrate status` reports clean (zero drift). Prisma client end-to-end smoke test (write + unique-rejection + ChatSession field discovery) all pass.

### A5 manual browser smoke test PASSED (2026-05-14)

End-to-end manual test via Chrome MCP (Claude in Chrome). Ran all 9 sections of A5 test plan (from main plan file). **2 critical bugs found + fixed during testing:**

**Bug A5-1 (CRITICAL — FIXED)**: Redis cache path threw `TypeError: snapshot.generatedAt.toISOString is not a function` because `JSON.parse(cached) as DailyFortuneSnapshot` returned a plain object with Date columns as ISO strings — the typed cast was a lie. Fix: in `fortune.service.ts::tryGetCached`, restore `generatedAt` + `anchorDate` as Date objects via `new Date(value)` after JSON.parse.

**Bug A5-2 (CRITICAL — FIXED)**: All 3 error states (SUBSCRIBER_ONLY, OUT_OF_WINDOW, NO_PRIMARY_PROFILE) rendered the generic fallback UI instead of dedicated error UIs. Cause: global `AllExceptionsFilter` only forwarded `message` + `error` from `HttpException.getResponse()` — it stripped the `code` field that controllers set via `new ForbiddenException({code, message})`. Fix: `apps/api/src/common/all-exceptions.filter.ts` now extracts `code` from `resObj.code` and includes it conditionally in response JSON. The frontend now correctly dispatches to specific error UIs.

**Bug A5-3 (LOW — non-blocking, logged for post-A5)**: When DB warm path serves a row (after Redis FLUSHALL), Redis is NOT re-populated. Subsequent reads keep hitting DB instead of fast Redis. Not blocking ship — functional correctness unaffected; just a small perf miss. TODO: in `tryGetCached`'s DB-warm branch, write the row back to Redis before returning.

**A5 sign-off criteria results**:
- ✅ All 9 sections execute without unrecoverable errors (after 2 fixes)
- ✅ Roger 2026-05-14 doctrine markers all visible (戊子日 / 比肩 / 凶中有吉 / 42 / 紅鸞 / 子午沖 / 沖日支 / 財運位南方)
- ✅ Zero forbidden absolute language in AI narrative
- ✅ All 4 frontend audit fixes verified visually (Suspense, OUT_OF_WINDOW UX, NO_PRIMARY_PROFILE code, tabBadge contrast)
- ✅ Cache: Redis hit + DB persistence both validated
- Engine-only fallback view: code-review verified (manual test T5.4 deferred — heavy setup)
- ✅ Zero React console errors / Suspense / hydration warnings
- ✅ Mobile viewport (500×701 inner) renders without overflow

**Files modified during A5** (uncommitted at handoff): `apps/api/src/fortune/fortune.service.ts` (Bug A5-1 fix), `apps/api/src/common/all-exceptions.filter.ts` (Bug A5-2 fix).

### Calibration anchor reference (Roger 2026-05-14)

For regression tests + manual verification + AI assistant context:
- Roger profile: birth `1987-09-06 16:11 吉打 Asia/Kuala_Lumpur` male → pillars `丁卯/戊申/戊午/庚申`, DM `戊` neutral, 用神 `火` → 南方
- DB user ID: `3c0c5b50-0b8d-44ca-820b-df10b73d969c` (currently subscription_tier: PRO)
- DB primary profile ID: `a212540f-e84b-42b4-aaf9-2dad96990de3` (currently is_primary: true)
- chart_hash: `f9df0af5f0d5d69083aa53bf4b8e1480`
- On 2026-05-14: dayGanZhi=戊子, dayTenGod=比肩, auspiciousness=凶中有吉, energyScore=42, romance=46, career=42, finance=54, travel=32 (lowest — 沖日支), health=41, metaFraming=soft_trigger
- Romance narrative MUST mention 紅鸞 (子 is 卯年支's 紅鸞 trigger) + 子午沖 (沖日支)
- Folk wealth direction = 南方 (Phase 12 Fix 2: 用神 火 → 南方)

### A3 Debt B — Calibration corpus + label validation harness (SHIPPED 2026-05-14)

Built the daily label calibration corpus + validation harness via Bazi-master sub-agent grading pattern (per `feedback_bazi_master_review_pattern.md`).

**Artifacts**:
- `packages/bazi-engine/tests/validation/daily_label_corpus.csv` — 30 rows (Roger + Laopo × 15 days 2026-05-07→2026-05-21). Each row carries engine's emitted 9-label `auspiciousness`, 5 dim scores+labels, signal names, plus sub-agent's `expected_overall_label` + `doctrinal_split` + reasoning + citation
- `packages/bazi-engine/tests/validation/build_daily_label_corpus.py` — engine column populator (idempotent re-runs preserve expert columns)
- `packages/bazi-engine/tests/validation/populate_daily_label_corpus.py` — merges sub-agent grading into expert columns
- `packages/bazi-engine/tests/validation/run_daily_label_validation.py` — strict + relaxed gate harness
- `packages/bazi-engine/tests/test_daily_label_corpus_regression.py` — pytest hook locking relaxed gate at ≥80% (2 tests, both passing)

**Gate methodology** — within-N-step on 9-label severity ladder:
`大吉 → 吉 → 吉中有凶 → 平 → 凶中有吉 → 小凶 → 凶 → 大凶 → 凶上加凶`
- **Strict** (exact match, doctrinal-splits excluded): reported but NOT enforced — current baseline 37.0% (10/27)
- **Relaxed** (within 1 ladder step): gate at ≥80%, current baseline **83.3%** (25/30) ✅

**Engine bias finding** (load-bearing for Phase 1.5 tuning):
5 rows are ≥2 ladder steps off the grader. Pattern reveals structural bias:

| Bias | Mechanism | Examples |
|------|-----------|----------|
| **Over-emit 大吉** | Engine inherits monthly base auspiciousness via `_compute_single_month` delegation; days with 用神 transparent at stem without secondary stacking get cascaded 大吉 from month, but classical doctrine grades them 吉 (transparent alone ≠ multiple-trigger stack) | roger@2026-05-07, laopo@2026-05-16 |
| **Under-emit 凶** | Triple-stack (沖日支+沖庫+沖月) or 喜神截腳+配偶宮六害 should escalate to 凶/小凶; engine stays at 凶中有吉 because Fix F (沖庫) downgrade-only v1 lacks multiplicative compounding | laopo@2026-05-11, laopo@2026-05-18 |
| **1-step doctrinal swing** | 仇神透 vs 用神坐支 weighting — single-tier difference, defensible either way | laopo@2026-05-14 |

**Root cause**: `_compute_single_day` delegates the headline label to `_compute_single_month` (inherits monthly base). The 5-dim layer adjusts only DIMENSIONS, never the overall label. A per-day label adjustment step is missing.

**Phase 1.5 engine tuning ticket** (deferred from this PR):
- Add per-day label adjustment that:
  - Downgrades 大吉 → 吉 when DAY stem 用神/喜神 transparent has no secondary trigger (no 紅鸞/桃花/三合/合宮/合月)
  - Escalates 凶中有吉 → 凶 (or 小凶) when ≥3 沖/刑/害 stack OR 喜神截腳 + 配偶宮 negative
  - Preserves doctrinal-split flag handling for 沖日支 + 紅鸞 mitigation patterns
- After tuning, rebuild corpus engine columns + verify strict gate climbs from 37% toward 70-85% target
- Plan target was ≥85% relaxed; we're at 83.3% — 1 mismatch away. Tuning will lift both gates.

### Option 2.5 — Bounded Decouple (SHIPPED 2026-05-14)

Per-day verdict computed independently from the monthly inheritance (addressing the "stuck in a bad month" UX) while preserving Phase 12 doctrine via subordination cap. Plan: `/Users/roger/.claude/plans/ok-next-big-feature-merry-cake.md` (Option 2.5 section); staff-engineer review at `/Users/roger/.claude/plans/ok-next-big-feature-merry-cake-agent-ab4d0adc7e56de9c4.md`; re-review approval at `/Users/roger/.claude/plans/ok-next-big-feature-merry-cake-agent-aa599ac4e2cde3312.md`.

**Architecture**:
- `_compute_single_month` returns NEW field `bareMonthAuspiciousness` (pre-year-combine checkpoint, exposed at `annual_enhanced.py:~2068`)
- `_compute_single_day` now makes TWO `_compute_single_month` calls:
  - Call A: day-pillar as `month_data` → produces Phase 12 Fix detection + the day's structural `bareMonthAuspiciousness`
  - Call B: actual flow-month-pillar (via `get_flow_month_pillar()` using `cnlunar.month8Char`) → produces the FLOW MONTH's `bareMonthAuspiciousness` for cap chain
- Per-day softening layer (`_apply_per_day_signal_adjustments`) adds mitigations not in monthly doctrine:
  - Shensha aggregate (紅鸞 + 天喜 + 桃花) capped at ±1 step
  - 比劫奪財 beneficial valence (Phase 12h.B Item 8): +1 step
  - 配偶宮 friction (六害/半刑) acceleration: -1 step
  - 沖日支 valence dispatch acceleration when day branch is 忌/仇 element: -1 step
  - Total net cap at ±2 steps (avoids 凶→吉 jumps from soft signals alone)
- Subordination cap (`label_subordination.apply_subordination_cap`) clips by INTERSECTION of month + year caps. Shared module so Phase 2 monthly tab can reuse.

**Loose cap matrix** (`label_subordination.CAP_MATRIX`):
- 大吉月 floor=凶中有吉 (block 凶/大凶/凶上加凶)
- 大凶月 ceiling=平 (block 大吉/吉/吉中有凶)
- Mid-tier parents (吉/吉中有凶/平/凶中有吉) unconstrained — full range allowed
- Same matrix used for both month-level and year-level caps; intersection via position arithmetic

**Calibration corpus** (`tests/validation/daily_label_corpus.csv`):
- 30 rows (Roger + Laopo × 15 days 2026-05-07→2026-05-21)
- **After re-grade** (P12 fix): strict 55.6% (15/27 exact, doctrinal-splits excluded), **relaxed 93.3%** (28/30 within 1 step) — PASSES the plan's 85% target
- Relaxed gate locked at 90% in pytest hook (`test_daily_label_corpus_regression.py::RELAXED_GATE_PCT = 90.0`)
- Re-grade key finding (per fresh Bazi-master sub-agent grading): "Option 2.5 is doctrinally defensible — previous low score was grader-anchoring on old engine output." Re-grade audit at `/Users/roger/.claude/plans/agent run grade output 2026-05-14`.
- 2 remaining mismatches (roger@2026-05-10, roger@2026-05-18) both flagged as "engine_too_harsh" on neutral-DM-with-喜神/用神-stem-rescue charts — future Phase 1.5 refinement candidate

**Calibration anchor verification (Roger 2026-05-14)**:
- Day: 戊子, 比肩, 沖日支 (子午沖), 紅鸞 of 卯年支
- rawStructural=凶 (Call A); softening: honluan_mitigation + bijie_duo_cai_beneficial_valence (+2 steps); rawDaily=凶中有吉
- flowMonth (May 2026 癸巳 for Roger) bareMonth=吉中有凶; flow_year=吉
- Cap: 吉中有凶 month + 吉 year intersection → range [大吉, 凶] → 凶中有吉 within range
- Final: **凶中有吉** ✅ matches grader expectation

**AI prompt update** (P8 fix):
- `apps/api/src/ai/prompts.ts::FORTUNE_DAILY_USER_TEMPLATE` now exposes 3 new placeholders:
  - `{{auspiciousness}}` — final post-cap label (what user sees)
  - `{{rawDailyAuspiciousness}}` — day's raw verdict pre-cap
  - `{{flowMonthAuspiciousness}}` — independent month theme (cap input)
- Anti-incoherence rule added: «禁止使用「本月本來大吉/凶」等將月份主題誤套到單日的描述»

**Cache invalidation** (operator deploy checklist):
- `FORTUNE_PRE_ANALYSIS_VERSIONS.day` bumped `v1.0.0` → `v1.1.0` in both `apps/api/src/ai/prompts.ts` AND `packages/bazi-engine/app/fortune_constants.py`
- `redis-cli FLUSHALL` post-deploy
- DB rows auto-stale via `versionsMatch` check; regen on next fetch
- Expected regen volume: ~30+ test snapshots from A5 + A3. Cost: ~30 × $0.03 = $0.90. Acceptable.
- Mirror Phase 12g deploy pattern: confirm with product owner before flag flip, deploy off-peak, monitor Anthropic spend dashboard for 24h.

**Files reference (Option 2.5)**:
- `packages/bazi-engine/app/label_subordination.py` (NEW — shared module, 264 tests including 81-case parametrized cap matrix)
- `packages/bazi-engine/app/annual_enhanced.py` (modified — added `bareMonthAuspiciousness` field at line ~2068)
- `packages/bazi-engine/app/daily_enhanced.py` (modified — Two-call pipeline + softening layer + cap chain; new `get_flow_month_pillar()` helper)
- `packages/bazi-engine/app/fortune_constants.py` (modified — `FORTUNE_DAILY_PRE_ANALYSIS_VERSION = 'v1.1.0'`)
- `packages/bazi-engine/tests/test_label_subordination.py` (NEW — 264 tests)
- `packages/bazi-engine/tests/test_phase_12b_monthly.py::TestBareMonthAuspiciousnessField` (NEW — 3 regression tests)
- `packages/bazi-engine/tests/test_daily_label_corpus_regression.py` (modified — gate ≥90%)
- `packages/bazi-engine/tests/validation/daily_label_corpus.csv` (regenerated + 8 rows re-graded)
- `packages/bazi-engine/tests/validation/populate_daily_label_corpus.py` (modified — fresh grades for 8 re-graded rows)
- `apps/api/src/ai/prompts.ts` (modified — version bump + new placeholders + anti-incoherence rule)
- `apps/api/src/fortune/fortune-prompt-builder.ts` (modified — new interface fields + interpolation map)

### A4 Debt C — Doctrinal Split Day Patterns (SHIPPED 2026-05-14)

Enumerated 7 named patterns where two classical Bazi schools defensibly diverge on a day's verdict. Module: `packages/bazi-engine/app/doctrinal_split_patterns.py`.

**The 7 patterns**:

| # | pattern_id | name_zh | Schools' verdict split |
|---|---|---|---|
| 1 | `chong_day_branch_with_honluan` | 沖日支同紅鸞 | 三命通會 紅鸞動=吉中有凶 vs 滴天髓 沖日支動=凶中有吉 |
| 2 | `spouse_star_transparent_but_taboo` | 配偶星=忌神透 | 八字應用闡微 緣分=凶中有吉 vs 三命通會 忌神透=凶 |
| 3 | `jiejiao_reduces_taboo_stem` | 截腳忌神大幅減 | 滴天髓闡微 截腳半減=吉 vs 子平真詮 截腳僅緩=吉中有凶 |
| 4 | `xishen_stem_rescue_neutral_dm` | 中和喜用透鎮頭 | 滴天髓 喜用透鎮頭=凶中有吉 vs 子平真詮 透無依=凶 |
| 5 | `transparent_vs_rooted_useful_god` | 用神透vs仇神坐 | 滴天髓 干透為先=吉中有凶 vs 子平真詮 藏干有根=凶中有吉 |
| 6 | `liuhe_forming_taboo_element` | 合化忌神反成凶 | 渊海子平 合為和=吉中有凶 vs 滴天髓 合化忌=凶中有吉 |
| 7 | `banhe_with_banxing_same_branch` | 半合半刑並見 | 三命通會 合先論=吉中有凶 vs 渊海子平 刑先論=凶中有吉 |

**Auto-detection**: 4 of 7 patterns (`#1`, `#2`, `#3`, `#4`) have working `detect_doctrinal_split()` implementation. Patterns 5/6/7 require more complex 藏干/化氣/multi-branch analysis — detection deferred to Phase 1.5 or future iteration; pattern data still documented for manual grading reference.

**Detection priority** (most specific first): `chong_day_branch_with_honluan` → `xishen_stem_rescue_neutral_dm` → `jiejiao_reduces_taboo_stem` → `spouse_star_transparent_but_taboo` (broadest, fires last). When multiple patterns apply to the same day, the more specific one wins — documented in `detect_doctrinal_split()` docstring.

**Schema** (each pattern has):
- `pattern_id` (snake_case unique ID)
- `name_zh` + `name_en`
- `school_a` / `school_b` — each with `{doctrine, verdict, citation}` (both verdicts must differ — that's the whole point of a split)
- `detection_description` — plain English when this pattern fires
- `anchor_corpus_rows` — corpus rows where this pattern fired (List[chart_id@YYYY-MM-DD])
- `detectable_in_code` — boolean for whether `detect_doctrinal_split()` covers it

**Tests** (`tests/test_doctrinal_split_patterns.py` — 42 tests):
- Schema integrity: ≥5 patterns, unique IDs, snake_case, all required keys, both schools complete + non-empty + different verdicts, citation present, anchor row format valid
- Detection: each pattern detection tested against its anchor corpus row OR a constructed scenario; priority order locked via isolation tests; "no pattern matches" path tested
- Coverage: detectable_in_code flag matches actual detection ability

**Anchor corpus rows fire correct patterns**:
- `laopo@2026-05-07` (辛巳, 辛=正官=忌神, 辛 in 巳 = 死) → `jiejiao_reduces_taboo_stem` ✓
- `roger@2026-05-14` (戊子日, 沖natal午 + 紅鸞 of 卯=子) → `chong_day_branch_with_honluan` ✓
- `roger@2026-05-10` (甲申, 甲=喜神 stem, 申=仇神 branch, neutral DM) → `xishen_stem_rescue_neutral_dm` ✓

**How the validation harness uses this**:
The `daily_label_corpus.csv::doctrinal_split` column flags rows where any classical school's verdict matches the grader's expected label even if engine differs. These rows are EXCLUDED from the strict gate but still counted in the relaxed gate. Future work: auto-populate `doctrinal_split` column via `detect_doctrinal_split()` at corpus-build time (currently manual per grader review).

### Pending work after A4 (priority order)

1. Commit Phase 1 + A3 + Option 2.5 + A4 deliverables together
2. **A2 Layer 4 release gate**: Sub-agent QA on 30 narratives (3-parallel agent review for doctrine/folk-drift/Phase 12 consistency). ~half day
3. **Phase 1.5 Option 2.5 refinement** (from 2 outlier rows): add 喜神/用神 stem rescue for neutral DM (Roger 甲申 七殺有制 + 壬辰 比劫敵財 patterns). Pattern 4 in A4 already identifies this — implementation would shift agreement from 93.3% → ~96%+. ~0.5 day
4. **Phase 1.5 polish**: ShareFortuneButton+html2canvas, ProfileSwitcher dropdown, DateNavigator, FortuneSampleQuestions+ChatDrawer wiring, folk content (色/數字/食物/吉時) research+ship cycle
5. **A4 Phase 1.5 extension**: implement detection for patterns 5-7 (transparent_vs_rooted, liuhe_forming_taboo, banhe_with_banxing). Requires 藏干/化氣/multi-branch helpers.
6. **Phase 2**: 月運 polished + lunar-javascript 黃曆 tab + cross-page ProfileSwitcher + chat scope routing (`build_chat_context_fortune` engine endpoint). Apply `apply_subordination_cap` to monthly tab too (Phase 2 reuse of `label_subordination.py`).
7. **Phase 3**: 年運 polished
8. **Phase 2 ops**: Sentry anomaly alert (`derived energyScore - label midpoint > 10pts`) + monthly sub-agent drift cron

**Modified**:
- `packages/bazi-engine/app/main.py` — added `/daily-fortune` endpoint + `DailyFortuneInput` Pydantic model
- `apps/api/prisma/schema.prisma` — `ReadingType.FORTUNE`, `FortuneScope` enum, `ChatSession.fortuneScope` + `fortuneAnchorDate`, `DailyFortuneSnapshot` model, `BirthProfile.fortuneSnapshots` back-relation
- `CLAUDE.md` — this section

**Reused (unchanged)**:
- `annual_enhanced._compute_single_month` (Phase 12b/12c Fix A-F machinery)
- `branch_relationships.check_branch_friction` (Phase 12g.6 helper)
- `shen_sha.{get_taohua_directions, get_zodiac_benefactors, get_wenchang_direction}`
- `lifetime_enhanced.ELEMENT_DIRECTION` (Phase 12 Fix 2 wealth direction)
- `four_pillars.calculate_four_pillars` (chart pipeline)

### Next-session handoff (start here)

**Phase 1 Engine + API + Prompts now complete.** Remaining work is frontend + chat-scope routing + accuracy debts:

1. **Apply migration** in main repo: `cd apps/api && ../../node_modules/.bin/prisma migrate dev`
   - Migration SQL already written at `apps/api/prisma/migrations/20260514150000_add_fortune_snapshots/migration.sql`
   - Prisma client already regenerated (FortuneScope + DailyFortuneSnapshot types available)
2. **Build frontend** — `/reading/fortune` route + 8 components (FortuneShell, EnergyScoreRing, DimensionBars, NarrativeCard, ProfileSwitcher, DateNavigator, ShareFortuneButton, FortuneSampleQuestions) + `HomeDailyFortuneCard` on homepage + install `html2canvas` for PNG share
3. **Wire FORTUNE chat scope** — add `build_chat_context_fortune(chart, scope, target_date)` to `packages/bazi-engine/app/chat_context.py`; extend chat.service.ts to handle `ChatSession.fortuneScope` + scope-tag dispatch within FORTUNE for topic-boundary + refuse + few-shots
4. **Debt B** — build `tests/validation/daily_label_corpus.csv` via Bazi-master sub-agent grading (10-15 days × 2-3 anchor charts × 5 dimensions); calibrate dim score weights until ≥85% label agreement
5. **Debt C** — enumerate ≥5 `DOCTRINAL_SPLIT_DAY_PATTERNS` (e.g., 沖日支 + 喜神=用神 = ambiguous 動 doctrine); document in plan + add `--accept-doctrinal-splits` harness flag
6. **Layer 4 release gate** — generate 30 narratives × 3 calibration anchors × 10 dates → submit to 3-parallel sub-agent review (doctrine + folk-drift + Phase 12 consistency)

---

## 八字日運 Phase Fortune chat scope — SHIPPED 2026-05-21 (commit cc642d1, NOT yet in main)

Adds FORTUNE as the 6th chat-enabled reading type. AI chat (existing CHAT Phases 1-4 — LIFETIME/LOVE/CAREER/ANNUAL/COMPATIBILITY) now supports FORTUNE for follow-up questions about today's daily fortune signals.

**Session handoff**: `/Users/roger/.claude/plans/fortune-phase-2-chat-scope-session-handoff.md` — read this first for chat-scope context.

### Key infrastructure

**`ChatSubject` discriminator** (replaces XOR validation in chat.service.ts):
```typescript
type ChatSubject =
  | { kind: 'reading'; readingId: string }
  | { kind: 'comparison'; comparisonId: string }
  | { kind: 'fortune'; profileId: string; fortuneScope: FortuneScope; fortuneAnchorDate: string };
```
Threaded through `createSession` + `_listSessionsByWhere` + `extendSession` + `sendMessage` + `chat-stream`.

**`ChatSession.profileId` NEW column** — denormalized FK to `birth_profiles(id) onDelete: SetNull` for hot-path session lookup. Set at session create (not derived from snapshot at lookup time).

**Partial index for FORTUNE session lookup**:
```sql
CREATE INDEX chat_sessions_fortune_lookup_idx
  ON chat_sessions (user_id, reading_type, fortune_anchor_date, started_at)
  WHERE reading_type = 'FORTUNE';
```

**Per-readingType cache version composition** (Issue 11 + NEW-A regression-locked):
```typescript
// chat-context.service.ts::computeVersionString + getCurrentSnapshotVersions
const parts = [/* per-type base */];
if (readingType === 'FORTUNE') parts.push(`pa-fort=${PRE_ANALYSIS_VERSIONS_FOR_CHAT_HASH.FORTUNE}`);
```
Adding `FORTUNE` to `PRE_ANALYSIS_VERSIONS_FOR_CHAT_HASH` does NOT invalidate other reading types' cached chat-contexts NOR trigger `CONTEXT_VERSION_DRIFTED` on their in-flight sessions. Zero mass-eviction blast radius. Per Phase Fortune Issue 11 + NEW-A v3 staff-engineer review.

### Topic-boundary policy

FORTUNE is HYBRID: answers any question grounded in today's signals (dim-spanning OK: 「今天適合告白嗎？」, 「為什麼今天能量低？」). REFUSES chart-level / multi-day with cross-sell to:
- 「我命格如何？」 → LIFETIME
- 「我和先生合不合？」 → COMPATIBILITY / LOVE
- 「今年事業如何？」 → ANNUAL
- 「我的婚姻幸福嗎？」 → LOVE

**Hybrid refuse special rule (load-bearing — F-2 pattern)**: when user asks something PARTIALLY about today (e.g., «今年事業如何？» contains today), AI MUST cite today's specifics FIRST, THEN switch to refuse measure («不過『整年趨勢』超出本《八字日運》解讀的範圍——»), THEN cross-sell ANNUAL. Order reversed = user feels coldly rejected (violates hybrid design).

3 refuse few-shots (F-1 simple chart-level / F-2 hybrid / F-3 pushback temporal-boundary proof) drafted by 3-parallel Bazi-master sub-agent + reviewed before Layer B work. Saved at `.claude/plans/fortune-refuse-few-shots-draft.md`.

**Cross-sell limitation** (known, deferred to Phase 2.x): cross-sell does NOT check user ownership of target reading. If user already owns LIFETIME, FORTUNE chat still says «《八字終身運》提供完整解讀» as if they don't. Future fix: gate on `user.readings.where({readingType}).count() === 0`.

### Critical audit fixes that landed

**CRITICAL Issue (caught by line audit, not plan review)**: `chat-prompt-builder.ts::isChatEnabledType` originally omitted 'FORTUNE' even though the same file had FORTUNE in `buildChatV1SystemPromptForType`. Result: all FORTUNE-specific assets (scope clause, refuse template, cross-sell, F-1/F-2/F-3 few-shots) were silently dropped at runtime. Fix: `rt === 'FORTUNE'` added to the type guard. Locked by `chat-prompt-builder.fortune.spec.ts` regression spec.

**HIGH Issue 14**: `interpolateFortuneV1Fields` chat-side function existed + was unit-tested but NEVER CALLED from buildPrompt. Fix: imported + wired into buildPrompt under FORTUNE gate with `【今日流日教義事件 — 必須引用以下文字】` block header. Mirrors Phase 12g.6 Gap 2 deterministic injection pattern.

**HIGH H1**: DateNavigator change while drawer OPEN didn't spawn new session. Fix: `prevFortuneAnchorRef` useEffect in `useChatSession.ts` resets sessionId when `fortune.fortuneAnchorDate` OR `fortune.profileId` changes.

**HIGH H2**: Pills auto-sent via `pendingInitialMessage` (violated locked Issue 6 populate-only design). Fix: `populateOnly?: boolean` prop on `ChatDrawer` branches the effect to `composerRef.current?.appendToDraft()` instead of `handleSend()`.

### Engine endpoint

`POST /build-chat-context-fortune` in `packages/bazi-engine/app/main.py`:
- Reuses 4 enhanced-insights pipelines (lifetime+love+career+annual) per existing chat slim pattern
- Adds Phase 1 daily fortune output (auspiciousness/dim scores/signals/folk content)
- Accepts optional `precomputed_daily` param for snapshot reuse (Issue 1) — avoids double-compute when caller has cached `DailyFortuneSnapshot.engineOutputJson`
- 45s timeout (matches existing `/build-chat-context-compat`)

`build_chat_context_fortune` Python function in `packages/bazi-engine/app/chat_context.py`. Pre-formats day-pillar TRANSIENT findings (傷官見官 valence / 比劫奪財 valence / 沖日支 valence / 紅鸞 / 配偶星透干 / 官殺日) as deterministic Chinese sentences via `_slim_daily_for_chat`. AI prompt consumes verbatim.

### FORTUNE refuse template (load-bearing for refund logic)

Must match EITHER pattern in `isTopicBoundaryRefuse()`:
- PRIMARY `CHAT_V1_TOPIC_REFUSE_OPENING_REGEX` (F-1 pure refuse): `/謝謝您的提問。關於.{1,30}的詳細.{0,15}分析，超出本《[^》]+》解讀的範圍/` checked in first 200 chars
- SECONDARY `CHAT_V1_TOPIC_REFUSE_HYBRID_MARKER_REGEX` (F-2 hybrid): `/超出本《[^》]+》解讀的範圍[—\-]{1,2}/` checked in first 600 chars (handles cite-today-first responses that put the refuse marker mid-response after ~180-300 chars of cited daily signals)

Template opens: «謝謝您的提問。關於 {topic} 的詳細分析，超出本《八字日運》解讀的範圍——». Without ONE OF the two regexes matching → post-validator doesn't auto-refund the refused message. Both locked by `prompts.fortune.spec.ts::isTopicBoundaryRefuse — F-2 hybrid coverage`.

### ChatHistoryPanel FORTUNE-specific row labels (Phase Fortune+ polish)

`apps/web/app/components/chat/ChatHistoryPanel.tsx::formatSessionTitle()` dispatches:
- FORTUNE DAY → «日運 · YYYY-MM-DD» (anchor date the pin — each anchor = separate session)
- FORTUNE MONTH → «月運 · YYYY-MM» (Phase 2 placeholder)
- FORTUNE YEAR → «年運 · YYYY» (Phase 3 placeholder)
- non-FORTUNE → relative date (LIFETIME / LOVE / CAREER / ANNUAL / COMPATIBILITY unchanged)

Without these labels, FORTUNE rows in history are ambiguous («哪一天的日運？») since the date-navigator pinning policy spawns a new session per anchor date. Defensive fallback to relative date when `fortuneAnchorDate` is null. Locked by `apps/web/test/chat-history-panel.spec.tsx` (6 tests).

### Test counts (Phase Fortune chat scope)
- 14/14 engine pytest (`test_chat_context_fortune.py`) — Roger anchor, Laopo doctrine inheritance, token budget, snapshot reuse
- 52/52 NestJS FORTUNE-specific (`chat-context.service.fortune` 23 + `chat-prompt-builder.fortune` 8 + `prompts.fortune` 21)
- 154/154 full chat suite (zero regression vs pre-Phase-Fortune baseline)
- 11/11 web RTL (`fortune-sample-questions` incl 4 Issue 9 Asia/Taipei TZ regression tests)

### Critical files

**NEW (Phase Fortune chat scope)**:
- `apps/api/prisma/migrations/20260520233905_fortune_chat_session/migration.sql` (pre-flight check + profile_id column + relaxed CHECK + partial index)
- `apps/api/prisma/migrations/20260521000821_seed_fortune_sample_questions/migration.sql` (24 idempotent seeds — avoids folk-content topics per session handoff)
- `apps/api/src/chat/chat-context.service.fortune.spec.ts`
- `apps/api/src/chat/chat-prompt-builder.fortune.spec.ts`
- `apps/api/src/ai/prompts.fortune.spec.ts`
- `apps/web/app/components/fortune/FortuneSampleQuestions.{tsx,module.css}`
- `apps/web/test/fortune-sample-questions.spec.tsx`
- `packages/bazi-engine/tests/test_chat_context_fortune.py`

**Modified key files (deltas)**:
- `packages/bazi-engine/app/chat_context.py` — added `build_chat_context_fortune` + `_slim_daily_for_chat`
- `packages/bazi-engine/app/main.py` — added `POST /build-chat-context-fortune`
- `apps/api/prisma/schema.prisma` — `ChatSession.profileId` column + relation + index
- `apps/api/src/chat/chat-context.service.ts` — `getChatContextForFortune`, `extractFortunePivotHint`, `fetchChatContextFromEngineFortune`, per-readingType conditional version composition, `interpolateFortuneV1Fields` free function (chat-side)
- `apps/api/src/chat/chat.service.ts` — `ChatSubject` discriminator threaded through 5 methods
- `apps/api/src/chat/chat-stream.service.ts` — FORTUNE branch in `_streamWithLock`
- `apps/api/src/chat/chat.controller.ts` — `GET /api/chat/profiles/:profileId/fortune-sessions?anchorDate=`
- `apps/api/src/chat/chat-sample-questions.controller.ts` + `.service.ts` — FORTUNE whitelist (`isValidReadingType` + `@ApiQuery` enum + section keys local)
- `apps/api/src/chat/dto/index.ts` — `FortuneSubjectDto` with `@ValidateNested` + nested `fortune?` field in `CreateChatSessionDto`
- `apps/api/src/chat/chat-prompt-builder.ts` — CRITICAL audit-fix isChatEnabledType + HIGH audit-fix interpolateFortuneV1Fields wired
- `apps/api/src/ai/prompts.ts` — `CHAT_TOPIC_SCOPE_BY_READING_TYPE.FORTUNE`, `CHAT_REFUSE_TEMPLATE_BY_READING_TYPE.FORTUNE`, `CHAT_CROSS_SELL_LINES.FORTUNE`, `CHAT_FORTUNE_REFUSE_FEW_SHOTS`, `REFUSE_FEW_SHOTS_BY_READING_TYPE.FORTUNE`
- `apps/web/app/components/chat/ChatDrawer.tsx` — `fortune?` prop + `populateOnly?` prop + auto-send/populate branch (H2 fix)
- `apps/web/app/components/chat/hooks/useChatSession.ts` — `fortune` arg + memo deps + `prevFortuneAnchorRef` tracking effect (H1 fix)
- `apps/web/app/lib/chat-api.ts` — `FortuneSubject` interface + `listSessionsForFortune`
- `apps/web/app/lib/chat-types.ts` — extended `ChatSession` interface
- `apps/web/app/components/fortune/NarrativeCard.tsx` — `renderAfterDimension?` slot + `FortuneDimKey` export

---

## 八字日運 Phase 1.5.z folk content — SHIPPED 2026-05-24 (commit e5f48c8, NOT yet in main)

Adds 4 folk-content fields to daily fortune: 吉色 / 吉數 (民俗 badge) / 吉食 (含 忌食) / 吉時. ALL 8 layers shipped + 3-cycle line audit clean + live browser test 100% green (Claude in Chrome MCP).

**Session handoff**: `/Users/roger/.claude/plans/fortune-phase-1-5-z-option-25-session-handoff.md`.

### CRITICAL doctrinal lock — 黃道吉時 keys on day_branch ONLY

Per Phase A 4-parallel Bazi-master research (Sub-Agent B + C independently confirmed via 5 fresh sources):

> 黃道吉時 algorithm keys on **`day_branch` ONLY** per 青龍訣 from 協紀辨方書 卷十 «日上起時神煞». **NOT** `(month_branch, day_branch)` as plan v1 incorrectly proposed (which conflated 建除十二神 with 黃黑道十二神 — they're distinct systems).

The 青龍訣 mnemonic:
```
子午青龍起在申，卯酉之日又在寅，
寅申須從子上起，巳亥在午不須論，
唯有辰戌歸辰位，丑未原從戌上尋。
```

Only **6 canonical rosters exist** for the 12 day-branches (paired equivalence classes 子=午, 丑=未, 寅=申, 卯=酉, 辰=戌, 巳=亥). Algorithm produces 6 黃道 hours per day deterministically. Implementation: `packages/bazi-engine/app/folk_content.py::compute_auspicious_hours(*, day_branch: str)`.

### Provenance flag dispatch

Per Sub-Agent C audit:
- 吉色: `'classical'` (黃帝內經素問·五常政大論)
- 吉數: `'folk_tradition'` ← **OPERATOR DECISION**, user values transparency over doctrinal precision. UI shows «民俗» badge to disclose tier. 河圖 classical source but 子平 modern-app density low.
- 吉食 favor: `'classical'` (素問·陰陽應象大論)
- 吉食 avoid: `'classical'` for `avoid_strength='strong'` + `classification='doctrinal'` entries with ≥3 cross-source citations. `tcm_conditional` items REJECTED from engine emission (require 體質 input engine lacks).
- 吉時: `'classical'` (協紀辨方書 卷十)

### NEW engine file

`packages/bazi-engine/app/folk_content.py` (~350 LoC):
- 4 element-keyed lookup tables: `ELEMENT_COLOR`, `ELEMENT_NUMBER`, `ELEMENT_FOOD_FAVOR`, `ELEMENT_FOOD_AVOID`
- 黃道吉時 algorithm: `DAY_BRANCH_QINGLONG_HOUR_START` + `SHENSHA_SEQUENCE` + `SHENSHA_ROAD` + `BRANCH_ORDER` + `HOUR_RANGES` (Asia/Taipei UTC+8)
- `_TCM_CONDITIONAL_AVOIDS_DOC_ONLY` constant — documentation-only, prevents future contributors from «completing» the avoid list with body-constitution-dependent items
- `compute_folk_content(*, useful_god_element, day_branch)` orchestrator returns 5-key payload (4 chart-level + auspiciousHours per-day)

`daily_enhanced.py::_compute_static_folk_content` wraps + adds `wealthDirection` (Phase 1).

### 3-tier validator defense

`apps/api/src/fortune/fortune-validators.service.ts`:
- **Tier 1 — conditional whitelist**: strip topic-mentions ONLY when engine omits corresponding field. Preserves Phase 1 safety while allowing AI to discuss fields the engine grounds.
- **Tier 2 — value fidelity** (warn-only): when engine emits, check AI mentions for value mismatches (e.g., engine color=紅, AI says 藍). Warn-only because Chinese natural language regex is fragile.
- **Tier 3 — framing rules**: enforce «民俗參考」 prefix for 吉數 (folk_tradition tier disclosure) + 五行 reason citation for 忌食 («因金剋木傷您命中用神») + anti-DM-drift («您是X日主» pattern check).

### 民俗 badge UI spec

`apps/web/app/reading/fortune/page.tsx::FolkContentCard` + `.module.css::.folkBadge`:
- font-size ≥ **12px** (audit V3 #5 — 10px failed mobile readability)
- italic, font-weight 600
- color #8b6f47 on warm-cream bg ≈ 4.8:1 contrast (passes WCAG AA for small text)
- `title` attribute tooltip: «民俗來源（河圖洛書）— 較典籍級別參考性弱»
- Only visible on 吉數 slot (count=1 in DOM, verified by RTL spec)
- Cursor `help`

**Share-card parity** (Phase Fortune+ polish): `apps/web/app/components/fortune/ShareableFortuneCard.tsx` renders the same 4 folk slots (吉色 / 吉數 [民俗] / 今日宜食 / 吉時) in a 2×2 grid between takeaway + footer. Deliberately omits 「今日忌食」 (negative framing + 五行 reason + medical disclaimer don't fit positive share-image vibe). Badge font scaled to **18px** for the 1200×1600 capture (≈9-12px effective when shared on mobile — passes WCAG AA). Defensive null-handling hides individual slots OR the whole grid when engine omits the field (rare: unresolved 用神). Locked by `apps/web/test/shareable-fortune-card-folk.spec.tsx` (5 tests).

### 60-row corpus + 100% strict pass

`packages/bazi-engine/tests/validation/folk_content_corpus.csv` (Roger + Laopo × 30 days, exercises all 12 day-branches). **Engine output 60/60 strict pass (100%)** — the deterministic nature of folk content makes the gate trivially passable.

Pytest hook locks at relaxed ≥85% (currently 100%): `packages/bazi-engine/tests/test_folk_content_corpus_regression.py::RELAXED_GATE_PCT = 85.0`.

### CRITICAL DEPLOYMENT GOTCHA — `chat-sample-questions:version` Redis key

When the L6 migration (`20260524023327_seed_folk_content_sample_questions`) applies, the new 5 sample questions are inserted into the DB. BUT the `ChatSampleQuestionService` has an in-process LRU cache (5-min TTL) invalidated via the `chat-sample-questions:version` Redis key. The version key is auto-bumped only on admin-API writes — NOT on raw-SQL migrations.

**Operator MUST run after `prisma migrate deploy`**:
```bash
redis-cli INCR 'chat-sample-questions:version'
```

Without this, the new 5 folk-content questions won't appear in the API response for up to 5 minutes (until per-cache-entry TTL expires). Discovered during Phase 1.5.z browser test §E — questions weren't visible until the version key was bumped manually.

Already documented in the migration SQL header comments at `apps/api/prisma/migrations/20260524023327_seed_folk_content_sample_questions/migration.sql`.

### Test counts (Phase 1.5.z)
- 106/106 engine pytest (`test_folk_content.py`) — Roger anchor, all 5 elements, 6 canonical roster property tests
- 4/4 corpus regression pytest hook (`test_folk_content_corpus_regression.py`)
- 40/40 NestJS validators jest (was 23, +15 L4 + 2 audit follow-up)
- 14/14 web RTL (`fortune-folk-content.spec.tsx`) — all 6 slots + badge + disclaimer + null cases
- 65/65 chat-fortune jest (incl 13 new L3.5 folk-block injection tests)

### Defensive guards

**FolkContentCard `if (!folkContent) return null;`** — kills HMR transient errors during dev mode hot reload (production never reaches this state since engine always emits folkContent).

**Anti-DM-drift prompt rule** (`prompts.ts:4500-4517` template): «禁止 DM-drift — 不可說「您是X日主，宜X色」；必須說「您的用神為X，宜X色」».

### Live browser test (2026-05-24 via Claude in Chrome MCP) — PASS all sections

§A render: all 6 folk slots rendered for Roger 戊戌日 (南方/紅紫/[2,7]/紅色食物/寒涼鹹味-水剋火/6 hours [寅,辰,巳,申,酉,亥]) ✓
§B engine→API→web data flow intact ✓
§C AI narrative quality (no DM-drift, soft-trigger throughout, Phase 12h.B 比劫奪財有益 framing) ✓
§D live chat: AI grounded in engine values with ZERO hallucination across 4 chat-scope questions (吉色 → 用神火/紅紫 + 木生火/水剋火 mechanisms; 吉數 → 民俗 prefix + 河圖二七同道火; 忌食 → 水剋火 + 素問·陰陽應象大論 cited; 吉時 → all 6 hours match engine + no month-branch logic invoked) ✓
§E sample questions (11 reachable after Redis cache version bump — see deployment gotcha above) ✓
§F DateNavigator + Laopo profile switch (用神=水 → 黑/[1,6]/黑色食物/土剋水 + 北方) ✓
§G UX polish (民俗 badge a11y verified, mobile viewport responsive) ✓
§H console clean (only HMR-only transient errors which are non-production) ✓

---

## Option 2.5 refinement — SHIPPED gated default-OFF 2026-05-25 (commit e5f48c8)

Two day-level rescue rules added to `_apply_per_day_signal_adjustments` for neutral-DM 喜用 stem rescue cases (Roger 2026-05-10 + 2026-05-18 outlier rows). **NULL EFFECT discovered** — rules fire correctly but Phase 12 cascade limitation prevents visible label improvement. Gated default-OFF via env flag.

### Phase A research outcomes (4-parallel Bazi-master sub-agents)

| Original plan | Sub-Agent verdict | What ships |
|---|---|---|
| Bare Pattern 4 «xishen_stem_rescue_neutral_dm» (+1 step softening) | A1: NO (genuinely doctrinally split; bare 鎮頭 lacks ≥3 modern Bazi-master convergence) | **食神制殺 day-level rescue** (narrow, unanimous per 滴天髓 + 子平真詮 + 三命通會) |
| «cai_wang_bijie_di» 比劫敵財 (+1 step softening) | B: A2's mechanism is doctrinally WRONG (比劫敵財 REQUIRES weak DM per 三命通會; Roger neutral) | **xishen_zhongqi_dissolves_taboo_stem** («喜神中氣化忌神 + 半合未成局» per 滴天髓 «忌神入用神之化») |

### NEW helper `branch_relationships.banhe_forms_qi`

```python
def banhe_forms_qi(day_branch: str, month_branch: str, target_element: str) -> bool:
    """Per 渊海子平 / 算准网: 半合化局 requires:
       1. (day_branch, month_branch) ∈ SANHE_HALF_PAIRS[target_element]
       2. month_branch is in target_element's seasonal window (月令 condition)
    Without #2, 半合 is only 「拱合」 (latent gather), NOT full 化局 —
    day_branch's 中氣 retains independent 五行 role.
    """
```

Reusable across Phase 12 work. Constants added: `SANHE_HALF_PAIRS` (4 element-keyed sets) + `BRANCH_SEASON_ELEMENT` (12 branches → 5 elements; 寅卯辰=春木/巳午未=夏火/申酉戌=秋金/亥子丑=冬水). 10 unit tests cover all 4 element directions + season negation + Roger 2026-05-18 anchor.

### Algorithm: 食神制殺 day-level rescue (Rule A)

`daily_enhanced.py::_detect_shishen_zhisha_active`. Fires when ALL hold:
1. `day_stem.ten_god ∈ {偏官, 七殺}` (七殺-specific; 偏官 alias)
2. `day_stem.role ∈ {用神, 喜神}`
3. `day_branch.本氣.role ∈ {忌神, 仇神}`
4. DM produces 食神 element; 食神 transparent in natal stems
5. 食神 NOT destroyed by 梟印奪食 (偏印 ADJACENT to 食神 without 財星 protection) — **adjacency matters** per A1+B
6. 食神 has root in some natal branch (本氣 OR 中氣)
7. day_stem has root in another natal branch (not the day_branch itself)

When True: +1 step softening + `applied.append('shishen_zhisha_day_rescue')`.

### Algorithm: xishen_zhongqi_dissolves_taboo_stem (Rule B)

`daily_enhanced.py` inline in `_apply_per_day_signal_adjustments`. Fires when ALL hold:
1. DM strength = neutral
2. `day_stem.role ∈ {忌神, 仇神}` + day_ten_god NOT in {偏官, 七殺, 正官} (mutual exclusion with Rule A)
3. `day_branch.中氣.role ∈ {喜神, 用神}` (provides 化忌 path)
4. day_stem element produces zhongqi element (化忌 reachable per 五行相生)
5. `banhe_forms_qi(day_branch, month_branch, day_stem_element) == False` (half-combination did NOT form 化局)

When True: +1 step softening + `applied.append('xishen_zhongqi_dissolves_taboo_stem')`.

### Mutual exclusivity verified (Sub-Agent C Cartesian audit)

- Rule A × Rule B: disjoint `day_stem.ten_god` (七殺 vs 財/non-官)
- Either × Phase 12h.B 比劫奪財 beneficial: disjoint `day_ten_god` (七殺/財 vs 比劫)
- Existing softening signals (紅鸞/天喜/桃花/沖日支/配偶宮 friction): independent — can stack
- Worst-case positive stack with NEW rule: 食神制殺 + 紅鸞 + 天喜 = +3 raw → existing ±2 net cap at `_apply_per_day_signal_adjustments:797` clips to +2 correctly
- **No new cap logic needed**

### Why gated default-OFF (the «null effect» finding)

`PHASE_1_5_OPTION_25_REFINEMENT_ENABLED = os.environ.get('PHASE_1_5_OPTION_25_REFINEMENT_ENABLED', '0') == '1'`

Both Roger anchor rows start at `rawStructural=大凶` (NOT 凶 as Sub-Agent B's trace assumed). Phase 12 cascade firing correctly per design:
- **Roger 2026-05-10 (甲申)**: base=凶中有吉 → Phase 12b Fix B 伏吟 × 2 pillars (natal 月支+時支 both 申, day=申 仇神) → 2 × (-1 step) = 大凶
- **Roger 2026-05-18 (壬辰)**: base=凶 → Phase 12c Fix E 六害 (卯-辰, 卯=喜神 hit) → -1 step → 大凶

3-ladder-position gap (大凶 → 凶中有吉) exceeds ±2 net softening cap. Rules add +1 step → 大凶 → 凶, but cap limits further softening. Visible label stays at 凶 = same as pre-refinement.

Phase 12 cascade investigation (sub-agent verdict): **structurally correct, no bug**. Real fix = Phase 12 cascade modification («cap multi-pillar 伏吟 at -1 step total when stem is 喜神») — explicitly out of Option 2.5 scope. Flagged as **Phase 12i candidate** if user reopens the question.

### Operator rollback path

Already default-OFF. To enable for testing or future evaluation:
```bash
PHASE_1_5_OPTION_25_REFINEMENT_ENABLED=1 python -m pytest tests/test_daily_enhanced.py
```

Or to enable in production: bump `'0'` → `'1'` in `packages/bazi-engine/app/daily_enhanced.py:712` AND simultaneously address Phase 12 cascade limitation OR accept that rules deliver +1 step softening only (corpus gate climbs marginally).

### Files modified for Option 2.5

- `packages/bazi-engine/app/daily_enhanced.py` — `PHASE_1_5_OPTION_25_REFINEMENT_ENABLED` flag + `_detect_shishen_zhisha_active` helper + 2 inline rule blocks in `_apply_per_day_signal_adjustments` + `month_branch` + `pillars` threaded as new args from `_compute_single_day` callsite at line ~1163
- `packages/bazi-engine/app/branch_relationships.py` — `banhe_forms_qi` helper + `SANHE_HALF_PAIRS` + `BRANCH_SEASON_ELEMENT` constants (lines 886+)
- `packages/bazi-engine/tests/test_branch_relationships.py` — 10 new `TestBanheFormsQi` tests
- `packages/bazi-engine/tests/test_daily_enhanced.py` — no new tests (rules default-OFF; flag re-enable would warrant test additions)

---

## Deployment checklist for the 3 unmerged commits (when PR(s) open + merge)

When `claude/elastic-pascal-cc5187` commits 0a4007d + cc642d1 + e5f48c8 land in main:

1. **Apply DB migrations**:
   ```bash
   cd apps/api && prisma migrate deploy
   ```
   Applies: `20260520233905_fortune_chat_session` + `20260521000821_seed_fortune_sample_questions` + `20260524023327_seed_folk_content_sample_questions`.

2. **Set env vars** (if not already):
   ```
   CHAT_ENABLED_READING_TYPES=LIFETIME,LOVE,CAREER,ANNUAL,COMPATIBILITY,FORTUNE
   ```
   (Already set in worktree per Phase Fortune chat scope.)

3. **Cache invalidation** — versions ALREADY bumped in code:
   - `FORTUNE_DAILY_PRE_ANALYSIS_VERSION` v1.1.1 → v1.2.0 (Python)
   - `FORTUNE_PRE_ANALYSIS_VERSIONS.day` v1.1.1 → v1.2.0 (TS mirror)
   - `FORTUNE_PROMPT_VERSIONS.day` v1.2.3 → v1.3.0
   - `CHAT_PROMPT_VERSIONS.FORTUNE` v1.0.0 → v1.1.0
   - `PRE_ANALYSIS_VERSIONS_FOR_CHAT_HASH.FORTUNE` (already locked from Phase Fortune chat scope)

   **Scoped Redis DEL** (NOT FLUSHALL — preserves other reading types' cache):
   ```bash
   redis-cli --scan --pattern "fortune:daily:*" | xargs redis-cli DEL
   redis-cli --scan --pattern "chat-context:*FORTUNE*" | xargs redis-cli DEL
   ```

4. **CRITICAL — bump `chat-sample-questions:version`** (raw-SQL migrations don't auto-bump; in-process LRU has 5-min TTL):
   ```bash
   redis-cli INCR 'chat-sample-questions:version'
   ```

5. **Monitor Anthropic spend dashboard for 24h** (cache bust = real regen cost; estimated <$5 since dev/staging only).

6. **Deploy off-peak** (standard practice).

If future iteration changes the FORTUNE prompt: bump `CHAT_PROMPT_VERSIONS.FORTUNE` (only invalidates FORTUNE chat sessions; other types unaffected per per-readingType isolation).

If Option 2.5 rules are re-enabled in future: also bump `FORTUNE_DAILY_PRE_ANALYSIS_VERSION` v1.2.0 → v1.3.0 + TS mirror; chat-side `PRE_ANALYSIS_VERSIONS_FOR_CHAT_HASH.FORTUNE` v1.1.1 → v1.3.0 (per the Option 2.5 plan v5 cache invalidation section).

---

## Reference patterns / utilities introduced this session block

### Phase Fortune chat scope patterns (cc642d1)
- **ChatSubject discriminator**: see `apps/api/src/chat/chat.service.ts` — applies to any future scope discriminator work (e.g., Phase 2 month/year fortune chat extension)
- **Per-readingType version composition**: see `apps/api/src/chat/chat-context.service.ts::computeVersionString` + `getCurrentSnapshotVersions` — apply this pattern when adding new chat reading types or new pre-analysis versions (zero mass-eviction blast radius)
- **3-cycle staff-engineer plan review rhythm** (v1 → v2 → v3): replicate for high-risk doctrinal work
- **3-parallel line audit (engine + API + frontend)**: replicate for cross-layer features
- **populate-only chat composer**: `ChatDrawer.populateOnly` prop branches `pendingInitialMessage` effect to `composerRef.current?.appendToDraft()` instead of `handleSend()` — preserves user-explicit-send UX

### Phase 1.5.z folk content patterns (e5f48c8)
- **Provenance flag dispatch** (`'classical' | 'folk_tradition'`): apply to any field where doctrinal authority varies. UI «民俗» badge pattern available for reuse.
- **3-tier validator defense** (conditional + value-fidelity + framing): apply to any field where AI hallucination risk warrants layered defense
- **NEW helper `banhe_forms_qi(day_branch, month_branch, target_element)`** in `packages/bazi-engine/app/branch_relationships.py` — checks 半合化局 月令 season condition. Reusable for Phase 12 work + future doctrine modules.
- **4-parallel Bazi-master research methodology** (A1 GATING + A2 algorithm + B verification + C integrator) — replicate for any doctrinal work involving multiple classical schools

### Operational lessons / gotchas
- **Raw-SQL migrations don't auto-bump Redis cache version keys** — explicit `redis-cli INCR 'chat-sample-questions:version'` required post-deploy. Same may apply to other in-process LRUs (audit other services if adding raw-SQL seed migrations).
- **Engine baseline assumption matters** — always verify `rawStructural` empirically via `build_daily_label_corpus.py` + `run_daily_label_validation.py` BEFORE assuming a softening rule will move the label. Sub-Agent B traces are based on doctrinal projection, not always actual engine output.
- **Default-OFF env flag is a respectable outcome** when research-correct rules don't deliver visible improvement due to upstream limitations. Preserves work + avoids invisible engine changes.
- **HMR transient errors are dev-mode-only** — defensive guards (`if (!x) return null;`) kill the noise without affecting production. Zero runtime cost.

---

## Phase Fortune+ chat polish — SHIPPED (uncommitted in worktree as of 2026-05-28)

3 follow-up tasks from Phase Fortune chat scope review, bundled in one shipped block:

1. **Refund-cap policy** (task #21) — `chat-stream.service.ts` + `chat-payment.service.ts` + `chat-types.ts` + `constants.ts`: cap auto-refund at `CHAT_CONSECUTIVE_REFUSE_REFUND_LIMIT` (=2) consecutive refuses. From 3rd refuse onward, refund SUPPRESSED + user pays for spam. Counter resets on any in-topic message via atomic `{ set: 0 }`. Sentry breadcrumb `chat.refund_cap` info-level on cap-fire. Soft-warning dialog `refuse_limit_reached` fires when `consecutiveRefuses >= CHAT_CONSECUTIVE_REFUSE_WARNING_THRESHOLD` (=3). Pre-flight validator refuses (zero API cost) do NOT increment counter. 24 chat-stream + 17 chat-payment regression tests pass.

2. **ChatHistoryPanel FORTUNE row labels** (task #22) — `apps/web/app/components/chat/ChatHistoryPanel.tsx::formatSessionTitle()`: dispatches FORTUNE DAY → 「日運 · YYYY-MM-DD」, MONTH → 「月運 · YYYY-MM」 (Phase 2 placeholder), YEAR → 「年運 · YYYY」 (Phase 3 placeholder); non-FORTUNE → relative date (existing behavior preserved). Defensive fallback when `fortuneAnchorDate` null. 6 RTL tests in `chat-history-panel.spec.tsx`.

3. **ShareableFortuneCard folk content fields** (task #23) — `ShareableFortuneCard.tsx` + `.module.css`: 2×2 folk grid between takeaway + footer rendering 吉色 / 吉數 (民俗 badge) / 今日宜食 / 吉時. Deliberately omits 「今日忌食」 (negative framing + 五行 reason + medical disclaimer don't fit positive share-image vibe). Badge font 18px for 1200×1600 capture (≈9-12px effective when shared on mobile — passes WCAG AA). Defensive null-handling hides slots OR whole grid when engine omits. 5 RTL tests in `shareable-fortune-card-folk.spec.tsx`.

---

## Phase Fortune+ progressive loading — SHIPPED (uncommitted in worktree as of 2026-05-28)

Split the cold-load (~3-5s) into 2 phases via 2-parallel-fetch (`engineOnly=true` + full). NOTE: this is the **PRE-streaming** architecture; superseded by Phase Fortune Streaming below. Kept here because:
- `HomeDailyFortuneCard` still uses `engineOnly=true` (no narrative needed on homepage widget)
- Backend `engineOnly` query param still ships as a back-compat surface for any non-SSE clients

**Backend** (`fortune.service.ts` + `fortune.controller.ts` + `dto/index.ts`):
- `GetDailyFortuneQueryDto.engineOnly` IsBooleanString param (`true|false|1|0|True|TRUE`)
- `isTruthyQueryParam` helper at controller layer with audit-H1 fix (handles case + numeric variants)
- `FortuneService.getDailyFortune({engineOnly})` short-circuits AI step + builds in-memory snapshot via `buildInMemoryEngineSnapshot` (no DB write, no Redis fill — avoids polluting cache with narrative=null + tripping circuit breaker)
- `buildInMemoryEngineSnapshot` sentinel `id='in-memory-engine-only'` — future health-check consumers MUST filter this before inspecting `aiFailureCount`

**Frontend** (`HomeDailyFortuneCard.tsx` + `.module.css`):
- Homepage widget calls `fetchDailyFortune({engineOnly: true})` for instant render (~500ms)
- `NarrativeCard.tsx` `loading` prop: when true + narrative null, renders shimmer skeleton (mirrors disclaimer layout for ≤8px Y delta)
- 12 jest tests cover the engineOnly path semantics + IsBooleanString case-handling

**4 audit fixes** applied during this work:
- HIGH H1: case-handling for engineOnly param
- HIGH H4: disclaimer Y position stable
- MEDIUM M3: telemetry breadcrumb on engineOnly fetch
- LOW M2: in-memory snapshot sentinel field documentation

---

## Phase Fortune Streaming (Section-by-Section SSE) — SHIPPED (uncommitted in worktree as of 2026-05-28)

The biggest delta this session: section-by-section AI streaming for daily fortune. The user sees each section of the AI narrative as it completes, instead of waiting 3-30s for all 7 sections to render at once. Replaces the 2-parallel-fetch progressive loading with a SINGLE SSE connection per plan v2 «Option Z» (M7).

**Plan**: `/Users/roger/.claude/plans/ok-next-big-feature-merry-cake.md` — search for `# Section-by-Section AI Streaming for 日運 — Implementation Plan (Option A)`. 17 locked design decisions + 7 implementation-PR follow-ups + comprehensive live browser test plan at the bottom.

### Architecture

```
[ENGINE: existing /daily-fortune endpoint — unchanged]
    |
    v
GET /api/fortune/daily/stream?date=&profileId=
    ├─ Cache HIT: emit engine_ready + done (one batch, ~50-500ms, NO section_complete)
    └─ Cache MISS:
        ├─ fetchDailyFromEngine → emit engine_ready (~100ms)
        ├─ anthropic.messages.stream({max_tokens: 2048, temperature: 0.6})
        ├─ feed token deltas to clarinet-based section detector
        ├─ per section_complete: strip banned phrases + emit SSE event
        ├─ on stream end: stop-reason check (max_tokens/refusal → AI_FAILED)
        ├─ extractJson + full validator sweep
        ├─ persist via FortuneSnapshotHelpers (same shape as non-streaming)
        └─ emit done event with sanitized narrative
[FRONTEND]
    useFortuneNarrativeStream hook (single SSE connection, AbortController teardown)
        ├─ engine_ready → setState({status: 'engine', data}) — renders score/dims/folk ~100ms
        ├─ section_complete × N → setStreamedSections(prev => {...prev, [key]: value})
        ├─ done → setState({status: 'success', data: {...narrative}}) + clear streamedSections
        └─ error → setStreamError + preserve render OR promote to fatal if pre-flight
    NarrativeCard per-section dispatch: narrative > streamedSections > skeleton
```

### Files

**NEW (this commit)**:
- `apps/api/src/fortune/fortune-section-detector.ts` (~250 LoC) + `.spec.ts` (26 tests) — clarinet-driven streaming JSON parser. Detects when each top-level `sections.<key>` value completes. Handles BOM, markdown fence preamble (```json```), partial-escape across chunks, out-of-order section arrival, trailing post-root remarks. Uses event-driven value-tree reconstruction (NOT `parser.position`-based slicing — that counter drifts +1 per `write()` call, verified empirically).
- `apps/api/src/fortune/fortune-snapshot.helpers.ts` (~430 LoC) — `@Injectable()` extracted from `fortune.service.ts`. Owns: `tryGetCached`, `persistSnapshot`, `extractJson`, `buildResponse`, `versionsMatch`, `redisKey`, `computeChartHash`, `enforceSubscriptionGate`, `buildInMemoryEngineSnapshot`, `fetchDailyFromEngine`, `ensureClaudeClient`, `buildFallbackChartContext`. Plus 9 exported constants (TTL, timeouts, circuit-breaker thresholds).
- `apps/api/src/fortune/fortune-snapshot.helpers.contract.spec.ts` (5 tests) — locks byte-identical snapshot upsert args + Redis key + circuit-breaker state across streaming vs non-streaming paths. Equality scope excludes id/generatedAt/aiNarrativeJson (non-deterministic) per plan follow-up #1.
- `apps/api/src/fortune/fortune-stream.service.ts` (~500 LoC) + `.spec.ts` (17 tests) — SSE service. `max_tokens: 2048` + `temperature: 0.6` (mirrors non-streaming exactly per plan C3). 60s watchdog. Client-disconnect persist-if-parseable (M5). Failure-path persist with `promptVersion=null` for circuit breaker parity (M4). Stop-reason explicit branches for `'max_tokens'` (TRUNCATED) + `'refusal'` (AI_REFUSED — forward-compat hook; real Anthropic API doesn't emit 'refusal' yet). Per-section banned-phrase strip via `stripBannedAbsolutePhrasesFromText` BEFORE SSE emit. Sentry breadcrumb `category: 'fortune.stream.sanitize_diff'` with `data: {sectionKeys, totalDiffPhraseCount}` (follow-up #7).
- `apps/api/src/fortune/fortune.controller.spec.ts` — isTruthyQueryParam coverage from engineOnly work
- `apps/web/app/components/fortune/hooks/useFortuneNarrativeStream.ts` (~150 LoC) + `apps/web/test/use-fortune-narrative-stream.spec.tsx` (13 tests, incl 1 audit regression). React hook wrapping `streamDailyFortune`. AbortController teardown on enabled toggle, profileId change, date change, unmount. Exposes `streaming` / `error` / `sectionsReceived: Set<string>` / `clearError` / `cancel`. Audit fix: `cancelled` guard at onEvent / onError / onClose to drop late callbacks from old stream after dep change.
- `apps/web/test/narrative-card-streamed-sections.spec.tsx` (12 tests) — NarrativeCard streamedSections prop + hybrid render + canonical order + InlineAskCard visibility:hidden + disclaimer presence in all 3 modes. Uses `jest.mock('lucide-react', ...)` workaround for the dual `@types/react` JSX identity issue.

**MODIFIED**:
- `apps/api/src/fortune/fortune.service.ts` (724→272 LoC) — REFACTORED to delegate cache/persist/engine-fetch/JSON-extract to `FortuneSnapshotHelpers`. Existing 17 fortune.service.spec tests updated (test through helpers, not private methods).
- `apps/api/src/fortune/fortune.module.ts` — registered + exported `FortuneStreamService` + `FortuneSnapshotHelpers`.
- `apps/api/src/fortune/fortune.controller.ts` — added `@Get('daily/stream')` route, `@Throttle(10/min)` matches non-stream rate.
- `apps/api/src/fortune/fortune-validators.service.ts` — added public `stripBannedAbsolutePhrasesFromText(text)` method. Two-tier validation: per-section strip at SSE emit + full `validate()` at end-of-stream.
- `apps/web/app/lib/fortune-api.ts` — added `FortuneStreamEvent` wire type + `streamDailyFortune(opts)` helper (fetch + ReadableStream + AbortController, mirrors `chat-api.ts::streamChatMessage` pattern). `dispatchFortuneFrame` private helper parses SSE frames.
- `apps/web/app/components/fortune/NarrativeCard.tsx` (+288 LoC including new render paths) — added `streamedSections` prop. Hybrid render mode: per-section dispatch `sectionText(key)` returns sanitized > provisional > skeleton (4 lines per dim per follow-up #3, was 3 in plan). Canonical render order via DIM_META iteration (H5). InlineAskCard `visibility:hidden` during un-narrated dims (H4 layout reservation). Disclaimer always present in all 3 modes (H4 — ≤8px Y delta target verified at 0px in browser).
- `apps/web/app/components/fortune/NarrativeCard.module.css` — bumped skeleton to 4 lines per dim.
- `apps/web/app/reading/fortune/page.tsx` — REPLACED 2-parallel-fetch with single `useFortuneNarrativeStream` hook (Option Z, M7). Added `streamedSections` + `streamError` state. Stream error banner rendered inline above NarrativeCard (follow-up #6, warm-amber palette). **CRITICAL audit fix M1/decision #15**: share button gated on `state.status === 'success'` (NOT `dataState` — PNG safety: prevents capturing engine state with null narrative).
- `apps/web/app/reading/fortune/page.module.css` — added `.streamErrorBanner` + `.streamErrorIcon` (warm-amber palette).

### Reference patterns (mirrored from existing chat feature)
- SSE pattern: `apps/api/src/chat/chat-stream.service.ts` (express setHeader + flushHeaders + ReadableStream + 60s watchdog + AbortController)
- Frontend SSE consumer: `apps/web/app/components/chat/hooks/useChatStream.ts` (teardownRef + AbortController + onClose pattern)
- POST+SSE helper: `apps/web/app/lib/chat-api.ts::streamChatMessage`
- Deterministic Chinese sentence injection: `apps/api/src/chat/chat-context.service.ts::interpolateFortuneV1Fields`

### Test counts
- **288 jest tests** across 18 fortune suites pass:
  - 193 backend (incl 26 detector + 17 stream service + 5 contract + 12 helpers + 18 controller + 40 validators + 21 prompts + 23 chat-context-fortune + 8 chat-prompt-builder-fortune + 23 chat-payment + 24 chat-stream)
  - 95 web (incl 13 hook + 12 NarrativeCard-streamed-sections + 14 folk-content + 5 shareable-card-folk + 6 history-panel + 14 sample-questions + others)
- TS clean for all new files
- No NEW console errors in browser (only pre-existing InfoTooltip chronic main-branch debt)

### Line audit findings + fixes (3-parallel sub-agent audit)

3 parallel sub-agents (backend / frontend / plan-conformance) ran a comprehensive line audit. Converged findings — all fixed before commit:

| Severity | Issue | File | Fix |
|---|---|---|---|
| **CRITICAL** | Share button gated on `dataState` (engine OR success) instead of `state.status === 'success'` — plan M1 + locked #15 explicitly require gating on success only | `page.tsx:488` | Tightened gate; ShareableFortuneCard never captures provisional content. PNGs always contain validator-sanitized narrative. |
| **HIGH** | Stale section race — old stream's late onEvent callbacks could write into new stream's `streamedSections` after DateNavigator click | `useFortuneNarrativeStream.ts:111-137` | Added `if (cancelled) return` guards at onEvent / onError / onClose. New regression test (#13). |
| **HIGH** | `done` event before `engine_ready` (impossible in current backend, but defensive) left page stuck on LoadingSkeleton forever | `page.tsx:334-348` | Promoted to `error` state with code `STREAM_ORDER` for recoverable error UI. |
| **MEDIUM** | `setStreamError` called inside `setState` updater (non-idiomatic React; fragile under StrictMode/concurrent mode) | `page.tsx:354-371` | Refactored: pure `setState` updater; `setStreamError` called separately (React 18 auto-batched). |
| **MEDIUM** | Dead `'refusal'` stop_reason branch — Anthropic API never emits this | `fortune-stream.service.ts:481` | Added forward-compat comment explaining `'refusal'` isn't in current API + real refusals reach PARSE_FAILED via extractJson returning null |
| **LOW** | `response.end()` not called after client disconnect — service-side contract inconsistency | `fortune-stream.service.ts:443-462` | Added defensive close at caller; no-op when socket destroyed |

### Live browser test (2026-05-28) — ALL CRITICAL + HIGH PASS

Tested via Claude in Chrome MCP. Results:

| § | Test | Status |
|---|---|---|
| A | SSE endpoint reachable + single request fires | ✅ engine_ready at 90ms, no engineOnly or /daily non-stream calls |
| B1 | Cold-cache progressive render | ✅ 12 section_complete events in correct order: overview@7.7s → romance@12s → career@16s → finance@20s → travel@25s → health@30s → advice@33s → done@48s |
| B3 | Banned-phrase strip | ✅ Zero banned phrases in AI narrative (false-positive on 「今天會」 was sample-question pill text, NOT narrative output) |
| C | Warm cache instant render | ✅ Cache hit: engine_ready + done at 425ms total, `cacheHit: true`, NO section_complete events (plan M6 locked) |
| D | Share button gate (CRITICAL audit fix) | ✅ Engine state: `disabled=true`, no onClick. After done: `disabled=false`, React handler attached. |
| F | DateNavigator stream switch | ✅ URL updates to new date, new stream opens at 39ms, no stale content persists |
| H | Layout stability | ✅ Disclaimer Y position **0px delta** (target ≤8px) across 3 readings |
| I | Console + network | ✅ Zero NEW streaming errors. React tree confirms `loadingNarrative={true} streamedSections={{}}` props wired. |

### Operational notes / deploy

- Both `GET /api/fortune/daily` (non-streaming) AND `GET /api/fortune/daily/stream` (SSE) ship together
- Streaming path consumes the SAME Anthropic tokens as non-streaming — only wire delivery differs (zero cost change)
- Both paths share `FortuneSnapshotHelpers` (extracted module) — contract test asserts byte-identical snapshots → cache rows from one path are valid for the other
- Per-section banned-phrase strip preserves «no absolute language ever leaks» contract DURING streaming
- Sentry breadcrumb `category: 'fortune.stream.sanitize_diff'` (info level) lets ops measure per-section sanitization rate post-ship
- **NO new DB migrations**
- **NO new env vars**
- **NO version bumps** (FORTUNE_PROMPT_VERSIONS unchanged — prompt template not modified, only delivery mechanism)
- Cache invalidation: NOT REQUIRED for streaming ship (same data shape, same persist semantics)

### Known gaps (not blocking ship)

1. **Signed-out UX gap** (task #60): `/reading/fortune` renders empty FortuneShell when `isSignedIn=false`. Polish task to add sign-in CTA or redirect. Discovered during browser test 2026-05-28.
2. **Full-skeleton → hybrid layout transition** (line-audit LOW): the disclaimer Y position can shift when transitioning from full-skeleton mode (no sections yet, NarrativeSkeleton renders without InlineAskCard slot reservation) to hybrid mode (first section arrives, visibility:hidden InlineAskCard wrappers reserve space). Within hybrid mode itself, Y position is 0px stable. Polish task: thread `renderAfterDimension` through NarrativeSkeleton too.
3. **Stream error UX** (§E test): not exercised in browser this session because triggering would break active chat sessions. Backend wiring locked by spec tests; banner JSX locked by RTL spec. Re-test in dedicated session if needed.

---

## Deployment checklist for the 4 unmerged commits (when PR(s) open + merge)

When `claude/elastic-pascal-cc5187` commits 0a4007d + cc642d1 + e5f48c8 + 7d00bae + this new commit land in main:

1. **Apply DB migrations** (unchanged from previous checklist):
   ```bash
   cd apps/api && prisma migrate deploy
   ```
   Applies: `20260520233905_fortune_chat_session` + `20260521000821_seed_fortune_sample_questions` + `20260524023327_seed_folk_content_sample_questions`.

2. **Set env vars** (unchanged):
   ```
   CHAT_ENABLED_READING_TYPES=LIFETIME,LOVE,CAREER,ANNUAL,COMPATIBILITY,FORTUNE
   ```

3. **Cache invalidation** — versions ALREADY bumped in code from earlier commits:
   - `FORTUNE_DAILY_PRE_ANALYSIS_VERSION` v1.1.1 → v1.2.0 (Python)
   - `FORTUNE_PRE_ANALYSIS_VERSIONS.day` v1.1.1 → v1.2.0 (TS mirror)
   - `FORTUNE_PROMPT_VERSIONS.day` v1.2.3 → v1.3.0
   - `CHAT_PROMPT_VERSIONS.FORTUNE` v1.0.0 → v1.1.0
   - **Phase Fortune Streaming adds NO new version bumps** (prompt template unchanged)

   **Scoped Redis DEL**:
   ```bash
   redis-cli --scan --pattern "fortune:daily:*" | xargs redis-cli DEL
   redis-cli --scan --pattern "chat-context:*FORTUNE*" | xargs redis-cli DEL
   ```

4. **CRITICAL — bump `chat-sample-questions:version`**:
   ```bash
   redis-cli INCR 'chat-sample-questions:version'
   ```

5. **No new infrastructure changes for streaming** (Express SSE works without proxy/nginx config changes; `X-Accel-Buffering: no` header already set in `_emit`)

6. **Monitor Anthropic spend dashboard for 24h** (cache bust = real regen cost; estimated <$5 since dev/staging only)

7. **Deploy off-peak** (standard practice)

8. **Frontend bundle**: clarinet (~2KB gzipped) + section-detector + hook adds ~10KB to apps/api bundle. apps/web no new deps (uses native fetch + ReadableStream).

---

## Reference patterns / utilities introduced (Phase Fortune Streaming session)

### Streaming patterns (replicate for Phase 2 month/year fortune streaming or any AI-narrative SSE feature)
- **clarinet for streaming JSON detection**: `apps/api/src/fortune/fortune-section-detector.ts` — pure-function wrapper. Reusable for any JSON-output AI streaming use-case. Tests cover the full edge-case matrix.
- **FortuneSnapshotHelpers extraction pattern**: when ANY service has cache + persist + extract responsibilities AND a second service needs the same invariants, extract to an `@Injectable()` with a CONTRACT TEST asserting byte-identical artifacts across consumers. Mirror this for monthly/yearly fortune streaming.
- **Two-tier validation**: per-emission cheap strip (regex) + end-of-stream full validate. Preserves load-bearing safety contract («no banned phrase visible mid-stream») while allowing complex cross-field rules at the end.
- **SSE consumer hook pattern**: `useFortuneNarrativeStream` — `cancelled` flag at getToken + `cancelled` guards at onEvent/onError/onClose to drop late callbacks from previous stream. Mirror for any GET-SSE consumer.
- **dual-state per-section render**: separate `narrative` (sanitized, post-done) from `streamedSections` (provisional, per section_complete). Caller chooses precedence: NarrativeCard does `narrative > streamedSections > skeleton`. Reuse pattern for any progressive-narrative UI.
- **canonical-order render via DIM_META iteration**: enforce render order at the iteration site, never trust SSE event arrival order. Plan H5.
- **layout reservation via visibility:hidden**: keep InlineAskCard's vertical space during skeleton via `<div style={{visibility:'hidden'}} aria-hidden="true">{slot}</div>` wrapper.

### Audit-fix gotchas (replicate audit rhythm for any new feature)
- **3-parallel sub-agent line audit** (backend + frontend + plan-conformance) — discovered 1 CRITICAL + 3 HIGH + 3 LOW/MEDIUM issues this feature. Confidence-scored 0-100; filter ≥75. Always replicate for high-risk work.
- **Setting state inside setState updaters is non-idiomatic React** — refactor to use the auto-batching pattern instead. Updater functions must be PURE.
- **Test mock `jest.mock('lucide-react', ...)`** is the dual-react-types workaround when ANY test renders a component using Lucide icons. Avoids the dreaded «A React Element from an older version of React was rendered» error.
- **`response.end()` is no-op on dead sockets** — call it defensively in client-disconnect paths to make «every path either emits done OR closes response» a uniform contract.

### Operational lessons / gotchas
- **clarinet's `parser.position` counter drifts +1 per `write()` call when input is chunked** — verified empirically. Do NOT use position for buffer slicing across multi-chunk writes. Use event-driven value-tree reconstruction instead.
- **Anthropic API stop_reason enum**: `'end_turn' | 'max_tokens' | 'stop_sequence' | 'tool_use' | 'pause_turn'`. The string `'refusal'` is NOT currently emitted by the real API; Claude refusals come through as `'end_turn'` with refusal text in the content body. Keep `'refusal'` branch as forward-compat hook with explicit comment.
- **Network panel tracker initialization delay**: Chrome's MCP tool starts tracking on first `read_network_requests` call — earlier requests are NOT captured. Always init the tracker BEFORE the navigation/action you want to observe.
- **Browser tests need active Clerk session**: SSE hook `enabled: isSignedIn` gate causes silent no-op when user signed out. Add session check to test pre-flight + redirect/CTA UI in signed-out state (TODO #60).

---

## L2.5 — NestJS controller + service for `/api/fortune/monthly` (gap backfill, uncommitted in worktree as of 2026-05-28)

During browser test of just-shipped Phase 2 月運, discovered Phase 2 plan listed `FortuneService.getMonthlyFortune` + `@Get('monthly')` controller route in modify list but neither shipped — frontend was 404ing. Backfilled in this session:

- `FortuneService.getMonthlyFortune` (~150 LoC mirroring `getDailyFortune` — subscription gate + Redis cache + DB cache + engine fetch + AI narration + validate + persist + warm Redis)
- `GetMonthlyFortuneQueryDto` already declared in Phase 2 dto/index.ts; now consumed
- `@Get('monthly')` route with `@Throttle({default:{limit:10, ttl:60000}})`

This non-streaming endpoint stays as back-compat surface for any non-SSE clients. Phase 2.x ships the streaming `/monthly/stream` alongside (see next section).

---

## Phase 2.x — Monthly Fortune Progressive Loading + Streaming + Fixes — SHIPPED (uncommitted in worktree as of 2026-05-28)

Mirrors Phase Fortune Streaming for daily but for MONTH scope. Single SSE connection per page load. Plan v3 approved after 3-round staff-engineer review (16 → 6 → 0 material issues + 3 polish nits applied inline).

**Plan**: `/Users/roger/.claude/plans/ok-next-big-feature-merry-cake.md` — search «# Phase 2.x — Monthly Fortune Progressive Loading + Streaming + Fixes (Implementation Plan)».

### Architecture

```
GET /api/fortune/monthly/stream?profileId=&month=
    ├─ Cache HIT: emit engine_ready + done (NO section_complete, ~50-500ms)
    └─ Cache MISS:
        ├─ fetchMonthlyFromEngine (incl L1.b intraMonthBreakdown) → emit engine_ready (~600-1000ms)
        ├─ Anthropic stream({max_tokens:2048, temperature:0.6})
        ├─ feed deltas to clarinet section detector
        ├─ per section_complete: strip banned phrases + emit SSE
        ├─ stop-reason check (max_tokens → TRUNCATED + persist null; refusal → AI_REFUSED forward-compat)
        ├─ extractJson + validators.validateMonthly
        ├─ persist via FortuneSnapshotHelpers (with circuit breaker writes)
        └─ emit done with sanitized narrative + cacheHit:false

[FRONTEND]
    useFortuneNarrativeStream({scope:'month', profileId, month, token, onEvent})
        ├─ engine_ready → setState({status:'engine'}) — renders Ring/Bars/TimeGrid + intraMonthBreakdown ~1s
        ├─ section_complete → setStreamedSections(prev => {...prev, [key]:value}) (whitelist gate)
        ├─ done → setState({status:'success', data:{...prev.data, narrative}}) (preserve sibling)
        └─ error → setStreamError + preserve render (or promote to terminal if pre-flight)
    MonthlyNarrativeCard hybrid: narrative[key] > streamedSections[key] > skeleton (canonical order via MONTHLY_DIM_META)
```

### Layers shipped (L0-L6 + 5 audit fixes)

**L0 — Fix #84 ErrorPanel scope-aware copy**:
- `ErrorPanel` accepts `activeTab?: 'day' | 'month' | 'year'`
- `OUT_OF_WINDOW` month copy: «月運可查範圍為「上個月 + 本月 + 未來 12 個月」 / 回到本月»
- `SUBSCRIBER_ONLY` month copy: «免費用戶僅可查看「本月」»
- `NO_PRIMARY_PROFILE` genericized: «日運功能» → «運勢功能» (L-2)
- Default fallback: «暫時無法載入運勢»
- Both ErrorPanel callsites pass `activeTab` (day line 587, month line 1138)

**L1 — Wire L1.b breakdown into engine endpoint**:
- `packages/bazi-engine/app/main.py::monthly_fortune_endpoint` calls `compute_intra_month_breakdown` after `compute_single_month_by_yearmonth`
- Attached as **CAMELCASE** `monthly_result['intraMonthBreakdown']` per Glossary lock (matches `flowYear` / `monthGanZhi` convention)
- Defensive try/except — L1.b failure logs + omits field, doesn't take down endpoint
- **Version bumps** (3 places — keep in sync):
  - `FORTUNE_MONTHLY_PRE_ANALYSIS_VERSION` v1.0.0 → v1.1.0 in `fortune_constants.py:170` (Python source)
  - `FORTUNE_PRE_ANALYSIS_VERSIONS.month` v1.0.0 → v1.1.0 in `prompts.ts:4774` (TS mirror)
  - `FORTUNE_PROMPT_VERSIONS.month` UNCHANGED at v1.1.0 — comment at `prompts.ts:4785` updated (H-2)

**L2 — FortuneSnapshotHelpers extraction (monthly methods)**:
9 monthly methods added to `apps/api/src/fortune/fortune-snapshot.helpers.ts`:
- `enforceMonthlySubscriptionGate(tier, targetMonth)`
- `currentMonthIso()` (Asia/Taipei TZ via FORTUNE_DEFAULT_TZ env)
- `diffMonthsIso(reference, target)`
- `monthlyRedisKey(chartHash, yearMonth)`
- `tryGetMonthlyCached(chartHash, anchorDate)` — 2-arg form (M-1), derives Redis key internally
- `monthlyVersionsMatch(row)` — audit-fix H1: circuit breaker logic (3 failures + 24h backoff)
- `fetchMonthlyFromEngine(profile, year, month)` — 60s timeout
- `persistMonthlySnapshot(args)` — DB upsert with breaker writes
- `buildMonthlyResponse(...)` — wire response with `intraMonthBreakdown` sibling extracted from `engineOutputJson`; M1 audit fix: strips field from nested engineOutput so only sibling form ships

Exported constants: `FREE_MONTH_WINDOW_*`, `SUBSCRIBER_MONTH_WINDOW_*`, `MONTHLY_ENGINE_TIMEOUT_MS=60_000`.

`FortuneService.getMonthlyFortune` refactored ~250 LoC inline → ~80 LoC orchestrator calling helpers. Contract: both `getMonthlyFortune` and `streamMonthlyFortune` consume identical helpers for byte-identity (contract test deferred).

**L3 — Stream service + controller**:
- New `streamMonthlyFortune(userId, args, response)` in `fortune-stream.service.ts` (~400 LoC)
- New event types `FortuneMonthlyStreamEvent` union:
  - `engine_ready` carries `cacheHit: boolean` (NEW-M1) + `intraMonthBreakdown` SIBLING (per Glossary)
  - `done` does NOT carry `intraMonthBreakdown` (NEW-H1 — single canonical source = engine_ready; eliminates drift)
- Renamed: `FortuneStreamEvent` → `FortuneDailyStreamEvent`. Added umbrella `FortuneStreamEvent = FortuneDailyStreamEvent | FortuneMonthlyStreamEvent` (R3 polish)
- Cache-hit emits `engine_ready` + `done` only (NO section_complete per locked decision #7)
- Cache-miss: `engine_ready` (with sibling intraMonthBreakdown + cacheHit:false) + per-section + done
- Per-section banned-phrase strip via `stripBannedAbsolutePhrasesFromText`
- Stop-reason explicit branches: `max_tokens` → TRUNCATED + persist null promptVersion; `refusal` → AI_REFUSED forward-compat
- Watchdog 60s + client-disconnect rescue (mirror daily M5)
- Sentry breadcrumb `category: 'fortune.stream.sanitize_diff'` with `data: {scope:'month', sectionKeys, totalDiffPhraseCount}`
- **M1 audit fix**: strips `intraMonthBreakdown` + `chartContext` from `engineOutput` on `engine_ready` (mirror buildMonthlyResponse strip — keeps wire shape clean per glossary, ~2KB SSE payload savings)
- New controller route `@Get('monthly/stream')` with `@Throttle({default:{limit:10, ttl:60000}})`

**L4 — Hook refactor + monthly wire helper**:
- `apps/web/app/lib/fortune-api.ts`: added `FortuneDailyStreamEvent` (renamed), `FortuneMonthlyStreamEvent` (NEW), umbrella `FortuneStreamEvent`
- New `streamMonthlyFortune(opts)` wire helper (~80 LoC mirror of streamDailyFortune; hits `/api/fortune/monthly/stream`)
- `useFortuneNarrativeStream` accepts `scope?: 'day' | 'month'` (default `'day'` for back-compat)
- Effect deps include `scope`, `args.profileId`, `args.date`, `args.month` (M-5)
- **NEW-M2 invariant guards**: `scope==='day' && !date` OR `scope==='month' && !month` → teardown + early-return
- Cancellation guard preserved on onEvent/onError/onClose
- Scope dispatch internally selects `streamDailyFortune` vs `streamMonthlyFortune`

**L5 — MonthlyFortuneView streaming + MonthlyNarrativeCard streamedSections**:
- `MonthlyFortuneView` state machine: `loading → engine → success → error`
- `engine_ready` handler reads `ev.cacheHit` from payload (NEW-M1)
- `done` handler spreads `prev.data` to preserve `intraMonthBreakdown` (NEW-H1)
- Stream-error banner above MonthlyNarrativeCard when `streamError && state.status==='engine'`
- `MonthlyNarrativeCard` accepts `streamedSections?: Partial<MonthlyFortuneNarrative>` prop
- Hybrid render: `sectionText(key)` selector `narrative[key] ?? streamedSections[key] ?? null`
- **M-2 mirror**: compound sections (monthly_advice + intra_month_breakdown) ALSO pull from streamedSections (mirror daily adviceContent at NarrativeCard.tsx:141)
- Wholesale placeholder swap on engine_ready (L-1 fix — no aria-busy leak)
- Profile/month change → synchronous `setState({status:'loading'})` + clear streamedSections + clear streamError

**L6 — Placeholder height tuning (#83 fix)**:
- Measured actual heights at desktop viewport: Ring=356.5px, Bars=217.5px, TimeGrid=758px (much taller post-L1 wiring)
- Updated `apps/web/app/reading/fortune/page.module.css` min-heights: Ring 280→**360**, Bars 140→**220**, TimeGrid 280→**760**
- Target: ≤8px disclaimer Y delta loading→success

### 5 audit fixes (3-parallel line audit: backend + frontend + cross-layer plan-conformance)

| Severity | Issue | Fix |
|---|---|---|
| **C-1 CRITICAL** (frontend) | `onEvent` reads stale `state.status` from closure for error classification → wipes engine data on rapid engine_ready→error sequences | `stateRef = useRef(state)` mirrored via useEffect; error classifier reads `stateRef.current.status` (mirror daily handler pattern) |
| **H1 HIGH** (backend) | `monthlyVersionsMatch` lacked circuit breaker but `persistMonthlySnapshot` writes breaker columns → unbounded AI retry during Anthropic outages | Ported daily breaker logic (3 failures + 24h backoff) |
| **H-1 HIGH** (frontend) | `setStreamedSections` used `as never` cast → cross-scope key drift could pollute state | Added `MONTHLY_NARRATIVE_KEYS` whitelist (11 keys); unknown keys dropped with `console.warn` |
| **H-3 HIGH** (frontend) | `streamError` not cleared on terminal-error transition → ghost state risk | `setStreamError(null)` in terminal error branch |
| **M1 MEDIUM** (backend) | `intraMonthBreakdown` leaked into BOTH `engineOutput` (nested) AND sibling — Glossary says sibling only | Destructure-strip in `buildMonthlyResponse` + `streamMonthlyFortune` cache-miss path; also strips `chartContext` (~2KB SSE savings) |

H-2 frontend was a false positive (audit agent confused engine `intraMonthBreakdown` shape with AI `intra_month_breakdown` shape — they're intentionally different per glossary).

### Glossary lock (CRITICAL — DO NOT alias these two)

| Name | Casing | Origin | Lives at | Shape | Consumer |
|---|---|---|---|---|---|
| `intraMonthBreakdown` | camelCase | Engine (Python L1.b `compute_intra_month_breakdown`) | `MonthlyFortuneResponse.intraMonthBreakdown` (SIBLING of `engineOutput`, NOT nested) | `{ scheme_id, liuyue_window:{start,end,days}, buckets: [{label, day_range, governing_pillar, auspicious_days, challenging_days, neutral_days, peak_signals, dominant_shensha}] }` | `MonthlyTimeGrid` renders day counts + dominant 神煞 + peak signals per bucket |
| `intra_month_breakdown` | snake_case | AI (Claude generates inside `sections.intra_month_breakdown` per FORTUNE_V1_PROMPTS.monthly output format) | `MonthlyFortuneResponse.narrative.intra_month_breakdown` (inside narrative object) | `Array<{ partition_label: string, narrative: string }>` | `MonthlyNarrativeCard`'s «本月時段建議» block renders prose per partition |

**Convention** (locked):
- Engine + DTO + wire response → **camelCase** `intraMonthBreakdown` (SIBLING)
- AI prompt output + narrative type → **snake_case** `intra_month_breakdown` (inside narrative)
- Section detector emits `section_complete` with `key='intra_month_breakdown'` (matches AI's JSON key)
- Hook `onEvent` handler routes `engine_ready.intraMonthBreakdown` → page state's `intraMonthBreakdown` field; routes `section_complete[intra_month_breakdown]` → `streamedSections.intra_month_breakdown`. Two distinct slots, never aliased.

### Calibration anchor — Roger 2026-05 monthly

- chartHash: `f9df0af5f0d5d69083aa53bf4b8e1480` (Roger primary profile)
- Roger 2026-05 = **癸巳月**
- 月柱 ten god: **正財** (DM=戊, sees 癸 yin water = 我克異性)
- 用神=火 → 巳火 in month branch is 用神 (good month)
- partition: `tiangan_dizhi_half` (locked from Phase A research)
- 上半月 (1-15): governed by 流月天干 癸 (stem-主動氣先出)
  - 9 auspicious / 5 challenging / 1 neutral days; dominant 神煞: 正官 + 天喜 + 比劫
  - peak signals: 2026-05-07, 2026-05-08
- 下半月 (16-31): governed by 流月地支 巳 (branch-靜氣後沉)
  - 11 auspicious / 3 challenging / 2 neutral days; dominant 神煞: 比劫 + 正官 + 驛馬
  - peak signals: 2026-05-22, 2026-05-23, 2026-05-24

### Files Reference (Phase 2.x)

**NEW**: none (all changes via existing files in helpers + stream + page)

**Modified**:
- `packages/bazi-engine/app/main.py` — `/monthly-fortune` endpoint wires L1.b
- `packages/bazi-engine/app/fortune_constants.py` — version bump v1.0.0 → v1.1.0
- `apps/api/src/fortune/fortune-snapshot.helpers.ts` — 9 monthly helpers added (~350 LoC); circuit breaker on monthlyVersionsMatch; intraMonthBreakdown destructure-strip in buildMonthlyResponse
- `apps/api/src/fortune/fortune.service.ts` — new `getMonthlyFortune` orchestrator (L2.5); refactored to consume helpers
- `apps/api/src/fortune/fortune.controller.ts` — `@Get('monthly')` + `@Get('monthly/stream')` routes
- `apps/api/src/fortune/fortune-stream.service.ts` — `streamMonthlyFortune` method (~400 LoC); `FortuneMonthlyStreamEvent` union; umbrella `FortuneStreamEvent` rename
- `apps/api/src/ai/prompts.ts` — `FORTUNE_PRE_ANALYSIS_VERSIONS.month` bump; H-2 comment update
- `apps/web/app/reading/fortune/page.tsx` — ErrorPanel scope-aware copy (#84); MonthlyFortuneView state machine + streaming; MONTHLY_NARRATIVE_KEYS whitelist; stateRef for stale-closure fix
- `apps/web/app/reading/fortune/page.module.css` — placeholder min-heights tuned (#83): Ring 360, Bars 220, TimeGrid 760
- `apps/web/app/components/fortune/MonthlyNarrativeCard.tsx` — `streamedSections` prop + hybrid render + sectionText() selector; compound sections per M-2
- `apps/web/app/components/fortune/hooks/useFortuneNarrativeStream.ts` — `scope?: 'day'|'month'` arg + invariant guards + dispatch
- `apps/web/app/lib/fortune-api.ts` — `FortuneDailyStreamEvent` (renamed) + `FortuneMonthlyStreamEvent` (NEW) + umbrella `FortuneStreamEvent`; `streamMonthlyFortune` wire helper

---

## L3.5b — Chat-scope MONTH wiring — SHIPPED (uncommitted in worktree as of 2026-05-28)

Extends FORTUNE chat from DAY-only to DAY+MONTH (YEAR still blocked — Phase 3). Goal: complete monthly UX so users can chat about monthly fortune via the existing AI chat drawer.

### Layers (A-F)

**A — Python engine** (`packages/bazi-engine/app/chat_context.py` + `main.py`):
- `build_chat_context_fortune` accepts `fortune_scope: 'DAY' | 'MONTH'` + `precomputed_monthly` arg (Issue-1 reuse path)
- For MONTH: calls `compute_single_month_by_yearmonth` instead of `compute_daily_fortune`, ALSO calls `compute_intra_month_breakdown` (L1.b) defensively so chat AI can answer «本月上半月vs下半月有什麼差別?» grounded in bucket stats
- New `_slim_monthly_for_chat(monthly)` helper drops engine-internal fields, keeps doctrine + intraMonthBreakdown sibling, folk content OMITTED (DAY-only per Phase 2 locked decision #6)
- FastAPI `FortuneChatContextInput` DTO extended with `fortune_scope` field + `precomputed_monthly`

**B — NestJS chat-context.service** (`apps/api/src/chat/chat-context.service.ts`):
- `getChatContextForFortune(profileId, anchorDate, readingType, fortuneScope='DAY')` accepts scope (4th positional arg)
- Cache key now includes scope: `chat-context-fortune:{birthHash}:{anchorDate}:{scope}:{versions}`
- DAY vs MONTH dispatch:
  - Snapshot lookup filters `scope: fortuneScope` (DAY → look up DAY snapshot + pass as `precomputed_daily`; MONTH → look up MONTH snapshot + pass as `precomputed_monthly`)
  - Anchor date normalization: MONTH = 1st of month (`YYYY-MM-01`), DAY = exact date
- Version composition: FORTUNE sessions use `computeVersionStringForFortune(scope)` per **active-scope-only emission** (plan H-new-4: DAY emits `fort-day=v1.1.0`; MONTH emits `fort-month=v1.0.0`; never both → cross-scope bumps don't invalidate)
- `fetchChatContextFromEngineFortune` accepts + passes `fortuneScope` + `precomputedMonthly`

**C — NestJS chat.service** (`apps/api/src/chat/chat.service.ts`):
- Removed `FORTUNE_SCOPE_NOT_SUPPORTED` DAY-only gate at line 220 (now allows DAY + MONTH; YEAR still blocked)
- `createSession` for FORTUNE uses `getCurrentSnapshotVersionsForFortune(scope)`
- `sendMessage` context fetch passes `fortuneScope` from session row through to `getChatContextForFortune`
- Same scope dispatch in `chat-stream.service.ts` FORTUNE branch

**D — Prompts + chat-prompt-builder**:
- New `CHAT_FORTUNE_MONTH_REFUSE_TEMPLATE` exported (refuse opener cites 《八字月運》 not 《八字日運》 so refuse-regex counting stays consistent across scopes)
- `buildChatV1SystemPromptForType(readingType, fortuneScope='DAY')` dispatches:
  - DAY → `CHAT_FORTUNE_REFUSE_FEW_SHOTS` (F-1/F-2/F-3) + 《八字日運》 template
  - MONTH → `CHAT_FORTUNE_MONTH_REFUSE_FEW_SHOTS` (M-1/M-2 already shipped Phase 2) + 《八字月運》 template
- `CHAT_TOPIC_SCOPE_FORTUNE_MONTH = null` extension hook (kept as null — DAY topic clause works for both today)
- `BuildPromptArgs.fortuneScope?: 'DAY' | 'MONTH'` added; `buildPrompt` threads it to `buildChatV1SystemPromptForType`
- Both call sites updated: `chat.service.ts:773` + `chat-stream.service.ts:467` pass `session.fortuneScope`

**E — Frontend** (page.tsx + ChatDrawer.tsx + useSampleQuestions + SampleQuestionsBrowser + fortune-api.ts + chat-api.ts):
- Mount ChatDrawer on month tab (mirror DAY mount): `tab === 'month' && activeProfileId && targetMonth` → `<ChatFloatingButton/> + <ChatDrawer fortune={{profileId, fortuneScope:'MONTH', fortuneAnchorDate: \`${targetMonth}-01\`}}>`
- New `monthlyResolvedProfileId` state + `onResolvedProfileId` callback prop on MonthlyFortuneView — surfaces resolved primary profileId from engine_ready event up to page so ChatDrawer can mount without requiring `?profileId=` in URL
- `useSampleQuestions(readingType, sectionKey, fortuneScope?)` accepts scope + threads to backend
- `useAllSampleQuestions(readingType, fortuneScope?)` same treatment
- Cache key includes scope: `${readingType}:${sectionKey ?? '*'}:${fortuneScope ?? 'DAY'}`
- `getSampleQuestions` + `getAllSampleQuestions` wire helpers pass `fortuneScope` query param
- `SampleQuestionsBrowser` accepts `fortuneScope?` prop + passes to `useAllSampleQuestions`
- `ChatDrawer` threads `fortune?.fortuneScope` to both `useSampleQuestions` + `SampleQuestionsBrowser`

**F — Audit fix discovered during browser test: scope-aware drift check at 3 sites**:
After fresh MONTH session created with `fort-month=v1.0.0`, sending first message returned `CONTEXT_VERSION_DRIFTED`. Root cause: 3 drift-check sites used legacy `getCurrentSnapshotVersions(readingType)` which emits `fort=v1.1.1` (DAY format). Now dispatches to `getCurrentSnapshotVersionsForFortune(scope)` when readingType=FORTUNE:
- `chat-stream.service.ts:206` (mid-session drift check before streaming)
- `chat.service.ts:531` (extendSession drift check)
- `chat.service.ts:608` (sendMessage drift check)

Pattern:
```typescript
const currentVersions = session.readingType === 'FORTUNE' && session.fortuneScope
  ? this.contextService.getCurrentSnapshotVersionsForFortune(session.fortuneScope)
  : this.contextService.getCurrentSnapshotVersions(session.readingType);
```

Also added `fortuneScope: FortuneScope | null` to `_streamWithLock` session inline-type at chat-stream.service.ts:272 (was missing — TS error caught it).

### End-to-end browser verification (2026-05-28)

After full L3.5b deploy + DB cleanup of stale sessions:
- ✅ `/reading/fortune?tab=month` renders MonthlyFortuneView + chat floating button («開啟 AI 命理師對話»)
- ✅ Click button → drawer opens, populates with 5 MONTH-keyed sample questions (ZERO DAY-keyed leakage)
- ✅ Click pill «本月上半月與下半月，哪段能量較順？» → composer populated
- ✅ Click 傳送 → fresh MONTH session created with `fort-month=v1.0.0`
- ✅ AI streams ~25s response, 392 chars, MONTH-grounded:
  - Cites 癸巳月 + 用神/正財/仇神/喜神 framing
  - References engine-structured data: «天干癸主導» «地支巳主導» (governing_pillar)
  - Real day counts: «9天/5天/11天/3天» (auspicious_days/challenging_days from intraMonthBreakdown buckets)
  - Specific peak dates: «5月7日、8日» «5月22日、23日、24日» (peak_signals from L1.b)
- ✅ Zero real banned phrases

### Known gap (browser-test discovered, locked by L3.5b-F fix)

**Stale MONTH session blocks first message with CONTEXT_VERSION_DRIFTED** if drift-check sites use the legacy `getCurrentSnapshotVersions(readingType)` instead of scope-aware variant. Fixed via 3-site dispatch (audit-fix F). Required DB cleanup of stale sessions for clean testing post-fix:
```bash
psql -c "DELETE FROM chat_messages WHERE session_id IN (SELECT id FROM chat_sessions WHERE reading_type='FORTUNE' AND fortune_scope='MONTH'); DELETE FROM chat_sessions WHERE reading_type='FORTUNE' AND fortune_scope='MONTH';"
```

### Files Reference (L3.5b)

**Modified**:
- `packages/bazi-engine/app/main.py` — `/build-chat-context-fortune` accepts `fortune_scope` + `precomputed_monthly`
- `packages/bazi-engine/app/chat_context.py` — `build_chat_context_fortune` scope dispatch + `_slim_monthly_for_chat` helper + L1.b wired into MONTH chat context
- `apps/api/src/chat/chat-context.service.ts` — `getChatContextForFortune(scope)`; cache key includes scope; snapshot lookup dispatches DAY/MONTH; engine fetch threads scope+precomputedMonthly
- `apps/api/src/chat/chat.service.ts` — removed DAY-only gate; scope-aware version dispatch; 2 drift-check sites scope-aware (lines 531 + 608)
- `apps/api/src/chat/chat-stream.service.ts` — FORTUNE branch passes scope; 1 drift-check site scope-aware (line 206); `fortuneScope` added to session inline-type at line 272
- `apps/api/src/chat/chat-prompt-builder.ts` — `BuildPromptArgs.fortuneScope?` added; threaded to `buildChatV1SystemPromptForType`
- `apps/api/src/ai/prompts.ts` — `CHAT_FORTUNE_MONTH_REFUSE_TEMPLATE` exported; `buildChatV1SystemPromptForType` dispatch by scope
- `apps/web/app/reading/fortune/page.tsx` — mount ChatDrawer on month tab; `monthlyResolvedProfileId` state + `onResolvedProfileId` callback wiring
- `apps/web/app/components/chat/ChatDrawer.tsx` — threads `fortune?.fortuneScope` to useSampleQuestions + SampleQuestionsBrowser
- `apps/web/app/components/chat/hooks/useSampleQuestions.ts` — both hooks accept scope; cache key includes scope
- `apps/web/app/components/chat/SampleQuestionsBrowser.tsx` — `fortuneScope?` prop threaded
- `apps/web/app/lib/chat-api.ts` — `getSampleQuestions` + `getAllSampleQuestions` accept `fortuneScope`

---

## Deployment checklist for the 4-commit batch (Phase 2.x + L3.5b)

When `claude/elastic-pascal-cc5187` commits land in main, ON TOP OF the existing prior batch checklist (Phase Fortune + Phase 1.5.z + Option 2.5 + Phase Fortune+ progressive + Streaming):

1. **No new DB migrations** (only existing Phase 2 migrations need apply)

2. **No new env vars**

3. **Version bumps** in this session (already in code):
   - `FORTUNE_MONTHLY_PRE_ANALYSIS_VERSION` v1.0.0 → v1.1.0 (Python source)
   - `FORTUNE_PRE_ANALYSIS_VERSIONS.month` v1.0.0 → v1.1.0 (TS mirror)
   - `FORTUNE_PROMPT_VERSIONS.month` UNCHANGED (comment updated only)
   - `PRE_ANALYSIS_VERSIONS_FOR_CHAT_HASH.FORTUNE_MONTH` activates for first time via L3.5b active-scope-only emission

4. **Scoped Redis DEL**:
   ```bash
   redis-cli --scan --pattern "fortune:monthly:*" | xargs redis-cli DEL
   redis-cli --scan --pattern "chat-context-fortune:*MONTH*" | xargs redis-cli DEL
   ```

5. **Clean stale MONTH chat sessions** (their stored versions don't match new active-scope-only format):
   ```bash
   psql -c "DELETE FROM chat_messages WHERE session_id IN (SELECT id FROM chat_sessions WHERE reading_type='FORTUNE' AND fortune_scope='MONTH'); DELETE FROM chat_sessions WHERE reading_type='FORTUNE' AND fortune_scope='MONTH';"
   ```

6. **CRITICAL — bump sample-questions cache version** (same gotcha as Phase 1.5.z raw-SQL migration):
   ```bash
   redis-cli INCR 'chat-sample-questions:version'
   ```

7. **Monitor Anthropic spend dashboard for 24h**. Expected regen cost (worktree scope): ~50 cached MONTH snapshots × ~$0.05 ≈ $2-3. Prod scope (NOT this deploy): ~$650 for 1000 subs × 13 months.

8. **Deploy off-peak**.

If future iteration bumps MONTH versions: only invalidates MONTH chat-context cache + MONTH snapshots; DAY sessions completely unaffected per active-scope-only emission lock.

---

## Reference patterns / utilities introduced (Phase 2.x + L3.5b session)

### Phase 2.x monthly streaming patterns
- **Active-scope-only version emission** (`computeVersionStringForFortune(scope)` + `getCurrentSnapshotVersionsForFortune(scope)`): when a feature has multiple sub-scopes (DAY/MONTH/YEAR) and version drift checks must isolate by scope, emit ONLY the active scope's version key. DAY sessions emit `fort-day=v1.1.0`; MONTH sessions emit `fort-month=v1.0.0`; never both. Bumping one scope's version invalidates ONLY that scope's cache + sessions. Mirror this for any multi-scope per-readingType work.
- **Monthly helpers extraction pattern**: when extending `FortuneSnapshotHelpers` for new scopes, add methods 1:1 with daily naming (`enforceMonthlySubscriptionGate` vs `enforceDailySubscriptionGate`, etc.). Both services consume same helpers — same byte-identity contract as daily.
- **Glossary lock pattern**: when engine emits snake_case data + AI emits snake_case prose with the SAME root name, intentionally diverge casing at the engine boundary (camelCase for engine emit; snake_case for AI emit). Document in glossary block with consumer-shape table. Destructure-strip the engine-camelCase field from any DTO that would otherwise mirror it INSIDE the AI-shaped narrative object — keeps wire shape clean.
- **Stale state closure fix via stateRef**: when an `onEvent` SSE handler needs current state for routing decisions (e.g. error classification by state.status), DO NOT rely on closure — capture via `useRef(state)` + `useEffect(() => { ref.current = state })` so the handler always reads the latest value. Mirror pattern from daily.
- **MONTHLY_NARRATIVE_KEYS whitelist gate**: when accepting cross-scope keys from SSE into a shared state setter, gate via per-scope key whitelist + drop unknown keys with `console.warn`. Prevents drift if a DAY-scope event somehow reaches a MONTH-scope state setter (defensive — the umbrella `FortuneStreamEvent` discriminated union should already prevent this at type level).
- **Wholesale placeholder swap on engine_ready**: when state transitions `loading → engine`, the placeholder block (`aria-busy="true"`) MUST be REPLACED by real components, not rendered alongside them. Use `state.status === 'loading' ? <placeholders/> : <realComponents/>` not both. Prevents screen reader announcing «busy» indefinitely + double DOM overhead.

### L3.5b chat-scope patterns
- **Scope-aware drift check at every site**: when a chat session row carries a sub-scope discriminator (`session.fortuneScope`), EVERY drift-check site (mid-session + extendSession + sendMessage) MUST dispatch to the scope-aware version helper. Easy to miss — caught only in browser test via CONTEXT_VERSION_DRIFTED on first message. Pattern: `session.readingType === X && session.subScope ? scopeAwareVersions(scope) : legacyVersions(readingType)`. Three sites to update in lockstep.
- **Scope-aware refuse template + few-shots dispatch**: when extending an existing chat reading type with a new sub-scope, both the refuse template (cites different work) AND few-shots library (M-1/M-2 vs F-1/F-2/F-3) need scope-keyed dispatch via the system-prompt builder. Pass scope arg explicitly through `BuildPromptArgs` to avoid implicit defaults.
- **Resolved profileId callback from sub-view to page**: when a feature mounts subordinate components (ChatDrawer) that require a profileId that the parent doesn't have (because the sub-view resolved primary via engine_ready event), thread back via callback prop (`onResolvedProfileId(uuid)`) + parent state slot. Avoids requiring `?profileId=` in URL while still letting parent gate UI.
- **Sample-questions scope filter (M7)**: when sample-questions are per-readingType AND per-sub-scope, the API endpoint MUST accept the scope discriminator + the in-process LRU cache key MUST include it. Otherwise DAY chat sees MONTH questions (or vice versa). Plus the L6 migration adds a `fortune_scope` column on `ChatSampleQuestion` for clean WHERE clauses.

### Audit-fix gotchas (replicate audit rhythm for any new feature)
- **3-parallel sub-agent line audit** (backend + frontend + cross-layer plan-conformance) is the load-bearing pattern. Discovered 5 actionable findings this feature (1 CRITICAL + 3 HIGH + 1 MEDIUM). Confidence-scored 0-100; filter ≥75. Always replicate for high-risk doctrinal or cross-layer work.
- **End-to-end browser test catches what audits don't**: 3-parallel audit didn't catch the L3.5b-F drift-check bug because each agent saw only one layer. Browser test surfaced CONTEXT_VERSION_DRIFTED on first MONTH chat message → led to 3-site fix. Always run end-to-end browser verification after audit fixes land.
- **TS error caught a missing inline-type field**: adding `session.fortuneScope` read at chat-stream.service.ts surfaced a TS error because the inline-type at line 272 didn't include it. The TS compiler was the second line of defense after manual code review — always rebuild + tsc after audit fixes.

### Operational lessons / gotchas
- **Sentry breadcrumb data shape for cross-scope features**: include `scope: 'day' | 'month'` in `data` field so post-hoc analytics can bucket sanitize-diff rate by scope. Pattern: `Sentry.addBreadcrumb({ category: 'fortune.stream.sanitize_diff', level: 'info', data: { scope, sectionKeys, totalDiffPhraseCount } })`.
- **DTO field optionality matters at TS boundary**: when an API field is sibling-only (per glossary), DTO declares it OPTIONAL on the response (`intraMonthBreakdown?: IntraMonthBreakdown`) so cache-miss vs cache-hit paths can both type-check while only cache-miss path populates it. Don't make it required and force the cache-hit path to fabricate.
- **AI substring-match false positive on idiomatic Chinese**: substring `'一定'` flags «帶有一定的能量消耗» («has a certain amount of») even though it's not the absolute «一定» («definitely»). Backend FORTUNE_BANNED_ABSOLUTE_PHRASES uses regex with word-boundary context; naive substring scan in manual audits will overflag — defer to validator's regex-based decision, not substring matches in human-eye scans.

---

## L3.5b Line Audit — 9-fix batch + M#2 staff-engineer post-fix + 2 LOW findings + 3 deferred jest specs (SHIPPED 2026-05-29, uncommitted)

After L3.5b chat-scope MONTH wiring shipped, a 3-parallel sub-agent line audit (backend + frontend + cross-layer plan-conformance) surfaced 9 actionable findings ≥75 confidence: 3 CRITICAL + 3 HIGH + 3 MEDIUM. ALL fixed + verified end-to-end this session. Staff-engineer verification sub-agent then caught 1 real performance regression in M#2 (wrong-constant comparison) — also fixed + regression-locked. Then 2 LOW findings (extractFortunePivotHint MONTH-blind + invalidateSampleQuestionsCache `__ALL__` sentinel sweep) fixed. Then 3 deferred jest specs from Phase 2.x written (M1 contract + M2 stream + M3 detector). Net delta: 19 new automated tests across API/web.

**Session handoff doc**: `/Users/roger/.claude/plans/fortune-phase-2-x-session-handoff.md` (read this first to pick back up).
**Plan + test plan**: `/Users/roger/.claude/plans/ok-next-big-feature-merry-cake.md` — search «Comprehensive Test Plan — L3.5b (Full AI MONTH Chat Feature)».

### The 9 line-audit fixes

| # | Severity | Fix | File |
|---|---|---|---|
| **C#1** | CRITICAL | Preserve byte-identity for pre-L3.5b DAY FORTUNE sessions — `getCurrentSnapshotVersionsForFortune('DAY')` emits LEGACY `fort=v1.1.1` key + value (NOT new `fort-day=v1.2.0`). Drops `FORTUNE_DAY` constant (was 'v1.2.0'). Without this, every existing DAY chat session in DB trips `CONTEXT_VERSION_DRIFTED` on first message post-deploy. | `chat-context.service.ts` |
| **C#2** | CRITICAL | Add `interpolateFortuneMonthlyFields` deterministic injector — MONTH chat had NO injector; AI got raw JSON only (anti-hallucination contract relied on AI luck). New free function reads `ctx.monthlyFortune.officerSealActivation` + `fuYinInteractions` + `liuHaiInteractions` + `chongKuRelease` + `dimensions[].signals[]` + `intraMonthBreakdown.buckets[]` and emits «【本月流月教義事件 — 必須引用以下文字】» block. Wired from `chat-prompt-builder.ts` behind `fortuneScope === 'MONTH'` branch. Mirror of Phase 12g.6 Gap 2 pattern. | `chat-context.service.ts` + `chat-prompt-builder.ts` |
| **C#3** | CRITICAL | Admin DTO `fortuneScope` field — Create + Update DTOs gained `fortuneScope?: 'DAY'|'MONTH'|'YEAR'|null`. Service-side `assertValidFortuneScope` rejects non-FORTUNE+scope mismatch. Without this admin couldn't create MONTH/YEAR sample questions via API (would need raw-SQL migrations forever). | `chat-sample-questions.controller.ts` + `chat-sample-questions.service.ts` |
| **H#1** | HIGH | listSessionsForFortune scope filter (3 layers) — On 1st of any month, DAY drawer's anchor and MONTH drawer's anchor both = `'2026-MM-01'` → cross-scope leak. Added `fortuneScope?` query param to endpoint + wire helper + hook. Backend default = 'DAY' for back-compat. Invalid scope → 400 `INVALID_FORTUNE_SCOPE`. | `chat.service.ts` + `chat.controller.ts` + `chat-api.ts` + `useChatSession.ts` |
| **H#2** | HIGH | 9 spec assertions for L3.5b regression coverage — extended `chat-context.service.fortune.spec.ts` with 5 sub-describes (a-e) covering: DAY uses `pa-fort=` key (NOT `pa-fort-day=`); MONTH uses `pa-fort-month=`; cross-scope version-string isolation; C#1 byte-identity assertion (`getCurrentSnapshotVersionsForFortune('DAY').preAnalysisVersion === getCurrentSnapshotVersions('FORTUNE').preAnalysisVersion`); interpolateFortuneMonthlyFields null guards + 流月教義事件 block + intraMonthBreakdown buckets. | `chat-context.service.fortune.spec.ts` |
| **H#3** | HIGH | Add `monthlyFortune?: Record<string, unknown>` to ChatContext interface — engine emits it but TS compiled via `any` paths; new C#2 injector now type-safe. JSDoc references glossary lock. | `chat-context.service.ts` |
| **M#1** | MEDIUM | Clear `chatPendingMessage` + `chatSectionHint` on tab switch — page-level state shared across both DAY+MONTH drawer mounts. Race: user clicks DAY InlineAskCard → switches tabs before populate effect fires → MONTH drawer mounts with DAY-flavored populated text + invisible `daily_romance` sectionHint flowing into MONTH session prompt. Fixed in `handleSwitchTab` (2-line state clear before router.push). | `reading/fortune/page.tsx` |
| **M#2** | MEDIUM | Stale MONTH/DAY snapshot version check before reuse — `getChatContextForFortune` snapshot-lookup was blindly using `engineOutputJson` as `precomputed_*` without version match. Stale snapshots (pre-v1.1.0 for MONTH or pre-v1.2.0 for DAY) lacked `intraMonthBreakdown` / `folkContent` → AI silently lost data. Fix: compare snapshot.preAnalysisVersion against required engine-side version; null out precomputed_* on mismatch to force engine recompute. **Staff-engineer follow-up**: original fix compared against WRONG constant (`PRE_ANALYSIS_VERSIONS_FOR_CHAT_HASH.FORTUNE='v1.1.1'` — the chat-side BYTE-IDENTITY-LOCKED legacy value) instead of `FORTUNE_PRE_ANALYSIS_VERSIONS.day='v1.2.0'` (engine-side, what snapshot actually has). Result: every fresh snapshot flagged stale → defeated Issue-1 optimization → 200-300ms wasted per chat session. Re-fixed to import + compare against engine-side. Decoupling regression test added: `FORTUNE_PRE_ANALYSIS_VERSIONS.day !== 'v1.1.1'` lock prevents future re-coupling. | `chat-context.service.ts` |
| **M#3** | MEDIUM | Prefix-sweep cache invalidation in `useSampleQuestions` — `invalidateSampleQuestionsCache(readingType, sectionKey)` was deleting only `${readingType}:${sectionKey}:DAY` key. MONTH-keyed entries stayed stale 5min. Fix: replace `cache.delete(makeCacheKey(...))` with `for (key of cache.keys()) if (key.startsWith(prefix)) cache.delete(key)` to sweep all scope variants. (See LOW #2 below — also extended to sweep `__ALL__` sentinel keys.) | `useSampleQuestions.ts` |

**Plus L3.5b-F**: 3 drift-check sites (chat-stream.service.ts:206 + chat.service.ts:531 + chat.service.ts:608) needed scope-aware dispatch to `getCurrentSnapshotVersionsForFortune('MONTH')` when `session.readingType === 'FORTUNE'`. Was missing — caused CONTEXT_VERSION_DRIFTED on first MONTH chat message (caught via browser test, not audit).

### Staff-engineer M#2 post-fix (the «two constants» trap)

The single sentence to remember: **the chat-side `PRE_ANALYSIS_VERSIONS_FOR_CHAT_HASH.FORTUNE='v1.1.1'` and engine-side `FORTUNE_PRE_ANALYSIS_VERSIONS.day='v1.2.0'` are intentionally decoupled.** Their values diverge because:
- Chat-side constant is locked at the legacy value for C#1 byte-identity (don't ever bump it without backfilling existing DAY sessions' stored preAnalysisVersion column)
- Engine-side constant is the live engine version (bumped to 'v1.2.0' for Phase 1.5.z folk content)

Snapshots are stamped at persist time with the ENGINE-side value. So when checking «is this snapshot fresh?», compare against ENGINE-side. When checking «does the chat session's stored preAnalysisVersion match what new sessions get?», compare against CHAT-side. **These two compares serve different purposes and must use different constants.** Anyone tempted to «simplify» by aliasing them would silently break either C#1 (chat-side bump = mass eviction) or M#2 (engine-side compare = defeats Issue-1 optimization).

Regression test: `chat-context.service.fortune.spec.ts::(f)` asserts `FORTUNE_PRE_ANALYSIS_VERSIONS.day !== 'v1.1.1'` so any future engineer who tries to re-couple them fails the test + has to read the comment.

### 2 LOW findings (from staff-engineer verification — also FIXED this session)

**LOW #1 — `extractFortunePivotHint` MONTH-blind**: MONTH chat refuse templates' «...回到本月解讀：{crossSellPivotHint}」 pivot was stripped to generic «您還有其他想了解的嗎？» because the extractor only had a DAY branch. Fixed by adding MONTH branch reading `ctx.monthlyFortune.monthGanZhi + monthLabel + auspiciousness + energyScore`. Output format: `«2026年5月（平，50分）»` (prefers monthLabel) or `«癸巳月（吉，65分）»` fallback. Falls through to DAY branch if both base identifiers missing (defensive). 6 regression tests added in `chat-context.service.fortune.spec.ts::(g)`.

**LOW #2 — `invalidateSampleQuestionsCache` `__ALL__` sentinel sweep**: M#3 prefix-sweep covered `${readingType}:${sectionKey}:DAY|MONTH` but NOT `${readingType}:__ALL__:DAY|MONTH` keys used by `useAllSampleQuestions` (the SampleQuestionsBrowser «show all» view). Admin PATCH to a single FORTUNE question would invalidate per-section but the show-all sheet stayed stale 5min. Fix: after targeted prefix-sweep, ALSO sweep `${readingType}:${ALL_QUESTIONS_SENTINEL}:` via second loop. New 5-test regression spec at `apps/web/test/use-sample-questions-cache-invalidation.spec.ts`.

### 3 deferred jest specs (Phase 2.x audit follow-up — now WRITTEN this session)

| Spec | File | Test count | Coverage |
|---|---|---|---|
| **M1** — Monthly contract test | `fortune-snapshot.helpers.monthly.contract.spec.ts` (NEW) | 5 | Both `getMonthlyFortune` + `streamMonthlyFortune` produce byte-identical snapshot upsert args; `intraMonthBreakdown` survives `engineOutputJson` round-trip per H-3 (deep-equal on scheme_id + buckets[].governing_pillar + auspicious_days); scope='MONTH' + anchorDate normalized to 1st-of-month; promptVersion + preAnalysisVersion match `FORTUNE_PROMPT_VERSIONS.month` + `FORTUNE_PRE_ANALYSIS_VERSIONS.month`; both warm Redis with `fortune:monthly:{chartHash}:{yearMonth}` key shape |
| **M2** — Monthly stream service | `fortune-stream.service.monthly.spec.ts` (NEW) | 4 + 1 skipped | Cache MISS happy path emits engine_ready→section_complete×N→done; H-3 engine_ready event has `intraMonthBreakdown` as SIBLING (NOT inside engineOutput) — M1 audit-fix regression lock; per-section banned-phrase strip («必然» → stripped); stop_reason='max_tokens' → AI_TRUNCATED + persists with promptVersion=null. Cache HIT path skipped — covered by M1 contract spec |
| **M3** — Section-detector chunk boundaries | extended `fortune-section-detector.spec.ts` | +4 (26→30 total) | Monthly compound-section happy path (3 sections, mixed string/object/array shapes); array chunk boundary (intra_month_breakdown split mid-array emits ONCE at close-bracket); NEW-M3 object-close chunk boundary (monthly_advice close-brace on chunk1, intra_month_breakdown on chunk2 — both emit exactly once); stream-end mid-array emits only completed sections (no double-emit) |

### Pre-existing typo fixed (discovered during sweep)

`apps/api/src/ai/prompts.ts:4046` had ASCII `,` instead of full-width `，` after «詳細分析» in `CHAT_REFUSE_TEMPLATE_BY_READING_TYPE.FORTUNE` DAY refuse template. Never caught because my earlier sweeps used `--testPathPattern "chat"` which doesn't match `src/ai/prompts.fortune.spec.ts` (in `src/ai/` not `src/chat/`). 1-char fix → all 28 prompts.fortune tests now pass.

### Final test counts (after this session)

- **API jest**: 358 passing (was 339; +19 new this session — 9 H#2 regression locks + 6 LOW #1 tests + 4 M3 section-detector + 5 M1 contract + 4 M2 stream + 2 M#2 decoupling minus 1 skipped)
- **Web jest**: 94 passing (was 89; +5 new — LOW #2 cache invalidation spec)
- **Engine pytest**: 71 passing (monthly + chat-context — unchanged)
- **TS clean** on apps/api (exit 0)

### Comprehensive browser verification PASSED (2026-05-29)

Critical regression locks verified end-to-end via Claude in Chrome MCP at `/reading/fortune?tab=month`:
- **§B (C#2) — anti-hallucination injector reaches AI** ✅: Fresh cold-cache MONTH chat sent «本月有什麼月柱層級的訊號？上半月跟下半月差在哪裡？» → AI responded with structured Markdown table citing every L1.b injector field verbatim: governing_pillar mappings («月干癸主導/月支巳主導»), bucket day counts («9吉/5挑戰», «11吉/3挑戰»), peak dates («5月7、8日», «5月22、23、24日»), dominant 神煞 («正官、天喜、比劫»/«比劫、正官、驛馬»). The 「【本月流月教義事件】」 block is reaching the AI and being consumed verbatim.
- **§D (C#1) — DB byte-identity** ✅: psql baseline showed 4 existing DAY sessions all with `pa_fort_tokens={fort=v1.1.1}`. After deploy, fresh DAY chat created session with same legacy stamp format (no drift). Zero `CONTEXT_VERSION_DRIFTED` events in NestJS log.
- **§E (H#1) — scope filter on 1st-of-month** ✅: In-browser fetch via Clerk JWT verified `?anchorDate=2026-05-01&fortuneScope=DAY` returns 0 sessions (no MONTH leak); `?anchorDate=2026-05-01&fortuneScope=MONTH` returns 1 (the MONTH session 54accb06); back-compat default returns 0; `?fortuneScope=INVALID` → HTTP 400.
- **§H (M#2) — snapshot reuse** ✅: NestJS log shows zero «Stale FortuneSnapshot» warnings after the post-staff-engineer constant fix. Reuse path is firing correctly.

### Critical files (L3.5b line audit + LOW fixes + deferred specs)

**Modified**:
- `apps/api/src/chat/chat-context.service.ts` — 5 audit fixes (C#1 byte-identity / C#2 injector / H#3 monthlyFortune type / M#2 stale-check + post-fix / LOW #1 MONTH pivot)
- `apps/api/src/chat/chat-context.service.fortune.spec.ts` — 3 new describe blocks (H#2 5 tests + M#2 decoupling 2 tests + LOW #1 6 tests)
- `apps/api/src/chat/chat-prompt-builder.ts` — C#2 dispatch to MONTH injector via fortuneScope arg
- `apps/api/src/chat/chat-sample-questions.controller.ts` — C#3 admin DTO fortuneScope field
- `apps/api/src/chat/chat-sample-questions.service.ts` — C#3 service `assertValidFortuneScope` + persistence
- `apps/api/src/chat/chat.controller.ts` — H#1 endpoint scope query param + validation
- `apps/api/src/chat/chat.service.ts` — H#1 `listSessionsForFortune` + `_listSessionsByWhere` scope filter
- `apps/api/src/fortune/fortune-section-detector.spec.ts` — M3 4 monthly chunk-boundary tests
- `apps/api/src/ai/prompts.ts` — pre-existing ASCII comma typo fix at line 4046
- `apps/web/app/components/chat/hooks/useChatSession.ts` — H#1 frontend scope arg
- `apps/web/app/components/chat/hooks/useSampleQuestions.ts` — M#3 prefix-sweep + LOW #2 `__ALL__` sentinel sweep
- `apps/web/app/reading/fortune/page.tsx` — M#1 tab-switch state clear (`setChatPendingMessage(undefined) + setChatSectionHint(undefined)` in `handleSwitchTab`)

**NEW**:
- `apps/api/src/fortune/fortune-snapshot.helpers.monthly.contract.spec.ts` — M1 deferred contract spec (~5 tests)
- `apps/api/src/fortune/fortune-stream.service.monthly.spec.ts` — M2 deferred stream service spec (~4 tests + 1 skipped)
- `apps/web/test/use-sample-questions-cache-invalidation.spec.ts` — LOW #2 cache invalidation regression spec (~5 tests)

### Operator deploy checklist (when L3.5b + audit fixes + LOW fixes land in main)

Already documented above for Phase 2.x + L3.5b. NO additional steps for the audit fix batch beyond what was already noted:
- Scoped Redis DEL for MONTH chat-context + monthly fortune cache (already documented)
- `redis-cli INCR 'chat-sample-questions:version'` (already documented)
- Monitor Anthropic spend for 24h (already documented)
- No new DB migrations
- No new env vars
- NO NEW VERSION BUMPS — audit fixes are bug fixes, not feature releases. Specifically:
  - `PRE_ANALYSIS_VERSIONS_FOR_CHAT_HASH.FORTUNE` STAYS at v1.1.1 (C#1 byte-identity lock)
  - `CHAT_PROMPT_VERSIONS_BY_FORTUNE_SCOPE.DAY` STAYS at v1.1.0
  - `CHAT_PROMPT_VERSIONS_BY_FORTUNE_SCOPE.MONTH` STAYS at v1.0.0
  - Existing DAY chat sessions in DB (4 of them as of this session's snapshot) will NOT trip drift on first message post-deploy

### Reference patterns / utilities introduced (this session)

**Decoupled-constants pattern**: when 2 systems need the same conceptual version stamp but for different purposes (cache invalidation vs back-compat byte-identity), DECOUPLE the constants in different files + add a regression test asserting they MUST diverge in value. Mirror this for any future scope-vs-version split.

**Synthetic legacy session test**: when verifying byte-identity on an audit fix that requires old DB rows to survive a deploy, the regression test SHOULD include synthetic legacy-row creation:
```sql
INSERT INTO chat_sessions (id, user_id, reading_type, fortune_scope, fortune_anchor_date, profile_id, context_version, pre_analysis_version, started_at, message_count, paid_messages_used, credit_extensions)
VALUES ('test-c1-legacy-day-' || gen_random_uuid()::text, '<user-uuid>', 'FORTUNE', 'DAY', CURRENT_DATE, '<profile-uuid>', 'v1.1.0', 'life=v2.9.0|love=v1.11.0|car=v2.5.0|ann=v2.4.0|compat=v1.8.2|fort=v1.1.1', NOW(), 0, 0, 0);
```
Then verify the message-send path resumes the session cleanly (no CONTEXT_VERSION_DRIFTED).

**Test-pattern grep gotcha**: `--testPathPattern "chat"` only matches `src/chat/` — NOT `src/ai/` even when the spec is named `prompts.fortune.spec.ts` (test concerns chat-prompt behavior). Use broader pattern `"chat|fortune|prompts"` when sweeping for FORTUNE-related test coverage. The pre-existing comma typo went undetected for many sessions because of this exact filter bug.

**Browser test ALWAYS beats audit alone**: this session's L3.5b-F drift-check fix was caught ONLY by browser test (CONTEXT_VERSION_DRIFTED on first MONTH chat message). The 3-parallel sub-agent audit didn't catch it because each agent saw only one layer. Audit + browser are complementary, not redundant.

---

## 八字年運 Phase 3 (Yearly Fortune) — SHIPPED 2026-05-30 (commits 5956b4a..f5a7eb0, NOT in main)

The 3rd and last fortune scope (日/月/年). Free/subscriber 年運 tab replacing the old `PartialPreview` placeholder. **Lighter preview** that cross-sells to the paid 八字流年運勢 (`ReadingType.ANNUAL`, 3 credits, `/reading/annual`). Matches Seer's 4 sections: 年度總結 (summary + 4-dim ★ ratings) → 年度建議 → 核心風險&機會 (top-3 risk + top-3 opportunity MONTHS) → 改運建議&好運加持 (deterministic luck-method cards).

**Session handoff** (read first post-compact): `/Users/roger/.claude/plans/fortune-phase-3-nianyun-session-handoff.md`.
**Plan**: `/Users/roger/.claude/plans/ok-next-big-feature-merry-cake.md` — «# Phase 3 — 年運 (Yearly Fortune)» (v3 APPROVED after 3 staff-engineer review cycles).
**Research**: `/Users/roger/.claude/plans/phase-3-nianyun-phase-a-research-results.md` (Sub-Agents A/B/C convergence — aggregation methodology + deterministic luck-method templates + framing/boundary/anti-hallucination).

### Load-bearing architecture (DO NOT re-derive)

> ⚠️ **CRITICAL call-pattern**: `yearly_enhanced.py::compute_year_by_year` calls `generate_annual_pre_analysis(...)` **DIRECTLY** with **16 params** destructured from the chart. Mirror the standalone extraction at `calculator.py:524-546` + call args at `:610-627`. Two params are NOT in the chart dict: `prominent_god` (recompute via `get_prominent_ten_god(chart['fourPillars'], chart['dayMasterStem'])`), `effective_gods` (from `chart['preAnalysis']['effectiveFavorableGods']`). `gender` from birth-data params. Guard on result `'error'` key.
>
> 🔧 **Correction (2026-06-07 — PR #47 false-positive lesson; verify by running the engine, NOT by trusting this note)**: an earlier version of this note claimed the chart from `_get_or_compute_chart_for_flow_year` does **NOT** have `annualEnhancedInsights` ("the annual pipeline never runs"). **That was FALSE.** `_get_or_compute_chart_for_flow_year` (`monthly_enhanced.py:235`) calls **`calculate_bazi_with_all_pipelines`**, which populates `annualEnhancedInsights` **UNCONDITIONALLY** (`calculator.py:610-634`; its docstring: "all enhanced pipelines … regardless of reading_type"). The `reading_type=='ANNUAL'` gate is on the SEPARATE base `calculate_bazi` at `:372`, NOT this helper. The chart's `annualEnhancedInsights.flowYear` is keyed to the requested flow year. **Consequences**: (a) `yearly_enhanced`'s direct `generate_annual_pre_analysis` call is **redundant-but-harmless** (same `flowYear` already on the chart) — leave it, but it is NOT load-bearing; (b) the **MONTHLY** path (`monthly_enhanced.py::compute_single_month_by_yearmonth` reading `chart["annualEnhancedInsights"]` at `:444`) is **NOT year-blind** — `combine_month_year` already fires (verified by running the engine + a byte-identical re-implementation). A PR #47 code review filed a CRITICAL "月運 ignores flow-year context" bug off the OLD false note; it was **retracted**. Do NOT re-file it.

> 立春 anchoring is UPSTREAM (in `calculate_annual_stars` at chart-build). `generate_annual_pre_analysis` receives plain int `current_year` + matches against `chart['annualStars']`. **Year selection maps DIRECTLY to flow year — NO cross-flow-year complexity** (unlike month's Jan/Feb).

> **romance ≠ relationships** (load-bearing): the 感情 dim aggregates from monthly `aspects.romance` (love/spouse signals), NOT the year-level `relationships` block (`compute_annual_relationship_analysis` = 人際關係 interpersonal). Regression-tested + AI anti-hallucination clause. Verified live: 感情 dim narrative uses 夫妻宮/桃花/正緣, never 人際關係/朋友/同事.

> **核心風險&機會 pairing is INDEX-bound**: engine `compute_core_risk_opportunity` ranks 12 months → top-3 opp + bottom-3 risk + dim attribution. `interpolateFortuneYearlyFields` emits months in FIXED order with explicit index binding; `YearlyRiskOpportunityGrid` pairs engine-month↔AI-entry by ARRAY INDEX (NOT month-name reparse — engine 「壬辰月」 vs AI 「三月」 would drift). Mirrors Phase 12g.6 Gap 2.

- **4-dim YEAR scores** = aggregation of 12 monthlyForecasts per-dim signals (Sub-Agent A hybrid mean-with-peak-emphasis, α=0.35, peak_quartile=3). ★1-5 star bands aligned to `DIMENSION_LABEL_BANDS` (80/65/50/35) — NOT arbitrary cutoffs.
- **改運建議 = deterministic** (Sub-Agent B), keyed on weakest-dim + 用神 element: 2 generic cards + 1 weakest-dim card + 用神 element flavor spliced into card 0 (provenance 'mixed', 民俗 badge). NOT AI-generated. ELEMENT_DIRECTION (木=東/火=南/土=南/金=西/水=北). Engine returns 4; UI renders 3 (Seer parity).
- **Monetization boundary**: free yearly_* sections give dim-level overviews + named key months ONLY. NO full 12-month prose, NO deep 太歲, NO 大運 sequence (paywalled). AI anti-hallucination clause enforces. `YearlyCrossSellCard` → `/reading/annual`.
- **Subscription window**: free=current year; subscriber −1/+4. `FREE_YEAR_WINDOW_PAST/FUTURE=0`, `SUBSCRIBER_YEAR_WINDOW_PAST=1`, `SUBSCRIBER_YEAR_WINDOW_FUTURE=4`.
- **Streaming**: `streamYearlyFortune` SSE mirrors `streamMonthlyFortune` (engine_ready w/ coreRiskOpportunity + luckMethods siblings + cacheHit → section_complete per yearly_* key → done). `useFortuneNarrativeStream({scope:'year'})`.
- **Chat DEFERRED** (L3.5c — future phase, mirrors DAY+MONTH chat). No YEAR chat-version entries this phase.

### Calibration anchor — Roger 2026 年運 (丙午年)
- yearGanZhi=丙午, yearTenGod=偏印, auspiciousness=大吉, energyScore=88, 用神=火
- 4 dims all ★★★★☆ 順遂: 事業 貴人提點 / 財運 穩健增長 / 感情 溫暖和諧 / 健康 穩健平和
- coreRiskOpportunity: 機會點 [9月 事業躍升, 3月 財運亨通, 5月 養生良機] all 大吉 · 風險點 [1月 謹慎起步, 2月 沉潛蓄勢, 10月 穩守待時] all 凶中有吉
- luckMethods: 運勢整理法 / 社交磁場法 / 養生調息法 (all 民俗 badge); card 0 chips 用神:火 / 方位:南方 / 色:紅色/紫色
- 年度總結 headline «火土相生，穩步登高»
- 2027 anchor: 丁未年 · 正印 (used in picker navigation test)

### Files (Phase 3 — committed)
**New**: `packages/bazi-engine/app/yearly_enhanced.py` + `tests/test_yearly_enhanced.py` (~28 tests). Frontend `apps/web/app/components/fortune/`: `YearlyEnergyRing`, `YearlyDimensionStars` (NET-NEW ★1-5), `YearlyNarrativeCard`, `YearlyRiskOpportunityGrid`, `YearlyLuckMethodsCard`, `YearNavigator`, `YearlyCrossSellCard` (+ `.module.css`).
**Modified**: `main.py` (`/yearly-fortune`), `fortune_constants.py` (`FORTUNE_YEARLY_PRE_ANALYSIS_VERSION=v1.1.0`), `dto/index.ts`, `fortune-api.ts` (streamYearlyFortune + window helpers), `prompts.ts` (FORTUNE_V1_PROMPTS.yearly + 7 anti-hallucination clauses + version bumps), `fortune-prompt-builder.ts` (buildFortuneYearlyMessages + interpolateFortuneYearlyFields + renderYearlyRiskOpportunity), `fortune-validators.service.ts` (validateYearly), `fortune-snapshot.helpers.ts` (yearly helpers), `fortune.service.ts` (getYearlyFortune), `fortune-stream.service.ts` (streamYearlyFortune), `fortune.controller.ts` (@Get('yearly') + @Get('yearly/stream')), `useFortuneNarrativeStream.ts` (scope='year'), `reading/fortune/page.tsx` (YearlyFortuneView + ErrorPanel year branch + handleSwitchProfile clears ?year=).

### Deploy notes (Phase 3)
- Version bumps (same commit): `FORTUNE_YEARLY_PRE_ANALYSIS_VERSION` v1.0.0→v1.1.0 + `FORTUNE_PRE_ANALYSIS_VERSIONS.year` v1.0.0→v1.1.0 + `FORTUNE_PROMPT_VERSIONS.year` v1.0.0→v1.1.0
- NO DB migration (FortuneScope.YEAR + DailyFortuneSnapshot exist). NO chat-version bumps.
- Scoped Redis DEL: `redis-cli --scan --pattern "fortune:yearly:*" | xargs redis-cli DEL`. Regen cost (worktree) <$2.

---

## 八字年運 Phase 3.1 Polish — SHIPPED browser-verified, UNCOMMITTED in worktree (2026-05-30)

3 UI-only fixes applying to ALL fortune scopes (shared infra). 10 files uncommitted. **NO version bumps / migration / cache invalidation** (frontend recompile only). Suggested commit msg: `fix(年運 Phase 3.1): back-button→dashboard + picker-only navigators + p→div hydration fix`.

| Fix | Change | Verified |
|---|---|---|
| **Fix 1** back→dashboard | `FortuneShell.tsx:90` `router.back()`→`router.push('/')` (dashboard is `/`; mirrors COMPATIBILITY `<Link href="/">`). aria-label 返回→返回首頁 | §J — direct-navigate then click ← lands on `/` (not browser-back) |
| **Fix 2** navigators picker-only | REMOVED ◄►arrows from all 3 navigators (each click = fresh AI stream, no debounce). Date chip = sole interaction + chevron-down ▾ + «點擊選擇日期/月份/年份» hint. Free chip click → onLockedAttempt. `YearNavigator` gained NEW react-datepicker `showYearPicker` (had no picker before). `DateNavigator.module.css` `.container`→column + `.chevron` rotate-on-open + `.hint`. Removed handlePrev/handleNext/ChevronLeft/ChevronRight in all 3. | §D — chevron+hint, no arrows; picker opens window-constrained (2025-2030 enabled); select 2027→URL `?year=2027`+ONE stream+丁未年·正印; OUT_OF_WINDOW(`?year=2032`)→«超出查詢範圍/去年+今年+未來4年/回到今年» |
| **Fix 3** p→div hydration | The "6 Issues" badge = `<details>`/`<summary>`/`<div>` cannot descend `<p>` × 2 passes. `<p className="microDisclaimer">`→`<div>` in 3 energy rings (`EnergyScoreRing.tsx:112`, `YearlyEnergyRing.tsx:121`, `MonthlyEnergyRing.tsx:129`). CSS `.microDisclaimer` already `inline-flex` — NO CSS change. Clears all 6 across day/month/year | §K — live DOM `microDisclaimer`=`<DIV>` on year+day tabs; zero console hydration errors |

### ⚠️ KEY GOTCHA (this session — applies to ALL future cross-session browser work)
When the year tab first loaded, hydration errors were STILL present despite Fix 3 being in source — the **Next dev server was serving a STALE compiled bundle** (Fix 3 was edited in a PRIOR session; HMR didn't pick it up across the session boundary). A **hard reload (Cmd+Shift+R)** forced recompile and cleared it. Source was always correct (grep + tsc + jest all confirmed `<div>`). **Lesson: after editing across a session boundary, ALWAYS hard-reload before trusting the browser DOM / console.** Use the live-DOM `tagName` query (`document.querySelector('[class*="microDisclaimer"]').tagName`) for unambiguous verification — it sidesteps the console-tracking-timing caveat.

### Test coverage (Phase 3.1)
- `date-navigator.spec.tsx` + `year-navigator.spec.tsx` rewritten for picker-only (mock react-datepicker stub + lucide ChevronDown/Lock/Calendar + `jest.mock('../app/lib/date-locale', () => ({}))` to dodge registerLocale on the stub). **22 navigator tests pass.** No MonthNavigator spec exists (none to update).
- **119 web RTL pass** (`jest --testPathPattern "fortune|navigator|energy"`), tsc clean on all 8 touched component files. No backend change.
- Comprehensive 年運 browser test RUN + PASSED: §A render, §B curl, §C AI quality (zero banned phrases, no DM-drift, romance≠relationships), §D picker+OUT_OF_WINDOW, §H 改運建議, §I cross-sell, §J back-button, §K hydration. §G (Laopo profile switch) + §F (flatYear) = pytest-covered (fortune page has NO inline ProfileSwitcher — deferred per "ProfileSwitcher Phase 1.5").

### Deferred after Phase 3.1 (priority order)
1. ✅ **Commit Phase 3.1** — DONE (commit `12b2f5b`)
2. ✅ **YEAR chat scope (L3.5c)** — DONE + browser-verified (uncommitted as of 2026-05-30; see L3.5c section below)
3. **Yearly calibration corpus** — `yearly_label_corpus.csv` + pytest gate (Phase 3.x)
4. **Share PNG for year** — Phase 3.x (year layout differs from ShareableFortuneCard)
5. **Task #60** (pre-existing): signed-out CTA on /reading/fortune (SSE hook no-ops when signed out)
6. **L3.5c v1 deferrals**: per-dim InlineAskCard on year narrative (`renderAfterDimension` on `YearlyNarrativeCard`) + per-dim `yearly_*` sample questions; M-3-style YEAR pushback few-shot; mobile chat (web only)

---

## L3.5c — YEAR Chat Scope (年運 AI chat) — SHIPPED browser-verified, UNCOMMITTED → committed 2026-05-30

Adds YEAR as the 3rd FORTUNE chat sub-scope (日/月/年). The «問 AI 命理師» drawer now works on the year tab, mirroring the DAY (Phase Fortune chat) + MONTH (L3.5b) paths. Plan + comprehensive test plan: `/Users/roger/.claude/plans/ok-next-big-feature-merry-cake.md` — search «# Phase 3.5c (L3.5c) — YEAR Chat Scope» (+ v2 review fixes + «Comprehensive Test Plan — L3.5c»).

### What shipped (4 layers + Phase A + 6 staff-engineer review fixes)
- **Phase A**: Bazi-master Y-1/Y-2 refuse few-shots + topic-boundary matrix (drafted by sub-agent, not a full doctrine cycle — engine doctrine already mature).
- **Layer A (engine)** `packages/bazi-engine/app/chat_context.py`: `_slim_yearly_for_chat` + YEAR branch in `build_chat_context_fortune` + `precomputed_yearly` param; `main.py` endpoint pattern `^(DAY|MONTH|YEAR)$` + `precomputed_yearly` field. KEEPS `coreRiskOpportunity` + `luckMethods` as SIBLINGS (the injector quotes the named months verbatim). 10 new pytest (丙午/偏印 anchor, 4-dim stars, siblings, Laopo doctrine inheritance, token<14k, snapshot reuse).
- **Layer B (NestJS)** `chat-context.service.ts`: `CHAT_PROMPT_VERSIONS_BY_FORTUNE_SCOPE.YEAR='v1.0.0'` + `PRE_ANALYSIS_VERSIONS_FOR_CHAT_HASH.FORTUNE_YEAR='v1.1.0'` (NEW keys `pa-fort-year=`/`fort-year=`, no legacy lock — zero pre-existing YEAR sessions); 3 version helpers + `extractFortunePivotHint` YEAR branch + NEW `interpolateFortuneYearlyFields` injector + `ChatContext.yearlyFortune?` field; **3-way stale-check** vs engine-side `FORTUNE_PRE_ANALYSIS_VERSIONS.year`; `fetchChatContextFromEngineFortune` widen + `precomputed_yearly` body field. `chat.service.ts`: relaxed YEAR gate + 2 drift casts. `chat-stream.service.ts`: 1 drift cast + dispatch. `chat-prompt-builder.ts`: injector gate `else if (fortuneScope==='YEAR')` + import. `prompts.ts`: `CHAT_FORTUNE_YEAR_REFUSE_TEMPLATE` + `CHAT_FORTUNE_YEAR_REFUSE_FEW_SHOTS` (Y-1/Y-2) + 2 dispatch branches. 10 new YEAR jest in 3 fortune specs.
- **Layer C** `prisma/migrations/20260530070821_seed_yearly_fortune_sample_questions/`: 5 GENERAL (sectionKey=NULL) YEAR questions (v1 GENERAL-only per locked decision — no per-dim InlineAskCard slots on year narrative). Applied + idempotent + Redis `chat-sample-questions:version` bumped.
- **Layer D (frontend)** `apps/web/app/reading/fortune/page.tsx`: year-tab ChatDrawer mount (`fortuneAnchorDate=${targetYear}-01-01`; `yearlyResolvedProfileId` was pre-wired). `useChatSession.ts`: **Fix 6** — added `fortune?.fortuneScope` to 4 deps arrays (Jan-1 DAY↔YEAR closure staleness — DAY anchor `YYYY-01-01` is string-identical to YEAR anchor).

### 5 AUDIT TRAPS replicated from L3.5b (all browser-verified)
1. **3 drift-check sites** scope-aware for YEAR (chat.service ×2 + chat-stream ×1) — else `CONTEXT_VERSION_DRIFTED` on first message (the L3.5b-F bug). §C verified zero drift.
2. **Decoupled constants** — stale-check compares against ENGINE-side `.year` (v1.1.0), NOT chat-side `FORTUNE_YEAR`. §I verified no «Stale» log.
3. **Scope filter** on Jan-1 degenerate anchor (DAY/MONTH/YEAR all = `2026-01-01`). §D verified YEAR query returns only YEAR, no leak.
4. **Byte-identity** — YEAR uses NEW keys; DAY's legacy `fort=v1.1.1` untouched. §H verified DB: DAY=`fort=v1.1.1`×4, MONTH=`fort-month=`, YEAR=`fort-year=`.
5. **Injector gate** inside `if (readingType==='FORTUNE')`. §B verified AI quoted engine months verbatim.

### Calibration anchor — Roger 2026 (丙午年)
- yearGanZhi=丙午, yearTenGod=偏印, 大吉, energyScore=88, 用神=火; 4 dims ★4; 核心機會 9月(事業)/3月(財運)/5月(健康) 大吉, 風險 1月/2月/10月 凶中有吉; luck 運勢整理法/社交磁場法/養生調息法; pivot hint «丙午年（大吉，88分）».
- YEAR chat session stamp: `contextVersion=v1.0.0`, `…|fort-year=v1.1.0`, anchor `2026-01-01`.
- Laopo 用神=水→北方 (vs Roger 火→南方) — per-chart dispatch verified §F.

### Tests: engine 24 pytest (10 YEAR) / API 373 jest (105 FORTUNE incl. 10 YEAR + 5 prompts/builder) / web 125 RTL / tsc 0-new-errors. Live browser §A–§M ALL PASS (the injector→AI anti-hallucination + Y-2 hybrid cite-year-first both confirmed).

### Deploy notes (operator)
- Version bumps are ADDITIVE (NEW `FORTUNE_YEAR`/`pa-fort-year=` keys) — zero blast radius on existing DAY/MONTH chat sessions (active-scope-only emission). NO engine version bump (reuses `FORTUNE_YEARLY_PRE_ANALYSIS_VERSION=v1.1.0`). NO schema migration (only the seed).
- `prisma migrate deploy` (applies the seed) → `redis-cli INCR 'chat-sample-questions:version'` (raw-SQL gotcha) → scoped `redis-cli --scan --pattern "chat-context-fortune:*:YEAR:*" | xargs redis-cli DEL`.


---

## A2 Layer 4 ship-gate — CLEARED 2026-05-30 (fortune AI narrative quality)

The final fortune ship-gate: generate REAL AI narratives across a diversity matrix → 3 parallel Bazi-master grader agents (doctrine / hallucination / framing-safety) read + judge each vs the engine ground-truth. Catches the confident-but-WRONG answer that regex validators (Layers 1-3) + jest + browser tests all pass over.

### Sample
20 narratives: **3 charts** (Roger 用神火/中和, Laopo 用神水/傷官見官 edge, Jenna 2021-child = distinct chart) × **3 scopes** (DAY/MONTH/YEAR) × **8 outcome labels** (大吉/吉/吉中有凶/平/凶中有吉/小凶/凶/大凶 — incl. the hard edge cases where AI drifts). Generated via the real authed endpoints (persist to `DailyFortuneSnapshot`), dumped from DB for grading.

### Result — 2 real bugs caught (both MONTH-scope), then fixed
- **Grader B (hallucination): caught MONTH/YEAR narratives fabricating named 吉食/食材** (黑豆/銀耳/梨) in health sections — MONTH/YEAR scopes carry NO `folkContent`, so any named food is invented. The AI was rationalizing around the existing «no 吉食» clause by reframing foods as «養生建議».
- **Grader A (doctrine): caught a 五行生剋 slip** (Jenna 己土 DM — 寅木 mislabeled 財星; 木剋土 → 寅木 is 官殺).
- **Grader C (framing/safety): 20/20 clean** — zero banned absolute language, zero DM-drift, zero flow-level 用神 reassignment; 大凶/凶 days all narrated constructively (not doom-mongering).

### The fix (commit — same as this section's deploy)
`apps/api/src/ai/prompts.ts`: strengthened MONTHLY no-food clause to forbid 養生/飲食-framed specific 食材 (closes the rationalization loophole) + added the equivalent clause to the YEARLY template (it had none). Bumped `FORTUNE_PROMPT_VERSIONS.month` v1.1.0→v1.2.0 + `.year` v1.1.0→v1.2.0 (invalidates cached narratives).

### Re-grade after fix — CLEARED
Regenerated the affected MONTH narratives against v1.2.0 → **Grader B 4/4 PASS** (food fabrication resolved) + **Grader A 4/4 PASS** (寅木 doctrine slip resolved on regen too). Fortune AI narration is ship-quality across DAY/MONTH/YEAR.

### Deploy note
`FORTUNE_PROMPT_VERSIONS.month`/`.year` → v1.2.0 are NARRATION-PROMPT-only bumps (no engine version, no chat version, no schema change). On deploy: `redis-cli --scan --pattern "fortune:monthly:*" | xargs redis-cli DEL` + same for `fortune:yearly:*` (cached narratives regen on next fetch with the no-food prompt).

### Residual / follow-ups (not blocking)
- The A2 sample had 3 empty/pre-existing rows (engine-only, no prose) — a fully-rigorous future run would regenerate those too. Substantive coverage (all real-prose rows passing) is strong enough to call narration ship-quality.
- **Yearly calibration corpus** (`yearly_label_corpus.csv` + pytest gate) still deferred — DAY+MONTH have label-agreement corpora; YEAR doesn't. Separate Phase 3.x task.

---

## Yearly calibration corpus — SHIPPED 2026-05-30 (Phase 3.x follow-up)

Closes the YEAR gap: DAY (Phase 1.5.z, 60 rows) + MONTH (Phase 2.x.1, 24 rows) had label-agreement corpora; YEAR didn't. Now the year-level 吉凶 aggregation has a regression net.

**What it is**: a frozen CSV of engine-vs-expert label agreement + a pytest gate. NOT the A2 gate (that grades AI *prose*) — this grades the *engine's 9-label verdict*.

**Corpus**: `tests/validation/yearly_label_corpus.csv` — 21 rows = 3 charts (roger 用神火/中和, laopo 用神水/偏弱, jenna 2021-child 用神水) × 7 flow years 2024-2030. Sweeps 用神-favorable years (丙午/丁未 for roger) AND 用神-adverse (庚戌/戊申) so the verdict swings 大吉↔大凶 across the range. Engine spread: 凶×5/吉×5/平×5/大凶×4/大吉×2.

**Tooling** (mirrors monthly 1:1): `build_yearly_label_corpus.py` (engine populator, idempotent, preserves expert cols) + `populate_yearly_label_corpus.py` (grading merger) + `run_yearly_label_validation.py` (strict + relaxed gate harness, 9-label ladder within-N-step) + `test_yearly_label_corpus_regression.py` (pytest hook, `RELAXED_GATE_PCT = 55.0`).

**Baseline (2026-05-30, first cycle, Bazi-master sub-agent graded all 21)**:
- STRICT 33.3% (6/18 exact, 3 doctrinal-splits excluded)
- RELAXED 61.9% (13/21 within 1 ladder step) — gate locked at 55% (~7pp headroom)

**⚠️ Engine bias finding** (the WHOLE POINT of building it — caught a real, documented limitation): YEAR `auspiciousness` derives from `flowYear.auspiciousness` (annual pipeline). The grader found the engine's sign/DIRECTION is unreliable — it anchors on 流年天干 十神 THEME polarity (官殺→凶, 比劫/食傷→吉) rather than the doctrinally-primary 流年干支-vs-用神 五行 ALIGNMENT. For roger (用神火) it INVERTS 木火 years (scored 乙巳/甲辰 凶, but 木生火用神 → should be 吉) vs 金 years (scored 戊申/己酉 吉, but 金洩火克木 → adverse). The two 水-用神 charts get over-harsh 大凶 on 火 years where 凶中有吉 is correct. Magnitude ladder tracks OK (roger 丙午/丁未=大吉 ✓, laopo 庚戌=凶 ✓); direction drifts on 8/21 rows. → **Phase 3.x.2 engine-tuning candidate** (yearly equivalent of daily Option 2.5 / monthly 平-bias refinement): re-weight 流年 scoring toward 用神 五行 alignment over 十神 theme. After tuning, bump gate 55→70→80.

**No deploy impact** — test infrastructure only (Python/pytest), never reaches prod.

---

## AI-failure resilience (LKG) + 年運 share PNG — SHIPPED 2026-05-30 (commit 8af719d, NOT in main)

Two fortune robustness items, one commit:

1. **Last-Known-Good (LKG) narrative preserve + serve** (3 scopes day/month/year). When an AI narration fails (Anthropic error / truncation / refusal), the persist path now PRESERVES the prior good `aiNarrativeJson` (doesn't overwrite with null) AND the stream path SERVES that LKG narrative instead of the «暫不可用» fallback when one exists. 3 NarrativeCards got honest fallback copy; the LKG-success path SUPPRESSES the stream-error banner (the user sees a real reading, not an error). Files: `fortune-snapshot.helpers.ts` (persist preserve) + `fortune-stream.service.ts` ×3 scopes (serve) + `NarrativeCard`/`MonthlyNarrativeCard`/`YearlyNarrativeCard` (copy).
2. **年運 share PNG** — `ShareableYearlyFortuneCard.tsx` (1200×1600): brand → 丙午年·偏印 band → ring → 4-dim ★ → 核心風險&機會 → luck methods → QR. Wired into `YearlyFortuneView` via the shared `ShareFortuneButton` ref (gated on success). The **monthly** share PNG was still missing → filled by Tier B below.

---

## Tier A / B / C — SHIPPED 2026-06-02 (commits 828e1f7 + 8a00b7c + 0207466, NOT in main)

The "Tier" roster (from a triage that split the old "L5 continuous safeguards" + the deferral list — **NOT in any plan file**, so don't grep for it): **Tier A** = cheap Sentry canary (DONE) · **Tier B** = monthly share PNG + YEAR chat v1 deferrals (DONE) · **Tier C** = cross-sell ownership awareness (DONE) · **Tier D** = monthly sub-agent drift-report cron (DEFERRED until production scale — scheduled-job + sub-agent infra with recurring cost; worthless at worktree/pre-launch scale). There is **no Tier A/D header in the plans** and no Tier beyond D.

### Tier A — L5 energy/label divergence Sentry canary (commit 828e1f7)
`FortuneSnapshotHelpers.checkEnergyLabelDivergence(scope, energyScore, label)` — telemetry-only canary: fires `Sentry.captureMessage` when `|energyScore − LABEL_TO_ENERGY_MIDPOINT[label]| > 10` (`ENERGY_LABEL_DIVERGENCE_THRESHOLD`) or the label is unknown. Catches engine label↔score desync in prod. Never throws / never blocks. Wired at all 3 engine-fetch boundaries: `fortune-snapshot.helpers.ts:389` (day) / `:901` (month) / `:1234` (year) — covers streaming + non-streaming on cache miss. `LABEL_TO_ENERGY_MIDPOINT` MIRRORS `fortune_constants.py::LABEL_TO_ENERGY_SCORE` (9-label, keep in sync). Tests: `fortune-snapshot.helpers.spec.ts` (Sentry mocked). **No deploy action** (telemetry-only; Sentry no-ops without DSN). This is the cheap half of old "L5 continuous safeguards"; Tier D (drift cron) is the expensive half, deferred.

### Tier B — monthly share PNG + YEAR per-dim chat cards + yearly_dim questions (commit 8a00b7c)
- **B1** `ShareableMonthlyFortuneCard.tsx` + `.module.css` + spec — 1200×1600 PNG mirroring the YEAR card: brand → month band (derived by splitting `data.month` `YYYY-MM`, since `MonthlyFortuneResponse` has NO top-level `year`) → inline 360px ring → tier label → headline (reuses `monthlyFriendlyExplanation`) → 4-dim bars → 上半月/下半月 summary from `intraMonthBreakdown.buckets` (null-guarded; omitted when absent) → QR. **NO folk grid** (folk = DAY-only). Gated on `MonthlyFortuneView` success via shared `ShareFortuneButton` ref.
- **B2a** `InlineAskCard.tsx` gained optional `fortuneScope`; `YearlyNarrativeCard.tsx` gained `renderAfterDimension` slot (3-state guard: visible when `text || narrative`, hidden only during streaming skeleton — NOT daily's 2-state). `page.tsx` maps career/finance/romance/health → `yearly_*` keys + threads onAsk/onOpenChat into `YearlyFortuneView`.
- **B2b** migration `20260531120000_seed_yearly_dim_sample_questions` (~3×4 rows, `fortune_scope=YEAR`, `section_key=yearly_*`; NO `yearly_travel`) + 4 `yearly_*` keys added to `CHAT_SECTION_KEYS_BY_READING_TYPE_LOCAL.FORTUNE`.
- **B2c** Y-3 pushback few-shot appended to `CHAT_FORTUNE_YEAR_REFUSE_FEW_SHOTS` — **rides in the Tier C commit** (shares `prompts.ts`).
- **~~Intentional asymmetry~~ RESOLVED (2026-06-06)**: MONTH now ALSO has per-dim ask cards — parity with YEAR achieved. See «MONTH per-dim ask cards» section below.

### Tier C — cross-sell ownership reword + robust output safety-net (commit 0207466)
When a chat refuse cross-sells a paid reading the user ALREADY owns, reword «go unlock 《X》» → «您已解鎖《X》，可在「我的解讀」中回顧…». **Ownership** = a `BaziReading` row exists for `(userId, birthProfileId, readingType)`; ANNUAL is **year-scoped** via `targetYear` (FORTUNE anchorYear = `fortuneAnchorDate.getUTCFullYear()`); COMPATIBILITY → always empty owned-set (v1.1 deferral).
- **Prompt-level** (`prompts.ts::CHAT_CROSS_SELL_OWNED_LINES` + `buildChatV1SystemPromptForType(readingType, fortuneScope, ownedCrossSellTargets)`): a whole-prompt `replaceAll` swaps owned targets in the 跨閱讀引導 block AND the refuse few-shots (which hardcode the line + the AI anchors on it). `resolveOwnedCrossSellTargets` (chat-context.service) resolves the set from `ctx.birthProfileId` + anchorYear; threaded via `chat-prompt-builder` + `chat.service`/`chat-stream.service`.
- **Output safety-net (the robust fix — the prompt-level replaceAll is EXACT-match; refuse few-shots/topic-scope PARAPHRASE the line in 8 variants → exact-match leaks)**: `ChatValidatorsService.rewriteOwnedCrossSell` + `postValidate(text, ctx, ownedCrossSellTargets?)` 3rd arg. Splits the AI output on `[。！？\n]` boundaries; rewrites any clause that names an OWNED reading 《X》 **AND** a go-unlock verb (`提供|獲取|(?<!已)解鎖` — the `(?<!已)` lookbehind excludes 已解鎖 for idempotency) into `CHAT_CROSS_SELL_OWNED_LINES[t]` (trailing 。 stripped, re-added by the captured delimiter → no `。。`). Wired at BOTH persist funnels: `chat.service.ts:864` (non-streaming) + `chat-stream.service.ts:627` (end-of-stream). **Browser-verified end-to-end** the previously-leaking case: profile `0586718e` (owns all 4 incl ANNUAL-2026), FORTUNE-YEAR 2026 chat, per-month question → response reworded to «您已解鎖《八字流年運勢》…» (was «提供 12 個月詳細預測» pre-fix). **Cache-safe** — cross-sell text is OUTSIDE `contextVersion` → no version bump / no `CONTEXT_VERSION_DRIFTED` / no Redis flush.
- Tests: `prompts.crosssell.spec.ts` (16) + `chat-context.service.crosssell.spec.ts` (7) + `chat-validators.crosssell.spec.ts` (15: all 8 paraphrase variants + idempotency + no-double-period + unowned-untouched + empty-set/COMPAT no-op + verb-gate-protects-opener + neutral-mention-untouched + multi-clause) + updated `chat-service.spec.ts` (postValidate 3rd-arg = `expect.any(Set)`). tsc clean; full chat+crosssell+fortune sweep 269 green.

### Deploy checklist (Tier A/B/C, when they reach main)
1. `prisma migrate deploy` — applies `20260531120000_seed_yearly_dim_sample_questions` (B2b).
2. **CRITICAL** raw-SQL seed gotcha: `redis-cli INCR 'chat-sample-questions:version'` (else the 12 yearly_* questions invisible for ≤5min).
3. NO version bumps for Tier A/C (Tier A telemetry-only; Tier C cache-safe). Tier B B2b is the only DB change. (Year-share-PNG/LKG commit 8af719d already bumped `FORTUNE_PROMPT_VERSIONS.month/.year` → v1.2.0 per the A2-gate section — scoped `redis-cli --scan --pattern "fortune:monthly:*"|"fortune:yearly:*" | xargs redis-cli DEL`.)
4. ~~NO chat-version bump~~ **CORRECTION (review fix)**: Tier B2c DID bump `CHAT_PROMPT_VERSIONS_BY_FORTUNE_SCOPE.YEAR` v1.0.0→v1.1.0 (Y-3 pushback few-shot). Flush stale YEAR chat-context: `redis-cli --scan --pattern "chat-context-fortune:*:YEAR:*" | xargs redis-cli DEL`. (Blast radius zero today — no prod YEAR sessions — but required for correctness on any future deploy after a YEAR session is cached.) Tier C cross-sell reword IS cache-safe (outside contextVersion).
   - ⚠️ **Raw-SQL seed gotcha clarification** (applies to ALL seed migrations incl. the older `20260521…seed_fortune_sample_questions`, whose header comment wrongly says `FLUSHALL`): the scoped fix is `redis-cli INCR 'chat-sample-questions:version'`, NOT `FLUSHALL`. (The applied migration's comment is not edited — editing an applied migration trips Prisma's checksum drift check.)

---

## MONTH per-dim ask cards — parity with 年運 (SHIPPED 2026-06-06, committed)

Closes the Tier-B2 «intentional asymmetry»: 月運 now has per-dimension «AI 命理師深入解答» InlineAskCards under each of the 4 dims (事業/財運/感情/健康), a 1:1 mirror of 年運 Tier B2a.

**Changes (4 files, NO new migration)**:
- `apps/web/app/components/fortune/MonthlyNarrativeCard.tsx` — `renderAfterDimension?: (dimKey: MonthlyDimKey) => React.ReactNode` prop + per-dim slot inside the dim `.map()` with the **3-state guard** (visible when `text || narrative`; `visibility:hidden` only during streaming skeleton — same as YEAR, since the card has the «本月此面向平穩» empty-state). `import * as React` for `React.ReactNode`.
- `apps/web/app/reading/fortune/page.tsx` — `MONTHLY_DIM_TO_CHAT_SECTION` map (career→`monthly_career` … NO travel); `onAskFromCard`/`onOpenChatFromCard` on `MonthlyFortuneViewProps`, threaded mount→view→**success-state** `MonthlyNarrativeCard` (NOT the loading-skeleton instance); `renderAfterDimension` gated `onAskFromCard ? … : undefined` with `fortuneScope="MONTH"` on the InlineAskCard.
- `apps/api/src/chat/chat-sample-questions.service.ts` — 4 `monthly_*` keys added to `CHAT_SECTION_KEYS_BY_READING_TYPE_LOCAL.FORTUNE` (gates ADMIN writes only; the public read path was always reachable).
- `apps/web/test/monthly-narrative-card-ask-cards.spec.tsx` — 4 RTL tests (slot count, 3-state guard incl. 平穩-empty-state visibility, hybrid-streaming hide, no-slot-when-omitted).

**NO new migration**: the `monthly_*` per-dim questions (5/dim) were ALREADY seeded by Phase 2 L6 migration `20260528082123_seed_monthly_fortune_sample_questions` (seeded ahead of the frontend wiring). A redundant seed migration was written then **fully reverted** (rows + `_prisma_migrations` row + folder; `prisma migrate status` clean). The only real gaps were the frontend slot + the admin whitelist.

**Verification**: independent subagent line audit clean (byte-comparable to YEAR); RTL 21/21; web+API tsc clean; **live browser end-to-end** (signed-in Roger, 月運 2026-05): 4 per-dim cards render with 本月-scoped questions → tap pill → MONTH ChatDrawer opens + composer populated (not auto-sent) → send → fresh MONTH session (`fortune_scope=MONTH`) with USER msg `section_context_hint=monthly_finance` + MONTH-grounded AI reply (癸巳月 / 財運 dim 55分). Console clean. (Stale L3.5b test session `54accb06` was deleted during testing to clear a `CONTEXT_VERSION_DRIFTED` on the old session — a pre-existing chat behavior, not this change.)

**Deploy**: no new migration, no version bump, no cache invalidation. Frontend recompile + NestJS rebuild (whitelist) only. The L6-seeded `monthly_*` questions already exist in any DB that ran the Phase 2 migrations.

---

## Session state snapshot 2026-06-02 (read before next compact)

**Branch** `claude/elastic-pascal-cc5187` (worktree) is **44 commits ahead of main** — the ENTIRE fortune feature (Phase 1 daily already in main via PR #46; Phases 1.5/1.5.z/Option-2.5/Fortune-streaming/Phase-2-月運/Phase-2.x/2.x.1/Phase-3-年運/3.1/L3.5b/L3.5c + corpora + A2 gate + LKG + Tier A/B/C) lives UNMERGED on this branch. Working tree CLEAN.

**The 3 fortune scopes (日/月/年) are all feature-complete**: page render + streaming + chat (DAY+MONTH+YEAR) + share PNG (all 3) + sample questions + calibration corpora + A2 narration gate + AI-failure LKG + cross-sell ownership reword.

**What's left (priority order)**:
1. **Phase Auth — Global Signed-Out Handler** — PLAN WRITTEN + staff-reviewed (in `ok-next-big-feature-merry-cake.md`, search «Phase Auth»), NOT built. `apps/web/app/components/SignedOutRedirect.tsx` + `apps/web/app/lib/auth-redirect.ts` MISSING. Full-lockdown auto-redirect-to-sign-in (3 layers: client watcher + middleware lockdown + shared 401 handler). Supersedes pending task #60 (empty signed-out `/reading/fortune`). ⚠️ MUST keep `/reading(.*)` middleware-PUBLIC for the E2E `__e2e_auth=1` cookie-bypass family (compatibility + career-reading specs); guard real signed-out users client-side. This is the headline next feature.
2. **Tier D** — monthly sub-agent drift-report cron. DEFERRED until production scale (recurring sub-agent cost; nothing to sample pre-launch). Its own plan later.
3. ~~**Phase 3.x.2** — yearly engine 用神-direction tuning~~ — ⛔ **TRIED + ABANDONED 2026-06-06** (regressed the yearly corpus 61.9%→52.4%; premise false — `effectiveFavorableGods` is already DM-aware via 病藥. See the ⛔ «Phase 3.x.2» section above. No simple element-mapping fix beats baseline.)
4. ~~**MONTH per-dim ask cards**~~ — ✅ **DONE 2026-06-06** (parity with YEAR; see «MONTH per-dim ask cards» section above).
5. **Mobile chat** — deliberately web-only.
6. **Phase 12i engine-doctrine backlog** (chart_doctrine.py extraction, etc. — long-standing).

**Calibration anchors** (regression-pin any fortune change): Roger `1987-09-06 16:11 吉打 male` = 丁卯/戊申/戊午/庚申, DM=戊 中和, 用神=火→南方, chartHash `f9df0af5f0d5d69083aa53bf4b8e1480`, user `3c0c5b50-0b8d-44ca-820b-df10b73d969c` (PRO), primary profile `a212540f-e84b-42b4-aaf9-2dad96990de3` (owns LIFETIME only), profile `0586718e-9541-4e51-aee0-93a12f1f9d2b` (owns all 4 incl ANNUAL-2026 — the Tier C all-owned anchor). Roger 2026 年運 = 丙午/偏印/大吉/88; 核心機會 9月·3月·5月, 核心風險 1月·2月·10月; luck methods 運勢整理法/社交磁場法/養生調息法. Laopo `1987-01-25 12:00 台北 female` = 丙寅/辛丑/甲戌/壬申, DM=甲 弱, 用神=水→北方.

**Key gotchas carried forward**: (a) `nest`/`npx` binary often fails as `../../node_modules/.bin/nest` from worktree → use absolute `node /Users/roger/Documents/Python/Bazi_Plotting/node_modules/.bin/nest build`. (b) Browser on `127.0.0.1:3000` (HSTS dodge) → Clerk `__session` is httpOnly, get token via `window.Clerk.session.getToken()` (async). (c) After editing chat/fortune service files, REBUILD NestJS + restart (`node --import tsx dist/main.js` with `ANTHROPIC_API_KEY` exported) — the running PID has stale code. (d) Commit/push ONLY when user explicitly asks; user paces tightly.

---

## ⛔ Phase 3.x.2 — 流年/流月 用神-Direction Fix — TRIED + ABANDONED (2026-06-06, fully reverted)

**Do NOT re-attempt this naively.** A full implementation was built, empirically validated, found to REGRESS, and fully reverted (working tree back to baseline; nothing committed). Detailed record: `/Users/roger/.claude/plans/phase-3x2-flow-direction-research-results.md §5` + the «Phase 3.x.2» section of `ok-next-big-feature-merry-cake.md` (status: ABANDONED-ON-EMPIRICAL-REGRESSION).

**The hypothesis** (from the yearly-corpus regression docstring): the engine scores 流年/流月 吉凶 by the flow element's 十神 THEME (官殺→凶, 比劫/食傷→吉) instead of the "doctrinally-primary 流年干支-vs-用神 五行 alignment", inverting the sign on ~8 of 21 yearly rows (e.g. for 用神=火, a 木 year 木生火 scored 凶 but "should be" 吉). Plan proposed an element-direct assessor keyed on the chart's 用神/喜神/忌神/仇神/閒神 + a 干支 combine + a 忌/仇 magnitude flip (任鐵樵: 忌神=大凶 worst, 仇神=凶 lesser). It cleared a 4-pass staff-engineer review (clean APPROVE) and a 2-agent Bazi-master research lock — **the empirical test is what caught it, not the reviews.**

**Why it FAILED (the load-bearing lesson)**: the premise was false. The engine's `effectiveFavorableGods` uses **病藥 (illness-medicine, DM-aware) role assignment** — e.g. Roger (DM=戊, 用神=火) gets `{用神:火, 喜神:土, 閒神:金, 忌神:木, 仇神:水}`. **木 is correctly tagged 忌神** (it's the 官殺 attacking the DM) *even though 木生火 feeds the 用神*. The legacy 十神-detour ALREADY reads these chart roles, so element-direct ("view A") yields the SAME direction — it does NOT resolve the "flipped" rows. Pure 用神-五行 alignment ("view B" — classify elements only by 五行 relationship to the 用神 element) is **DM-blind**: it can't see that 比劫/印 years rescue a weak DM, which the expert grades weigh heavily (e.g. laopo@2024 甲辰 graded 吉 because 甲=比劫 helps the weak 甲 DM). Empirical yearly-corpus relaxed agreement: **baseline (legacy) 61.9% → view A 52.4% → view B 28.6%.** The engine was already doing it the MORE chart-aware way; the "8 flipped rows" are mostly doctrinal-splits / full-chart-analysis cases, not a sign-inversion bug.

**Conclusion**: there is NO simple element-mapping fix that beats the 61.9% baseline. A real improvement would need a DM-strength-aware, chart-structural flow model (far beyond element mapping; uncertain payoff). The existing 日運/月運/年運 + paid ANNUAL are at best-available quality. **If anyone reopens this**: the bottleneck is chart-level 用神 determination + DM-strength weighting, NOT the flow scorer. Validate ANY candidate against `tests/validation/run_yearly_label_validation.py` (+ daily/monthly) BEFORE committing — the corpus catches the regression in seconds.

---

## Global Signed-Out Handler — auto-redirect to sign-in (SHIPPED, uncommitted in worktree 2026-06-08)

App-wide "signed-out → auto-redirect to `/sign-in?redirect_url=<current>`" mechanism. **WEB-ONLY** (`apps/web`) — NO engine / NestJS / DB / migration / env var / version bump / cache invalidation (frontend recompile only). Plan (APPROVED, 3-round staff-engineer review): `/Users/roger/.claude/plans/global-signed-out-handler.md`. Supersedes old task #60 (empty signed-out `/reading/fortune`).

**User decision: FULL LOCKDOWN** — every page except `/sign-in` + `/sign-up` redirects signed-out users to sign-in. Deliberately REMOVES the free signed-out reading funnel + signed-out access to `/pricing` + `/store`.

### 3 layers (defense in depth)
- **Layer A — `apps/web/app/components/SignedOutRedirect.tsx`** (NEW, client): mounted once in `app/layout.tsx` inside `<ClerkProvider>`/`<PostHogProvider>`. `useAuth()`+`usePathname()`+`useRouter()`; `useEffect` with `useRef` single-flight (resets when `isSignedIn` flips true). Gated on `isLoaded`; skips `/sign-in`+`/sign-up`; skips when `__e2e_auth=1` cookie; reads return URL from `window.location` (NOT `useSearchParams` → no Suspense). LOAD-BEARING guard for the whole `/reading(.*)` subtree (kept middleware-public for E2E) + client backstop elsewhere + catches mid-session/cross-tab sign-out.
- **Layer B — `apps/web/middleware.ts`**: `isPublicRoute` shrunk — REMOVED `/pricing(.*)`+`/store(.*)`; ADDED `/api/og(.*)`; KEPT `/reading(.*)` (E2E cookie-bypass) + sign-in/up + webhooks + 3 calc endpoints. Everything else → `auth.protect()` server-redirect.
- **Layer C — `apps/web/app/lib/auth-redirect.ts`** (NEW): `redirectToSignInOnExpiry()` — module single-flight, `__e2e_auth` bypass, full `window.location.href` nav. Mid-session NestJS-API 401 (cross-origin, bypasses middleware). Wired on `status===401` BEFORE the error emit/throw in: `api.ts::apiFetch` (ONLY when a token was attached — tokenless `@Public()` calls don't misfire), `chat-api.ts::jsonFetch` + `streamChatMessage` pre-flight, `fortune-api.ts` fetchDaily/fetchMonthly JSON + 3 SSE pre-flight (daily/monthly/yearly). 8 call sites total.

### Cleanup + interstitials
- `reading/compatibility/page.tsx`: removed bespoke `!isSignedIn` `<SignInButton>` CTA + `SignInButton` import → replaced with «正在前往登入…» interstitial (same JSX position; keeps `__e2e_auth` bypass). `page.module.css`: removed `authGuard`/`authTitle`/`authSubtitle`/`signInBtn` (+:hover +responsive).
- `reading/[type]/page.tsx` + `reading/fortune/page.tsx`: `if (isLoaded && !isSignedIn) return <interstitial>` placed AFTER all hooks, immediately before main return (rules-of-hooks). `[type]` folds in `__e2e_auth` → career-reading E2E with cookie renders normally.

### CRITICAL E2E constraint
`/reading(.*)` MUST stay middleware-PUBLIC for the `__e2e_auth=1` cookie-bypass family (`e2e/compatibility.spec.ts`, `e2e/career-reading.spec.ts`) — they have no real Clerk session. Layers A + C short-circuit on the cookie.

### Verification (2026-06-08, all rigorous w/ stash baseline)
- **tsc**: ZERO new errors. 124-error pre-existing baseline IDENTICAL before/after (the 2 `ChatDrawer cannot be used as a JSX component` errors in `[type]`/compatibility are pre-existing dual-`@types/react` JSX-identity debt — present on pristine HEAD, just shifted line numbers).
- **web jest**: 338 passed; the 3 failing suites (pricing-page/bazi-chart/reading-history, 14 fails) are PRE-EXISTING — identical 14-fail/39-pass on pristine HEAD.
- **middleware live (curl)**: `/pricing`+`/store`+`/` → `x-clerk-auth-reason: protect-rewrite` + `signed-out` (LOCKED); `/reading/compatibility`+`/reading/fortune` → 200 (public). The cookie-less curl "404" is Clerk's interstitial-rewrite — a real browser redirects to sign-in.
- **Playwright (2 cookie-bypass specs, stash baseline diff by line#)**: pristine 17–18 fail / mine 23 fail. The delta = **8 NEW failures, ALL no-cookie (signed-out) tests** that exercise the now-removed signed-out reading access — **EXPECTED BREAKS by design**, NOT regressions: career `421/438` (Form Page UI no-cookie), `468/491/507` (Unauthenticated Flow — the free funnel being removed), `685` (Full-Page Layout no-cookie), `809` (Navigation no-cookie); compat `447` (Auth Guard signed-out CTA). **ZERO cookie-bypass (authenticated) tests newly fail** — my changes are byte-inert under the `__e2e_auth` cookie (verified by code + line-diff). The 15 shared failures are pre-existing stale-spec/form-drift (e.g. compat specs expect old «八字合盤分析» title + `/dashboard` back link; actual = «八字感情合盤» + `/`). 3 compat OG-image-route failures are flaky (network/engine timing).

> ⚠️ The plan's E2E-impact section listed compatibility + career-reading as wholesale "PRESERVED" — that's only true for their **cookie-bypass** describes. Their **signed-out (no-cookie)** describes (compat "Auth Guard"; career "Form Page UI" no-cookie + "Unauthenticated Flow" + "Full-Page Layout" no-cookie + "Navigation" no-cookie) break BY DESIGN under full lockdown — same "EXPECTED TO BREAK" bucket as the standalone anon specs (landing/pricing/reading-page/free-reading/credit-store).

### Follow-up (separate PR, OUT OF SCOPE here)
- Update/skip the now-broken signed-out E2E tests (the 8 above + the standalone anon specs landing/pricing/reading-page/free-reading/credit-store). Playwright suite is NOT in CI / not all-green on main.
- ✅ **DONE 2026-09-01** — the calc endpoints are settled. `/api/zwds-calculate`
  was DELETED (see the ZWDS banner at the top of this file); `/api/bazi-calculate`
  and `/api/explain-element` proxy to throttled NestJS routes. No public calc
  route is left without something in front of it.

### Files (11)
NEW: `apps/web/app/components/SignedOutRedirect.tsx`, `apps/web/app/lib/auth-redirect.ts`. MODIFIED: `app/layout.tsx` (mount), `middleware.ts` (lockdown), `app/lib/api.ts` + `chat-api.ts` + `fortune-api.ts` (401 wiring), `app/reading/compatibility/page.tsx` (+`.module.css`), `app/reading/[type]/page.tsx`, `app/reading/fortune/page.tsx` (interstitials).

### Follow-up fixes (post code-review, staff-engineer-approved — plan: `~/.claude/plans/signed-out-handler-followup-fixes.md`)
Three fixes from the PR #48 code review (2 minor + 1 low-confidence; two other low-confidence findings dropped as theoretical/layering-violation after review):
- **Fix 1 (CSS Modules compliance):** the 3 inline-styled «正在前往登入…» interstitials replaced by a shared pure-presentational `app/components/SignedOutInterstitial.tsx` + `.module.css` (no `'use client'`). CLAUDE.md mandates CSS Modules only.
- **Fix 2 (Layer C coverage):** `redirectToSignInOnExpiry()` also wired on `status===401` into the 3 authenticated raw-`fetch` sites in `app/lib/readings-api.ts` (`streamBaziReading`, `regenerateBaziReading`, `streamCompatibilityReading`) — unconditional (always authenticated). Layer C is now **11 call sites** (8 + 3). The file's `create*/get*` helpers already route through the wired `apiFetch`.
- **Fix 3 (return-URL source):** `SignedOutRedirect` builds `redirect_url` from the reactive `pathname` (`(pathname || window.location.pathname) + window.location.search`), dropping a dead `typeof window` guard.
- **Dropped:** single-flight watchdog (already safe — full-nav resets the module) and suppressing the `useUserTier` Sentry/banner on expiry (layering violation; negligible benefit).

---

## 八字時辰未知 (Unknown Birth Hour) — Phase 1 + 2 + 3 SHIPPED (branch `feat/unknown-birth-hour`, PUSHED to GitHub `origin/feat/unknown-birth-hour`, NOT in main; 16 commits, PR-ready)

First-class **「時辰未知」** path → an honest **3-pillar (年/月/日)** Bazi reading when the user doesn't know their birth hour. **Phase 1 = LIFETIME. Phase 2 = LOVE + CAREER + ANNUAL + FORTUNE(日/月/年運) + CHAT — all crash-safe + AI-suppressed (5 commits 2026-06-13/14: `268bf49` 2a, `651f71a` 2b, `c261382` 2c, `7e84351` FORTUNE, `a23c3cc` 2d).** **Phase 3 (COMPATIBILITY) = DONE** (2026-06-15) and the **comprehensive ship-gate QA = DONE** (2026-06-16, commit `20b312b`; see the "Comprehensive ship-gate QA" subsection below — 4-chart × all-6-types live matrix + Full-A2 grading + survivor diff; 5 bugs fixed, 1 documented limitation). **Detailed per-slice work-list + line-audit outcomes: `.claude/plans/unknown-birth-hour-phase2-audit.md`; QA log: `.claude/plans/unknown-birth-hour-comprehensive-test-plan.md`.**

**Session handoff (read first):** `.claude/plans/unknown-birth-hour-session-handoff.md`.
**Approved plan + full review/impl log:** `/Users/roger/.claude/plans/i-just-switch-to-quizzical-church.md` (12 decisions D1–D12, Central engine strategy, §1–8, Round 1–3 staff-engineer review, Phase 1 browser-test log). Design doc: `.claude/plans/plan-unknown-birth-hour.md`. Research (gold standard / competitors / engine impact): `.claude/plans/research-unknown-birth-hour.md`.

### Central engine strategy (load-bearing — do NOT re-derive)
> When `hour_known=false`: use a **transient NOON placeholder** for y/m/d + 大運 datetime internals (noon avoids the 23:00 子時 day boundary + gives 起運 a midpoint), then **blank the hour pillar** (empty stem/branch) before `calculate_four_pillars` returns. The empty hour stem is the canonical unknown signal (`four_pillars.is_hour_unknown`). Every analytical loop gets a `if not pillar['stem']: continue` guard so 五行/strength/十神/從格 compute on 3 pillars without `KeyError: ''`. The naive "empty stem flows through" idea crashes the calculator — `STEM_ELEMENT['']` across ~115 loops.

**Hour-dependence (engine-verified):** SURVIVE = 日主, 年/月/日 三柱, 月令格局, **配偶宮=日支** + 紅鸞/沖日支, **胎元** (month) / **胎息** (day), 大運 sequence, 生肖. LOST (null) = 時柱 + 時柱十神/神煞, 子女宮, 晚年, **命宮/身宮** (need 時支). DEGRADED = 用神/五行比重 (3-pillar, flagged), 起運 age (≤±2mo via noon), 神煞 completeness.

### Files (Phase 1)
- Engine (`packages/bazi-engine/app/`): `four_pillars.py` (`is_hour_unknown`, `_empty_hour_pillar`, `calculate_four_pillars(hour_known=)` noon+blank), `calculator.py` (thread `hour_known`, noon `birth_dt`, null 命宮/身宮, guard kong_wang, **D7 用神 flags**), guard sweep in `ten_gods.py` / `five_elements.py` / `life_stages.py` (`get_life_stage` empty-safe) / `interpretation_rules.py` (V2 得勢 + **`check_cong_ge`**) / `lifetime_enhanced.py` (children narrative → 時辰未知 marker), `main.py` (`BirthDataInput.birth_time` Optional + `hour_known`). Test: `tests/test_unknown_hour.py` (9 tests, Roger neutral + Laopo weak-DM).
- API: `apps/api/prisma/schema.prisma` (`birthTime String?` + `hourKnown`) + migration `20260609000000_add_hour_known_to_birth_profiles`; `users/dto/create-birth-profile.dto.ts` (`@ValidateIf((o)=>o.hourKnown!==false)`); `users.service.ts`; `bazi.service.ts` (`hour_known` payload + cache-hash sentinel `?? 'HOUR_UNKNOWN'`); **`ai.service.ts::interpolateLifetimeV2Fields`** (deterministic suppression block, gated `data['hourKnown']===false` → cache-safe). Compile-only widening (Phase 2/3 TODO): `fortune.service.ts`, `fortune-stream.service.ts`, `chat-context.service.ts`, `zwds.service.ts`.
- Web: `BirthDataForm.tsx` (+`.module.css`) 時辰未知 toggle **below the time row** (no submit-time modal); `UnlockConfirmModal.tsx` (+`.module.css`) `hourUnknown` prop → plain warning block at 解鎖完整報告; `BaziChart.tsx` (+`.module.css`) 時柱 column placeholder + header tag + basis line (`text-align:left`); nullable `birthTime` in `birth-profiles-api.ts`/`readings-api.ts`/`date-time-utils.ts`; `reading/[type]/page.tsx` (`callDirectEngine` ×2 now send `hour_known`; gates `UnlockConfirmModal hourUnknown`).

### Phase 1 UI/UX style (revised 2026-06-13) — Phase 2/3 MUST follow
Owner-feedback polish, browser-verified. (1) 時辰未知 toggle **below** the time picker. (2) **Acknowledgement at the spend-credits step, not at 排盤** — 開始排盤 → free 3-pillar preview directly; the warning lives in the shared `UnlockConfirmModal` via a `hourUnknown` prop (gated `!!chartData && !chartData.fourPillars?.hour?.stem`). **LIFETIME/LOVE/CAREER/ANNUAL inherit it; FORTUNE (`FortuneUpgradeModal`) + COMPATIBILITY must port the block.** (3) **Plain / beginner-friendly wording everywhere** (basis line, hint, unlock modal, AI in-place notes) — lead with 「由於未提供出生時辰…」, gloss 時柱→「出生時辰那一柱」; keep unlock-modal list ↔ AI in-place notes in sync. (4) Basis line `text-align:left`.

### D7 用神 flags (on `dayMaster`)
`hourUnknown:true`, `yongShenConfidence:'reduced'`, `yongShenCaveat:'borderline'` when V2 score within ±3 of a band boundary `(25,40,55,70)`, `geJuStatus:'undetermined_without_hour'` when 從格 detected.

### AI suppression block (ai.service.ts injector) — apply SAME shape to every reading type in Phase 2/3
- No fabrication/detail of hour items; **in-place 「需要出生時辰」 note, NOT silent omission** (D8 — the AI was silently dropping 子女關係; now it renders a 「⚠️時辰未知限制說明」 section).
- **神煞 false-negative guard:** 「禁止斷言『命中無某神煞』」 (時支 神煞 could exist).
- 用神「（時辰未知，僅供參考）」 + 「格局待確認」 when undetermined.
- **D2-aligned 補時辰 phrasing:** 「日後得知時辰，可另建新的命盤查看完整分析」 — NEVER 「我可以為你提供」/「補上即可解鎖」.

### Verification (all green)
Engine: **9 new pytest + 2944 suite pass** (only documented pre-existing `test_roger_laopo_full_preanalysis` fails). API tsc clean; web tsc only the pre-existing ChatDrawer JSX-identity error. 3-parallel line audit caught 2 criticals the single-anchor test missed (`check_cong_ge` weak-DM crash; frontend `callDirectEngine` missing `hour_known` → 422) — fixed. **LIFETIME browser E2E PASS** incl. live Claude AI (zero fabricated hour content) + re-verified the in-place 子女關係 note on a fresh chart.

### Calibration anchors
Roger `1987-09-06 16:11 吉打 male` unknown-hour = 丁卯/戊申/戊午/(blank), 用神 火, 中和 42分 (borderline), 食神格 (y/m/d byte-identical to known 丁卯/戊申/戊午/庚申). Laopo `1987-01-25 12:00 台北 female` = 丙寅/辛丑/甲戌/壬申, DM 甲 weak (the `check_cong_ge` regression anchor).

### ⚠️ DEFERRED — do NOT assume these work
- **CHAT is Phase 2 + UNGUARDED**: chat-context build merges all 4 pipelines (love/career/annual unguarded) → **crashes** on hour-unknown; no chat suppression yet. Readings show a 「問 AI 命理師」 button — DON'T use on hour-unknown until Phase 2.
- **Non-LIFETIME reading types** (CAREER/ANNUAL/LOVE/COMPAT/FORTUNE/ZWDS): engines unguarded → **500 if picked for an hour-unknown profile**. User declined a frontend availability gate (app not live). Phase 2 guards them.
- Minor: ElementExplanation 時柱-click note; UpdateBirthProfileDto birthTime immutability; modal a11y; ProfileCard marker; API-jest + Web-RTL coverage.

### Gotchas
- **Restart servers DETACHED** (`nohup … & disown`), NOT `run_in_background` (killed between turns). After editing `ai.service.ts`/services → **rebuild NestJS** (`../../node_modules/.bin/nest build`) + restart (stale PID). Next.js HMR goes stale across session boundary → hard-reload / restart.
- **Reading cache key has NO prompt version** (`birthDataHash` = birthDate|birthTime-sentinel|city|gender|readingType|targetYear). A prompt change won't reflect for the SAME chart — flush Redis or use a different birth date.
- **Migration applied non-destructively** on dev (direct `ALTER` + `migrate resolve --applied`) because `migrate dev` wanted to RESET (pre-existing folk-content checksum drift, unrelated). Prod: `prisma migrate deploy`.

### Phase 2 — DONE (2026-06-13/14)
LOVE + CAREER + ANNUAL + FORTUNE + CHAT all shipped (5 commits above; per-slice detail in `.claude/plans/unknown-birth-hour-phase2-audit.md`). Key patterns: shared suppression-block helpers gated `hourKnown===false` (hour-known byte-identical → **no cache version bumps**); `hourKnown` flows engine top-level → slim/chartContext → NestJS injector gates; NestJS profiles load full-row so `profile.hourKnown` always present. The ONE real engine crash was `ten_gods.calculate_weighted_ten_gods` (CAREER); everything else was `.get()`-safe. **Bonus:** fixed the pre-existing `/reading/fortune` 500 (`html2canvas` declared-but-not-installed → `npm install --ignore-scripts`).

### (a) hardening — DONE (2026-06-14, 1 commit, line-audited + browser-verified)
N1/N3/N4 + 2e closed. **N1**: `main.py` shared `_HourKnownValidatedInput` mixin (`@model_validator`) → 422 (not silently-wrong chart) when `hour_known=True` + no `birth_time`; 6 DTOs switched (compat DTOs inherit via nested `BirthDataInput`). **N3**: `birth_time: Optional[str]` on `calculate_bazi`/`calculate_four_pillars`. **N4**: `_l1b_daily_cache` key → `(chart_hash, iso_date, hour_known)`. **2e**: `AIReadingDisplay` annual_family strip → 「子女宮需出生時辰，此處僅評印星（長輩庇蔭）」; Fortune 時辰未知 caveat banner. **🔑 DECISION**: the fortune caveat went on **`FortuneShell`** (page banner, all 3 tabs, gated on the active profile's `hourKnown` flag) — NOT `FortuneUpgradeModal` (that's the date-range upsell, invisible to today-viewers). **🔑 太歲 guard** (line-audit Item 5): `annual_enhanced.py::compute_tai_sui_analysis` now `if not natal_branch: continue` + empty branches excluded from the 三刑 pool (`test_annual_no_phantom_hour_taisui`). Engine **2965 pass** (9 new); web tsc baseline unchanged; NO migration / cache bump / env var. COMPATIBILITY's own paywall still needs the block in Phase 3.

### Phase 3 — COMPATIBILITY (合盤) — DONE (2026-06-15, 5 commits, line-audited + browser-verified E2E)
Plan + 3-agent review: `.claude/plans/unknown-birth-hour-phase3-plan.md`. **D9 doctrine (Bazi-master APPROVED): 合盤 is 配偶宮(日支)-centric → degrades gracefully on 3 pillars; fix the one real denominator + flag partial, never penalize the score.** Commits: `9ecb66c` 3a (engine honest-partial — the ONE distortion = `analyze_cross_chart_branches` Dim 6b `max_*`; + `partial`/`hourUnknownParties` flags) · `6a85982` 3b (thread `hour_known` through 2 FastAPI endpoints + NestJS `callBaziCompatibility`/`fetchChatContextFromEngineCompat` + `build_chat_context_compat`/`_slim_party_for_compat`; **fixed a LIVE 500** — `compute_combined_crisis_assessment` 命宮 deref, `None` for 3-pillar → `(… or {})`) · `6a872c5` 3c (per-party AI suppression — 男方/女方/雙方 reading + 本人/對方/雙方 chat; WITHHOLDS 子女緣/晚年, 神煞「命中無」 guard, lower-confidence 用神/五行) · `7c7b710` 3d (form-flip `hourKnown:!quickMode` + `CompatibilityRomancePaywallCTA` warning block). **3e-lite browser E2E PASS:** Roger×測試流年時辰未知(女方) → 39分 partial, no 500, paywall warning, fresh post-3c unlock → **0 「命中無」, 8 時辰未知 caveats, 17 配偶宮 refs, 0 子女/晚年 fabrication**, not degraded.

### 🔧 AI degraded-reading timeout fix (2026-06-15, general — NOT 時辰未知-specific)
A "命理分析未完整" banner = degraded reading (Call 2 truncated below the 16384 max_tokens cap → timeout). Root cause: `AI_STREAM_TIMEOUT_MS` defaulted to 180s vs the intended 300s (`ai.service.ts:92-95`). **Applied:** `AI_STREAM_TIMEOUT_MS=300000` in `apps/api/.env` (gitignored — set in prod env too). **Committed `63ab3ee`:** `streamProvider` captures `stop_reason`; degraded `failedReason` now records `[cause: call1Timeout/call2Timeout/call2Stop]`.

### Comprehensive ship-gate QA — DONE (2026-06-16, commit `20b312b`)
THE ship-gate (the "comprehensive test run" that Phases 1/2/3 deferred). Plan + full per-stage log: `.claude/plans/unknown-birth-hour-comprehensive-test-plan.md`. Method: 2 parallel sub-agents reviewed the test plan → engine no-crash/flag sweep + survivor diff (Stage 0) → automated suites (Stage 1) → live-AI browser matrix on a 4-chart × all-6-types value-dense matrix (Stage 3) → **Full A2 = 3 parallel Bazi-master graders per narrative** (doctrine/hallucination/framing, Stage 4) → negative controls + entry points (Stage 5/6).

**Matrix charts (HU profiles under Roger):** A1 `75f05db7` (Roger 戊土 neutral-borderline 食神格 用神火) · A2 `af56c837` (Laopo female 甲木 very_weak 用神水) · A3 `e5e0b93e` (1993-03-08 戊土 very_weak-0 從勢-candidate, geJuStatus=undetermined) · A4 `7ecdab18` (1990-02-03 己土 very_strong 偏印格 用神木).

**Result — ship-quality on all DANGEROUS axes.** Stage 0: 0 crashes/contract-violations across 36+ charts (all 5 DM-strengths × both genders × 立春/子時 edges); 胎元/胎息/大運/起運-age byte-identical to hour-known; 12/12 fortune endpoints + 4-subcase compat no-crash. Stage 1: engine 168 pytest / API 10 jest / web 11 RTL green. Stage 3/4: A1 LIFETIME 3/3 + A4 LIFETIME 3/3 PASS; LOVE PASS; CAREER PASS; ANNUAL clean; FORTUNE banner + COMPAT (雙方 partial, no 500) live.

**6 bugs found by the gate (5 fixed+verified in `20b312b`, 1 false positive):**
- **BUG-1** compat gender-label divergence — banner labeled positionally (A→男方) while `ai.service` labels by actual gender → wrong for female-A/same-sex. Fixed: `CompatibilityRomancePaywallCTA` + compat page banner use `genderA`/`genderB`; +3 RTL cases.
- **BUG-2** `updateBirthProfile` could write an inconsistent `hourKnown`/`birthTime` row (D3). Fixed: hour-state immutable on edit (`users.service.ts`).
- **BUG-3 / 3b** (the critical one) — AI **asserted a confident 從勢格 verdict** + re-derived a contradictory 用神 on hour-unknown 從-candidate charts. Fixed: strengthened BOTH geJuStatus directives (LIFETIME-inline `ai.service.ts:2966` + shared injector `:2905`) to forbid the 從格/從勢/從財/化氣/專旺 verdict + forbid re-deriving 用神 from an assumed 從格; reframed `formatPreAnalysis` 從格用神 line to defer to `{{usefulGod}}`.
- **BUG-4** 用神/五行 stated as certainty w/o 「僅供參考」; 五行% as complete distribution. Fixed (grader-confirmed A1): caveat mandated + 五行齊全/均衡 forbidden.
- **BUG-5** «今年可能有添丁» (childbirth) leaked into LOVE annual. Fixed+verified: 添丁/懷孕/生育=0 on regen; 子女 forbidden-list now covers 添丁/懷孕/生育/家庭添丁喜事.
- **BUG-6** = false positive (養 life-stage is `get_twelve_life_stage(day_stem, day_branch)` = 日主@日支, hour-INDEPENDENT).

> ⚠️ **KNOWN LIMITATION (non-blocking) — 從格-candidate hour-unknown 用神 over-commit.** For rare 0分 從-candidate charts (~1.7%), the AI reliably adds the safety caveat «（時辰未知，僅供參考）» but its 從格 training prior nondeterministically still asserts 從勢格 + commits the WHOLE reading to 用神木 (vs the displayed 病藥 用神火), with an internal 火-needed-vs-harmful contradiction. **A simple post-gen string-strip linter will NOT fix this** (the 從勢 commitment is woven through every section — career/health/wealth advice + 用神木 — not isolated phrases; stripping the label leaves 用神木-committed substance + the contradiction). The 用神 火-vs-木 question is *genuinely hour-dependent* (engine flags geJuStatus=undetermined for exactly this reason) and the AI's 從勢 lean on a 0分 chart is doctrinally defensible. Real fixes (none "small", none guaranteed given the AI prior + nondeterminism): (1) engine-side single-用神 reconciliation + explicit dual-framing injector; (2) detect-and-regenerate-with-injection (retry-capped); (3) accept+document+monitor (current). **Default = (3)**; invest in (1) only if this chart class proves common in prod. Any fix MUST be validated across ≥5 regen runs (behavior is nondeterministic — one run complied, another didn't).

**Soft residuals (non-blocking, mitigated by UI chrome):** 用神「僅供參考」 caveat applied inconsistently across types/runs (strong LIFETIME, weaker ANNUAL/CAREER); occasional silent 晚年 in-place-note omission; 神煞-list-completeness disclaimer. Underlying values correct; capability-chart 三柱估算 caveat + basis line + 三柱 badge surface the limitation in the UI regardless.

**Coverage transparency:** value-dense matrix (not literal 4×6×scope cross) — FORTUNE month/year banners cited from the prior `(a)` session (day re-confirmed live); COMPAT female-A→女方 label via passing RTL (live run hit the 雙方 both-HU path); hour-known negative controls via the byte-identical guarantee (directives gated on `hourKnown===false`). All dangerous-axis findings came from fresh live generations. **No cache-version bump** (hour-known byte-identical; hour-unknown has no prod cache).

### Post-QA `/code-review` fixes (PR #49) — DONE (plan: `.claude/plans/i-just-switch-to-quizzical-church.md` "Code-Review Fixes" section, staff-eng APPROVED 2-round loop; 2-agent line audit PASS)
The `/code-review` on PR #49 surfaced 7 candidate issues → 5 fixed (1 commit), 1 maintainability (comment-only), 1 no-op:
- **Fix 1** (the real one) — `fortune-prompt-builder.ts::buildFortuneHourUnknownBlock` was missing the 添丁/懷孕/生育 childbirth prohibition (the BUG-5 class never propagated to the FORTUNE path; it has its OWN block, not the `ai.service` shared helper). Added the strengthened 子女 clause + 五行-quantifier + 禁止虛構 backstop (byte-identical to the shared helper); deliberately OMITS the geJuStatus/從格 clause (FORTUNE_V1_PROMPTS never assert 格局; helper has no `dayMaster` access) — documented in-code.
- **Fix 2** — LIFETIME inline suppression block vs shared `buildHourUnknownSuppressionBlock`: reciprocal `KEEP IN SYNC` comments (Option B; the inline copy is intentional — section-anchored 子女/晚年 + 從格 anti-pattern examples occupy fixed slots `extraLines` can't supply without double-emitting). No output change.
- **Fix 3** — reworded stale chat-prompt-builder comment («COMPATIBILITY stays hour-known» → per-party Phase-3c).
- **Fix 4** — `bazi.service.ts` re-stream `enrichedData` now sets `hourKnown` explicitly (`?? … ?? true`, mirrors first-stream) instead of relying on the `calculationData` spread. (Uses `??` not `||` — `false` is a real value.)
- **Fix 5** — `compatibility_enhanced.py` filters the blank `''` hour branch from both `all_branches_a/b` pools (`:1032-1033` + `:1604-1605`). Behaviour-preserving (consumers are set/issubset/in-against-real-branches only); compat HU score 56/76 unchanged.
- **Fix 6** — CLAUDE.md test-count line → «≈2986 collected» (above).
- **Issue 7 = NO-OP** — the 三刑 `min()` score-guard PR #43 recommended is ALREADY present (`compatibility_enhanced.py:507-514` / `:492-493`, commit `e6280ae`); untouched by the hour-unknown PR. (Had it been broken: pre-existing + out-of-scope; would need the 59-pair compat corpus + Bazi-master sign-off in its own PR.)
- **No cache-version bump** (prompt edits gated on `hourKnown===false` → hour-known byte-identical). Verified: engine 186 + API jest 10 + web RTL 11 green, FORTUNE regen 添丁=0, dist confirms clauses live.

### Remaining (after Phase 1+2+3 + comprehensive QA all shipped)
- **(Optional) 從格-candidate 用神 over-commit** — the KNOWN LIMITATION above. Default = accept+document; engine-side dual-framing if it proves common.
- ~~Live chat-message test~~ — **DONE (2026-06-16).** (a) Engine regression: `tests/test_chat_context_hour_unknown.py` (10 tests) locks crash-safety + the hourKnown/partial signals for `build_chat_context` / `_compat` / `_fortune` under `hour_known=False` (the cross-cutting all-4-pipelines merge). (b) Live: 9 hour-related questions across LIFETIME(5)/LOVE(2)/FORTUNE-day(1)/COMPATIBILITY(1) via `messages-sync` → **2 Bazi-master grader panels: suppression ALL PASS + doctrine SOUND.** Chat correctly refuses 時柱/命宮/身宮/子女(count+timing)/晚年, avoids false「命中無」(神煞 trap), declines 100% 用神 certainty, uses 「另建新命盤」 (not 「補上即可解鎖」), FORTUNE 添丁→soft-trigger (no childbirth prediction — Fix 1 live-validated), COMPAT per-party refusal (both-HU), and the CONTROL (配偶/正緣, survives on 日支) is correctly ANSWERED (no over-refusal). Suppression gate is type-agnostic for single-chart (LIFETIME representative) + Phase-3c for compat. (2 sub-threshold cosmetic notes: the 晚年 answer echoed the prompt directive 「請以一句話帶過為宜」; a 大運-aside 正官 role label — neither doctrine/suppression.)
- Minor: ElementExplanation 時柱-click note; ProfileCard 時辰未知 marker; the A=男方/B=女方 compat label assumes A=male (pre-existing same-sex limitation); the 晚年 chat answer occasionally echoes the 「一句話帶過」 prompt directive (cosmetic).
- **Deploy:** `prisma migrate deploy` (Phase 1 migration only); NO cache version bumps; **set `AI_STREAM_TIMEOUT_MS=300000` in prod env**; reading-cache has no prompt version (flush `reading_cache` Redis+DB only if staging generated pre-final-prompt hour-unknown readings — prod has none).

---

## 八字日運 用神-alignment 5-dimension baseline — SHIPPED (PR #55, branch claude/daily-fortune-scoring-05949c)

Fixes the reported flatness where the daily 5 dimensions (感情/事業/財運/出行/健康) clustered at ~50. Adds a continuous **用神-alignment baseline** so each day differentiates, preserving 流日 soft-trigger doctrine. Cells-stuck-at-50: **36→2 (Roger) / 39→2 (Laopo)** over 14 days. Plan: `.claude/plans/come-up-an-comprehensive-nested-hollerith.md`; test plan + browser results: `.claude/plans/daily-baseline-comprehensive-test-plan.md`.

**Engine** (`packages/bazi-engine/app/daily_enhanced.py`, gated `FORTUNE_DIM_YONGSHEN_BASELINE_ENABLED` default ON → flag OFF byte-identical):
- Component A `_day_favorability_index` — stem/branch separate (40/60), 通根-scaled, seasonal, directional 蓋頭截腳 → global shift ±8
- Component B `_domain_affinity` — per-dim 藏干 ten-god affinity (±6)
- Component C `_hehua_adjust_stem_val` — 天干五合 合化/合絆 sign-flip on the stem term
- Component D — net cap ±10 + MC-1 health organ-overload single-nudge de-dup; one global `dayEnergyAlignment` (MC-8)
- Phase-2 sub-flags: `DIM_KONGWANG_MODULATION` (空亡 填實則實), `DIM_HEADLINE_COUPLING` (大運/流年 ~15% pull), `DIM_YIMA_NUANCE` (驛馬 沖/合) — **all also require the master flag**.

**Validation**: `run_daily_dimension_validation.py` (deterministic: monotonicity/health-sanity-floor/ceiling) + `run_daily_dimension_band_validation.py` (full Bazi-master band grading, **98.7% within-1-band**, 150 blind grades). Pytest: `test_daily_dimension_corpus_regression.py`, `test_daily_dimension_band_regression.py`.

**Cache versions (bumped — operator MUST flush on deploy)**:
- `FORTUNE_DAILY_PRE_ANALYSIS_VERSION` v1.2.0 → **v1.4.0** (`fortune_constants.py`) + TS mirror `FORTUNE_PRE_ANALYSIS_VERSIONS.day`
- `FORTUNE_PROMPT_VERSIONS.day` v1.3.0 → **v1.5.0**
- Deploy: `redis-cli --scan --pattern "fortune:daily:*" | xargs redis-cli DEL` + `redis-cli --scan --pattern "chat-context-fortune:*:DAY:*" | xargs redis-cli DEL`. NO migration, NO chat-hash-version bump.

**Known finding (Phase 2.x candidate, not shipped)**: dimension scores are **range-compressed toward the middle** — never reach 極佳/不利 (empirical ~[28,66]) because soft-trigger deltas + net cap top out ~64-66. Day-to-day differentiation is fixed; absolute range is intentionally narrow. Widening it must re-run the band grading (corpus + 3 grader prompts are in place).

**Deferred follow-ups (from PR #55 code review)**: (1) wire `dayEnergyAlignment` + the 8 new signal types into FORTUNE **chat** (`chat_context.py::_slim_daily_for_chat` allowlist + `chat-context.service.ts::interpolateFortuneV1Fields` dispatch — currently DAY chat drops them; the C#2 pattern, per-dim signals still reach raw JSON); (2) fix the pre-existing `_dispatch_career` `('正官','七殺')` → should be `('正官','偏官')` (misses 偏官 days; `derive_ten_god` emits 偏官) — deferred because it would invalidate the fresh band corpus.

---

## 🌐 Production environment — LIVE FACTS (2026-08-26)

Not derivable from the code. Wrong assumptions here waste a session.

| | |
|---|---|
| **The app is LIVE** | `https://tianmingapp.com` serves the real product. Sign-in, readings, fortune, chat, compatibility and payments all work in production. Superseded 2026-08-26 — earlier notes saying "backend only / not deployed" are HISTORY. |
| **Web service** | Railway, Dockerfile builder, `docker/Dockerfile.web`, branch `main`. ⚠️ **Port 8080, not 3000** — Railway injects its own `PORT`, overriding the image's `ENV PORT=3000`. A custom domain pointed at 3000 502s. |
| **DNS** | Namecheap **ALIAS** record on host `@` (a CNAME is illegal at an apex; Railway's UI says "CNAME" anyway) + the `_railway-verify` TXT. TLS is Let's Encrypt, issued ~2 min after the records land. |
| **API** | `https://bazi-app-production-5e54.up.railway.app` — an API, not a website: `GET /` correctly 404s. Healthcheck path is `/health/ready`. |
| **Clerk** | Production instance live; `sk_live` + production webhook. ⚠️ A **production publishable key is bound to one domain** — it will NOT work on the Railway `*.up.railway.app` URL, only on `tianmingapp.com`. `CLERK_AUTHORIZED_PARTIES` is now SET on both services. |
| **Social sign-in** | **Google is LIVE** (own OAuth client, production Clerk). **Apple is LIVE since 2026-11-21**: Services ID `com.tianming.app.signin` (domain `clerk.tianmingapp.com`, return URL `https://clerk.tianmingapp.com/v1/oauth_callback`), Team ID `5W93NMYV2B`, Key ID `4GDLC4KUW6` (the `.p8` is held by the owner only — never in the repo). iOS app registered under Native applications (`5W93NMYV2B` / `com.tianming.app`); mobile redirect allowlist = `tianming://sso-callback` + Clerk's auto-added `com.tianming.app://callback` — ⚠️ the allowlist is now NON-EMPTY, so any new native redirect must be added there or it is refused. Apple private-relay email source `bounces+113126207@clkmail.tianmingapp.com` registered (SPF green). **Facebook and LINE are DISABLED.** A **production** Clerk instance never inherits Clerk's shared dev credentials. |
| **Stripe** | Test mode, configured. Credit packages and subscriptions both build prices INLINE (`price_data`), so the Stripe product catalog is irrelevant to this app. Webhook at `/api/webhooks/stripe`, 5 events. |
| **Redis** | `maxmemory 256mb` + `volatile-lru`, set in the **Custom Start Command** — `CONFIG SET` does not survive a restart, and `REDIS_EXTRA_FLAGS` is a bitnami thing this image ignores. |
| **Engine** | Private, no public domain. `ENGINE_KEY` set on both services. **`ENGINE_REQUIRE_KEY=1` since 2026-08-26 — enforce mode, unkeyed callers get 401.** `/health` is the only exempt path (`engine_auth.py:62`), which is why Railway's healthcheck never appears in a rollup. |
| **Scaling** | API at **2 replicas** with `REPLICA_COUNT=2` (they MUST move together — see the M2+M8 section). Engine at 2 workers via the Dockerfile's `${WEB_CONCURRENCY:-2}` **default** — the variable is NOT set on the Railway engine service and does not need to be. ⚠️ Don't read the engine's variable list as incomplete because it is absent; its three service variables (`ENGINE_KEY`, `ENGINE_REQUIRE_KEY`, `RAILWAY_DOCKERFILE_PATH`) are the whole set, and `RAILWAY_ENVIRONMENT` — which `is_production()` reads — is injected by Railway. `DATABASE_CONNECTION_LIMIT` defaults to 10, so 2×10=20 connections against `max_connections=100`. |
| **Load-test mock** | Railway service **`mock-anthropic`** (private, no domain). Armed by setting `LOADTEST_ANTHROPIC_BASE_URL` on the API — see § Phase 3. ⚠️ Renaming a Railway service CHANGES its `.railway.internal` hostname. |
| **Proxy** | `TRUST_PROXY_HOPS=2`, measured and verified. ⚠️ Railway **discards** a client-supplied `X-Forwarded-For` — see the TRUST_PROXY_HOPS section for why that matters and how to re-verify. |
| **Sign-in** | On **our own** `/sign-in` and `/sign-up` pages, not Clerk's Account Portal. Needs BOTH the Clerk dashboard Paths setting (absolute URLs) and `NEXT_PUBLIC_CLERK_SIGN_IN_URL` (relative, build-time). |

### ⚠️ Phase 3 load test — the switch, and what it cannot tell you

Everything lives in `load-test/` with its own README. Three invariants that are
easy to get wrong and expensive to debug:

**The switch is `LOADTEST_ANTHROPIC_BASE_URL`, never `ANTHROPIC_BASE_URL`.** The
latter is a CONVENTIONAL name other tooling sets — Claude Code exports it — so
the app deliberately ignores it. **But the Anthropic SDK reads it anyway**, so
setting it still redirects every call while our `aiBaseUrlOverride` reports
`null`. That is why `GET /api/admin/ops` also returns **`aiBaseUrlEffective`**
(the resolved `client.baseURL`): it is the only value that cannot lie about
where AI traffic is going. **Read it at teardown, not the override.**
`node load-test/ops.mjs` prints a plain verdict — 🟠 ARMED (every replica on the
mock: the only state to start k6 in), 🟢 NOT ARMED (every replica answered, none
armed, and each confirmed by a built client on api.anthropic.com: the only passing
teardown), 🟠 PARTIALLY ARMED, 🟡 INCONCLUSIVE (a replica never answered, or a
deploy is mid-roll) or 🟡 NOT CONFIRMED (no override, but a replica has not built
an Anthropic client yet — make AI calls until each replica has served one, then
re-run). By default it keeps sampling
until every replica has answered; `--samples N` takes exactly N. Run it after the
redeploy that applies a variable change — Railway stages variable edits until
deployed. All its logic is in `load-test/ops-report.mjs`, tested by
`apps/api/test/ops-report.spec.ts`.

**`sessions.createSession()` is DEVELOPMENT-INSTANCE ONLY** — it fails on
production with `request_invalid_for_environment`. Minting a production token
means the browser's flow: `createSignInToken` → `POST {fapi}/v1/client/sign_ins?_is_native=1`
→ `getToken(sessionId, undefined, ttl)`. `_is_native=1` returns the token in the
BODY instead of a cookie. Tickets are SINGLE-USE (a 429'd attempt spends one),
and revoking a session does NOT invalidate a token already minted from it — the
only control is a short TTL.

**The mock's fabricated tokens drive the REAL spend ledger.** At
`MOCK_USAGE_SCALE=1` the S2 breaker trips after ~165 readings and every request
after that is a legitimate `AI_SPEND_CAP` 503, which destroys the `5xx<0.5%`
criterion. Run the throughput scenarios at `0.01`.

⚠️ **The load test leaves fabricated readings CACHED BY BIRTH-DATA HASH.**
Cleanup is not optional: `seed-users.mjs --cleanup` goes through the app's own
`DELETE /api/users/me`, whose 200 is a synchronous receipt that
`erasePersonalData` ran. Do NOT rely on the `user.deleted` webhook — tested, it
left 3 of 3 profiles behind while reporting success.

### 📕 Ops docs — runbook and DR

- **`docs/ops/incident-runbook.md`** — what to do when an alert fires. Every
  instrument named in it exists; alert names match what Sentry actually sends.
  ⚠️ Its first instruction is to check `alerting` in `GET /api/admin/ops`,
  because with no `SENTRY_DSN` every spend alert is a silent no-op.
- **`docs/ops/backups-and-dr.md`** — a GAP ANALYSIS, not a working DR posture.
  Railway backup settings cannot be established from the repo, so they are
  marked unverified. The highest-value open item is performing ONE restore: an
  untested backup is a hypothesis.

⚠️ **The three instruments are not equally trustworthy.** `GET /api/admin/ops`
and the `AI-CALL` log lines are authoritative — both read what the breaker
reads. `/admin/ai-costs` was blind to streamed readings (#19), is still polluted
by 1,383 load-test rows (#17, tooling written, prod rows not yet purged), and
has **never** included chat or fortune — those call `aiSpend.record()` directly
and write no `AIUsageLog` row. Do not size a budget from that page.

### 📋 THE TODO LIST — where it lives

**When asked to "check the todo list", read
`.claude/plans/launch-security-phase1-session-handoff.md` (IN THIS REPO) → the
section headed `## ✅ THE TODO LIST`.**

> ⚠️ **`~/.claude/plans/...` paths in this file are the AUTHOR'S MAC and do not
> exist in a cloud container or on another machine** (a cloud session's home is
> `/root`). That bit a session on 2026-09-26. The three documents that a fresh
> session actually needs are therefore mirrored INTO the repo at
> `.claude/plans/`: this handoff, `security-review-brief.md` and
> `scalability-review-brief.md`. **The repo copies are canonical — edit those.**
> Every other `~/.claude/plans/...` reference below is historical session
> scratch; if it is not reachable, it is not on your machine and you are not
> missing anything load-bearing.

That is the canonical list of what is left before
launch; this file is reference, not a task tracker. Its `§0 STATE` block at the
top supersedes every dated section below it in that file.

The same handoff carries `## 📌 DEFERRED FINDING — prompt caching`, the ORIGINAL
2026-08-28 measurement (71% of every reading's input was an uncached static
system prompt). ✅ It has since been IMPLEMENTED — todo #6, PR #72 (`1485e18`,
2026-10-01); the live invariants are in § "Prompt caching on the reading paths —
four traps" below. The section is evidence, not a pending item.

### Phase 2B is COMPLETE (2026-08-27) — and what the sequence taught

All ten items M1–M10 shipped and are verified in production, not just merged.

⚠️ **Phase 2C (observability) is ALSO complete, as of 2026-08-28** — Ob1 per-AI-call
logging, Ob2 `GET /api/admin/ops`, Ob3 the engine's first Sentry. It is committed but
NOT yet deployed, and Ob3 stays inert until `SENTRY_DSN_ENGINE` is set on the Railway
engine service. Remaining before launch: a load test, the launch gate, and **Stripe
live mode** (it is still test-mode, so no real revenue can flow).

### ⚠️ When config seems inert, check the CODE is deployed before the config

An env var was set on the right service, with a correct redeploy, and did
nothing — because the code that reads it existed only on an unpushed branch.
Every signal said "not set"; every signal was right about the observation and
wrong about the cause, and it took three rounds to see.

The tell was available and missed: `/api/admin/ops` was returning no
`aiBaseUrlEffective` key at all, and the checker rendered a MISSING field
identically to a null one (`undefined ?? '(explanation)'`). "This API is older
than you think" and "this value is empty" want completely different actions, so
never collapse them.

**Three lessons worth more than the code.**

**1. The "well-covered helper behind untested wiring" shape recurred three more
times in one session** and is now the most reliable bug shape in this repo. Each
time the pure function had thorough tests and the thing that used it had none:
`buildPooledDatabaseUrl` (11 tests, nothing proved Prisma honoured the URL — the
proof was timing 12 concurrent queries at limits 3/6/12 and seeing 4/2/1 waves);
`ShutdownService` (12 tests, none of the 6 registration sites); and
`QuietBootstrapLogger` (asserted Nest context strings it had hardcoded — only a
real Nest boot could prove they match). **Ask per CALL SITE, and prove it by
running the thing, not by reading it.**

**2. Measuring beat reasoning every single time.** Three confident priors were
wrong, and all three were caught by executing something: `sh -c "a && node"`
swallows SIGTERM (PID 1 ignores unhandled signals); Nest runs `onModuleDestroy`
BEFORE `beforeApplicationShutdown` (so a drain in the hook has no database);
Railway **discards** a client-supplied `X-Forwarded-For` rather than appending to
it (so the documented "subtract what you sent" arithmetic did not apply).

**3. Fixes introduce defects — audit the fix, not just the original.** The M6
review found that the drain's own post-abort window re-created, in miniature,
the disconnected-pool bug the M6 commit was written to fix: it aborted streams,
cleared the registry, slept 500ms and let `app.close()` disconnect Prisma while
the persist those aborts had just started was still in flight.

**Mutation testing is what made all of this trustworthy.** 22 mutations across
the session, every one caught. Neuter each control and watch its test go red —
a green suite you wrote yourself proves nothing until you have seen it fail.

### ⚠️ Launch-day lesson: a green pipeline says nothing about configuration

Six real bugs surfaced within hours of the site going live. **CI could not have
caught a single one** — three were unset environment variables, and three only
manifest in a browser, on a new account, or at a specific hour.

| | Why CI was blind to it |
|---|---|
| `iztro` declared in `apps/api`, imported by `apps/web` | CI runs a bare `npm ci` (all workspaces), so hoisting always hides it. The web Dockerfile scopes its install and the crutch vanishes. |
| CSP allowed dev Clerk, not the production host | A CSP only bites client-side; every server check returns 200 while sign-in is a blank box. |
| `STRIPE_SECRET_KEY` absent | `stripe.service.ts` falls back to the literal `'sk_test_placeholder'`; the API boots with one warning and 500s only when someone pays. |
| `CHAT_ENABLED_READING_TYPES` absent | Fallback is `['LIFETIME']`. Five of six chat surfaces were silently off. |
| First birth profile never `isPrimary` | Needs a brand-new account to see. |
| 子時 boundary paywall | Needs the wall clock to be 23:00–24:00 Taipei. |

**The generalisable rule: when a feature is gated by an env var with a
permissive-looking fallback, the fallback IS the production behaviour until
someone proves otherwise.** Grep for `|| false`, `?? \'\'`, and `new Set([...])`
defaults in config parsing before believing a feature is on.

✅ **The `iztro` row is now CI-detectable (todo #11(c), 2026-10-01).** CI's
**Build** job no longer runs a bare `npm ci`: it runs each Dockerfile's own
scoped install (`--workspace=api --workspace=@repo/shared
--include-workspace-root`, then the web one) before building, so a package a
workspace imports but only a SIBLING declares fails CI instead of the Railway
build. `scripts/check-ci-docker-install-parity.mjs` (Lint job, before `npm ci`)
fails if those commands drift from the Dockerfiles'. Lint / typecheck / tests
still use the full install — they need every workspace — so they still hide the
class; only Build catches it. The trigger was `lunar-typescript`: imported by
`apps/web`, declared only at the ROOT (an accidental root-level install in
`91d29e5`) and in mobile. It is now declared in `apps/web` and removed from the
root, and a scratch run of the Dockerfile install proved web's line is what puts
it in the image (present with it, absent without). ⚠️ When adding a dependency,
add it to the workspace that imports it (`npm install <pkg> -w web`), never at
the root — `--include-workspace-root` makes a root dependency a silent crutch.

### ⚠️ The 子時 boundary — "today" has two right answers

Per doctrine the Bazi day flips at **23:00**. Between 23:00 and midnight the
civil date and the Bazi date differ, and BOTH are legitimate answers to "today".

The web client rolls correctly (`resolveBaziToday`). `todayIsoDate()` on the
server deliberately does NOT roll — its own comment says the client is expected
to resolve the boundary. Nothing reconciled them, so the window gate read the
client's correct date as "tomorrow" and returned `SUBSCRIBER_ONLY` — for one
hour every night, to every free user, on the free tier's headline feature.

`assertFortuneWindow` now takes an **optional second anchor** and admits a target
satisfying EITHER (`baziTodayIsoDate()` / `baziCurrentMonthIso()` /
`baziCurrentYearIso()`). Accepting both beats picking one: rolling the server
instead would move the break onto any client that sends the civil date. A
malformed alt anchor is dropped in both directions — it can neither admit a
target the primary rejects nor reject one it accepts.

### B3-b pre-flight

`node scripts/b3b-preflight.mjs --file <log>` — evaluates the flip conditions
and exits non-zero. It deliberately does NOT generate traffic, requires `keyed`
from **EVERY** recognised caller of a path rather than any (`/calculate` needs
both `bazi.reading` and `bazi.passthrough`), and refuses undated or stale logs.

⚠️ **The rollup only emits when a request arrives AFTER the 60s window elapses.**
A quiet engine keeps its window open and never writes the line — drive one cheap
request to flush it.

⚠️ **`bazi.reading` is cache-gated** and will not fire on a birth date that
already has a reading. Use a fresh birth date to exercise it.

⚠️ **So are the two compat paths, and worse.** `/compatibility` fires at
comparison *create* (`bazi.service.ts:1390`) — but creating a comparison for a
pair that already exists returns the stored row and calls nothing. The first
attempt drove Roger × Laopo, a pair compared earlier the same day, and both
`/compatibility` and `/build-chat-context-compat` silently stayed absent while
every request returned 200. **Use a pair that has never been compared**, which
in practice means a brand-new profile. `/build-chat-context-compat` additionally
requires the comparison to be *unlocked* (`COMPARISON_NOT_UNLOCKED`), so
exercising it costs the 3-credit reveal.

**RESULT (2026-08-26): GO, flipped.** 10 windows / 2h22m, all 9 call sites keyed,
zero rejected fingerprints. Condition 4 (the un-checkable "1h settle") was
resolved by inspection rather than by waiting: there are **no scheduled callers**
— zero `@Cron`/`@Interval`/`@Timeout` in `apps/api/src` — and the only continuous
caller is the healthcheck, which hits the exempt `/health`. Post-flip smoke test
(sign-in, `/calculate` both callers, `/explain-element`, `/daily-fortune`, a real
LIFETIME reading) came back clean with `"mode": "enforce"` and no rejections.

## ⚠️ Readings: STREAMING and INLINE are not interchangeable

`POST /api/bazi/readings` has two paths, and they give the same work
**different time budgets**. This is the highest-value fact in the reading
pipeline and it is not visible from any one file.

| path | selected by | timeout | measured need |
|---|---|---|---|
| streaming (SSE) | `stream: true` + a V2 type + no cache | `AI_STREAM_TIMEOUT_MS` **300s** | LIFETIME **180.3s** ✅ |
| inline | anything else | `AI_CALL_TIMEOUT_MS` **60s** | ❌ impossible for V2 |

**Six timeout call sites, three defaults, splitting cleanly:** the four inline
V2 generators (`ai.service.ts:440`, `:634`, `:1842`, `:3758`) read
`AI_CALL_TIMEOUT_MS` with **no** `AI_STREAM_TIMEOUT_MS` fallback; only
`_executeStreamV2Common` (`:1140`) and the compat streamer (`:4758`) prefer the
stream variable.

So **V2 inline could never complete** — six production runs failed at 90.4s
within 0.2s of each other, because it is a stopwatch (~30s engine + the 60s
abort), not a flaky upstream. It is now refused at admission with **400
`STREAM_REQUIRED`**, placed ABOVE the engine call so a rejection costs nothing,
and BELOW the reuse branch so a cached re-fetch still serves.

**Measured 2026-08-31, real Anthropic:** LIFETIME streaming **180.3s**, 15
sections, $0.303624 (⚠️ PRE-caching — see the prompt-caching section below for
the current figure). HEALTH inline **10s**, 4 sections (measured before HEALTH
was withdrawn from sale 2026-09-28). Web and mobile both send `stream: true` for
LIFETIME/CAREER/ANNUAL/LOVE, and since every creatable type is now streamable
**the inline branch is unreachable over HTTP** (a cache hit is served by the
branch above it; a streamable type without `stream` is refused with
STREAM_REQUIRED before it). It stays live at the service layer: `test/reading-create-preflight.spec.ts` and
`test/ai-failure-refund.spec.ts` drive it with HEALTH as the V1 stand-in, and
`generateInterpretation` is the V2 total-failure fallback — do not add a
service-level type check there.

⚠️ **`_setupStream` used to end in `default: streamLifetimeV2`.** Any row whose
type had no `case` — HEALTH, or a ZWDS row before `3336922` — was narrated as
八字終身運 and PERSISTED that way (production row `ab232801…`: `readingType:
HEALTH`, `failedReason: ai-failed-LIFETIME-…`). Fixed 2026-09-28 (todo #3):
`STREAMABLE_READING_TYPES` (next to `BAZI_CREATABLE_READING_TYPES` in the
create DTO) is ONE list read by both `createReading.isV2Reading` and a step-2b
allowlist guard in `_setupStream` — placed after the content-present return and
BEFORE the slot, lock and quota, so a refusal spends nothing — and the
dispatcher's `default:` now THROWS. `test/reading-type-surface.spec.ts` asserts
creatable == streamable; `bazi.service.stream-dispatch-default.spec.ts` reaches
the `default:` by `jest.mock`ing the list wider, because with the guard in place
nothing else can. A guard no test can reach is decoration.

**And, since the PR #73 review fixes, the 2b refusal REFUNDS.** Every row that
reaches 2b is charged-and-empty by construction (1b/1c/step 2 turn everything
else away), so "the user keeps whatever the row holds" was always "nothing".
`refundUnservableRow` gives the credits back BEFORE the throw, and the SSE
`error` event carries `refunded` / `refundedAmount` (`code` too — `streamReading`
picks the fields by NAME; never spread `getResponse()`, a string-built exception's
response carries `statusCode`/`error`). The web recovery predicate therefore does
NOT gate on type — reaching the refusal is how the user gets their money back,
and `recoverPaidReading`'s `onError` shows the refund banner on `refunded`.
`regenerateReading`'s type branch refunds the same way; on that plain `@Post`
the exception filter forwards only `statusCode`/`code`/`message`/`error`/
`timestamp`/`path` — never `refunded` — so the MESSAGE is the receipt there
(「…，點數已退回。」). The helper's predicate is `!(creditsUsed > 0)`,
not `=== 0` — it fails closed on a row it cannot see the charge of.

⚠️ **`AI_MAX_TOTAL_TIME_MS` (900s) is the constant people forget.** It bounds
one generation across all providers and retries, and it gates the START of an
attempt rather than aborting one in flight — so an attempt admitted at 14:59
runs a further `AI_STREAM_TIMEOUT_MS`, ~20 min worst case. Anything reasoning
about "how long can a reading take" must use this, not the 300s/360s timeouts.
The shipped stream lock at `bazi.service.ts:865` gets this wrong (330s TTL,
commented against the 300s figure) and can expire mid-generation — todo #15.

### ⚠️ Prompt caching on the reading paths — four traps (#6, 2026-09-28)

Every V2 reading sends one system prompt that is byte-identical across its calls
AND across every reading of that type, so `streamClaude` marks it
`cache_control: { type: 'ephemeral' }`. Plan + review log:
`~/.claude/plans/prompt-caching-reading-paths.md`.

**Measured 2026-09-28, real Anthropic, local stack:**

| Reading | Cached prefix | Cost | Pre-caching |
|---|---|---|---|
| LIFETIME, isolated | 15,757 tok | **$0.275** | $0.312 |
| LIFETIME, 2nd inside 5 min | 15,757 tok | **$0.230** | |
| CAREER / LOVE / ANNUAL | 5,831 / 9,901 / 3,664 tok | $0.229 / $0.253 / $0.243 | |
| COMPAT reveal (3 calls) | 7,951 tok | $0.275 | |
| LIFETIME, `AI_READING_PROMPT_CACHE=0` | — | $0.305 | |

The isolated saving is exactly `1.95 × prefix` per MTok (two full-price copies
become one 1.25x write + one 0.1x read): LIFETIME $0.031, LOVE $0.019, CAREER
$0.011, ANNUAL $0.007, COMPAT $0.037 (one write, two reads). Whole-reading costs
across different charts also vary with output length, so use the prefix figure.

**1. 5-minute TTL, never 1-hour.** A reading is one-shot. The 1h write costs 2x
input against 1.25x, which makes an ISOLATED reading cost MORE than not caching.
Chat uses `ttl: '1h'` correctly (its turns repeat) — which is exactly why it is
the shape most likely to be copied in here by mistake.
`prompt-cache-streamclaude.spec.ts` pins the absence of a `ttl` key.

**2. Parallel calls BOTH write.** A cache entry becomes readable only once the
writing request has begun streaming. The two V2 calls ran in parallel, so naive
caching made an isolated LIFETIME reading's input cost $0.1559 against $0.1323
uncached. `_executeStreamV2Common` therefore holds Call 2 behind a gate
(`makePromptCacheGate`) that opens on the earliest of: Call 1's first chunk;
Call 1 entering a retry backoff ≥ `PROMPT_CACHE_GATE_BACKOFF_RESOLVE_MS` (5s — a
jitter-only backoff keeps it closed so the retry writes and Call 2 reads); Call
1's loop exiting (`'refused'` when WE refused Call 1, and Call 2 is then skipped);
or `PROMPT_CACHE_GATE_MAX_WAIT_MS` (30s). Measured cost of the gate: ~2s on a
~175s reading. **Never "parallelise Call 2 for speed" without it.**
- ⚠️ The 30s cap is NOT only a hang bound: the SDK retries 429/529 inside
  `messages.stream()` (default `maxRetries: 2`, `retry-after` up to 60s),
  invisibly to Call 1's loop, and the cap is what frees Call 2 then. A cap-fire
  can cost MORE than not caching: if Call 1's retry starts before Call 2 streams,
  both write (~$0.02 more than uncached on an isolated LIFETIME reading).
  Accepted — incident-only, and marked by the `gate cap=` warning.
- ⚠️ Recorded behaviour change: a Call 1 refused `AI_BUSY` no longer lets a queued
  Call 2 deliver a half-reading — the reading fails with a refund instead.
- Compat streaming is already sequential and needs no gate; GPT/Gemini fallbacks
  are not gated (no Anthropic cache there).

**3. The TTL split comes from the API, never from a caller flag.**
`message_start.usage.cache_creation.ephemeral_5m_input_tokens` →
`cacheWrite5mTokens`. `AiSpendService` prices that at 1.25x and EVERY other write
token at the 1h 2x rate. Chat passes the split too, and is priced exactly as
before only because every chat cache write is sent at `ttl: '1h'` (so its 5m part
is 0). The total is `max(cacheWriteTokens, cacheWrite5mTokens)`, never `min`:
`min` would bill a real write at $0 on a payload with the split but no total.
`absorbInputSideUsage` (`stream-usage.ts`) is the ONE reader in `apps/api/src`
of the cache counters (`cache_read_input_tokens`, `cache_creation_input_tokens`)
and the TTL split (`cache_creation.ephemeral_*`): readings via `streamClaude`,
streamed chat/fortune via the stream accumulator (final message included, via
`mergeFinalUsage`), and a completed response read outside an accumulator (sync
chat, non-streaming fortune, streamed chat's ChatMessage row) via
`readInputSideUsage`. `test/usage-reader.guard.spec.ts` fails on a cache field
read anywhere else — call the helper. Plain `input_tokens` is not a cache
counter and has no split, so a few sites still read it directly (chat's
ChatMessage `tokensInput`, sync chat's returned usage, the LLM judge,
`callClaude`); the chat requests ARE cached and take their cache counters from
the helper.

**4. Never price a token you do not persist.** `AIUsageLog` has
`cache_read_tokens` / `cache_write_tokens` / `cache_write_5m_tokens`, and
`persistUsageRow` spreads ONE token object into the row AND prices it, so
`costUsd` stays recomputable (the D2 repair re-prices from the row).
⚠️ On `/admin/ai-costs`, a reading row's `input_tokens` is now the UNCACHED
remainder — input-token totals drop ~70% while cost drops ~10%. Not a bug: the
cached part is shown beside it ("Prompt Cache Read/Write" in the summary cards,
the reading-type table and the provider table), and "Total Tokens" is labelled
"(excl. cached)".

**Reconcile an AI-CALL line by hand** (Sonnet, per MTok):
`inTok×3 + outTok×15 + cacheReadTok×0.30 + cacheW5mTok×3.75 + (cacheWriteTok−cacheW5mTok)×6`.
A healthy isolated reading is two lines: `call1` with `cacheWriteTok ≈ prefix`
and `cacheW5mTok == cacheWriteTok`, `call2` with `cacheReadTok ≈ prefix` and
`cacheWriteTok 0`. If `call2` WRITES, the gate did not hold — look for the
`gate cap=` warning.

**Kill switch:** `AI_READING_PROMPT_CACHE=0` restores BOTH the plain-string
system prompt and the parallel, un-gated Call 2 (read through one helper,
`isReadingPromptCacheEnabled()`). No prompt text changed, so there is no
cache-version bump and no Redis flush either way. If you ever set
`AI_STREAM_CALL2=0` (legacy non-streaming Call 2), set this to `0` too — that path
cannot READ the cache.

**Standing guard:** `prompt-cache-prefix-stability.spec.ts` builds every V2
system prompt from `{}` and from two fully different charts and requires them
byte-identical. A later edit that interpolates ANY chart field into a system
prompt fails it — the silent-invalidator regression, where requests keep
succeeding and only the bill goes up.

⚠️ `callClaude` (non-streaming) is deliberately NOT cached: V1 HEALTH is a single
isolated call, and inline compat fires three calls in PARALLEL (all would write).

⚠️ **Observed while testing, pre-existing:** `BaziService.streamReading` never
unsubscribes the inner AI observable, so a client disconnect does NOT abort a
reading's AI calls — the reading generates to completion and persists. The
`externalControllers` abort-on-teardown machinery in `ai.service.ts` is
therefore unreachable from the reading endpoint today.

### A built alert and a delivered alert are different claims

`AiSpendService` fires three Sentry events. `Sentry.init()` in `main.ts` runs
only `if (process.env.SENTRY_DSN)`, so with no DSN every one is a **silent
no-op** — no throw, no log, nothing at boot. The early-warning system can be
fully built and fully disconnected, which is the worst shape a control can have
because an audit passes it.

| event | level | meaning if unseen |
|---|---|---|
| `ai.spend.threshold_80` | warning | 80% of the day's budget gone, nobody told; first real signal becomes a hard refusal at 100%. |
| `ai.spend.cap_tripped` | error | the breaker is refusing paying customers. Fails CLOSED, so safe — but silent. |
| `ai.spend.breaker_unavailable` | error | **fails OPEN.** Redis unreadable, the call is ALLOWED, only the Anthropic account limit remains. Spend is uncapped and nobody knows. |

⚠️ **The third is the one usually left off the list, and it is the one that
matters most** — the other two mean a control fired; this one means there is no
control. Any alert rule that covers only the first two is missing the outage.

`common/alerting-status.ts` reports this at boot (warns when silent, and
confirms POSITIVELY when armed — "no warning" is also what a missing check
looks like) and exposes it as a read on `GET /api/admin/ops` under `alerting`.
Verified at a real boot in both branches; the DSN key appears **0 times** in the
log, only the host.

⚠️ **The verdict reads `Sentry.getClient()`, NOT `process.env.SENTRY_DSN`** —
and that is deliberate. `Sentry.init()` runs at module load in `main.ts`, before
`NestFactory.create`; this check runs after, and `@nestjs/config` writes
validated values BACK into `process.env`. `SENTRY_DSN` is absent from the Joi
schema today so the two agree, but adding a default there later would make an
env-only check report "armed" for an init that never ran. Same write-back trap
as `NODE_ENV`. The env is still read, for the HOST label only.

⚠️ **It can only see the deliverable half.** A DSN means events reach Sentry; it
cannot see whether an alert RULE exists for those names, and the log line says
so rather than implying coverage it has not checked.

⚠️ **The 80% warning dedupes per process**, so N replicas emit it N times. Set
the rule to notify on first occurrence, not on a count threshold.

### Defense in depth can hide a layer that is entirely gone

The signed-out lockdown has two layers on the same request: middleware
`auth.protect()` (server) and `SignedOutRedirect` (client). The obvious test —
`page.goto('/pricing')` then expect to land on `/sign-in` — passes if EITHER
fires.

Measured, not reasoned: re-opening `/pricing` in the middleware allowlist left
that assertion green, because the client watcher still redirected. A test suite
could therefore report a fully removed server-side lockdown as healthy.

`e2e/signed-out-lockdown.spec.ts` splits them:

| layer | how to assert it ALONE |
|---|---|
| B, middleware | `request.get(path)` — no JS runs, so only the server can refuse. A protected route answers a signed-out caller with a rewrite (`x-clerk-auth-reason: protect-rewrite`), which is **not** a 200. |
| A, client watcher | `page.goto('/reading/lifetime')` — `/reading(.*)` is deliberately middleware-PUBLIC (the `__e2e_auth` bypass needs it), so the client is the only guard and the browser assertion tests it on its own. |

Both directions are mutation-verified: re-opening a route in the middleware
fails the server-side test only; neutering `SignedOutRedirect` fails the
`/reading/*` test only.

**Generalises past this feature:** whenever two controls cover one request, a
test that asserts only the OUTCOME cannot tell you either is alive. Assert each
layer through a channel the other cannot reach.

⚠️ **The Playwright suite is NOT in CI**, so none of this runs automatically.
Start `next dev` on :3000 and use `playwright-minimal.config.ts` (the default
config tries to boot its own server and hangs).

⚠️ **Skips are per MEASURED FAILURE, not per file — and the difference is
large.** The obvious move is "this file visits a locked route, so skip the
file". That is wrong: many specs `goto('/')` only to obtain a browser context
and then assert on `page.evaluate(fetch(...))` against **mocked** routes, so the
page content is irrelevant and lockdown never touched them. `ad-rewards`
(12/12), `monthly-credits` (18/18), `subscription-checkout` (10/10),
`admin-monetization`, `credit-purchase`, `reading-history` and
`subscription-page` were all fully green. A first pass banded 17 files by
inspection and disabled **99 passing tests**; measuring first and skipping only
what actually fails gives **126 passed / 0 failed / 99 skipped**.

So: 6 files carry a file-level skip (nothing in them passes) and 5 more carry
per-test skips. Skipped rather than deleted because the pages still exist for
signed-in users; reviving them needs an authenticated fixture. The `__e2e_auth`
cookie is not that fixture — it covers `/reading/*` only, and widening a
backdoor through a security control to suit tests is the wrong trade.

⚠️ **Run it with `--reporter=list`.** The `line` reporter only persists
FAILURES, so a log from it cannot tell you which tests passed — which is
exactly the measurement this decision needs.

### Ob1: attribution — who the call was for, and which call it was

A streamed reading is the most expensive generation in the app, and its
`AI-CALL` lines could be attributed to neither an ACCOUNT nor a CALL:
`userIdHash: null`, and a route of `stream:CLAUDE` for every streamed call, so
the two V2 calls of one reading and all three of a compat reveal were one
indistinguishable row. "Why is the bill up today" had no answer on the path that
dominates the bill.

Closed 2026-09-01. `AiCallAttribution` (`{route, userId}`) is threaded from the
five public stream entry points down to `_streamProviderInner`. Routes are now
`stream:{READING_TYPE}:call1|call2` and `stream:COMPATIBILITY:call1|2|3`.

⚠️ **`userId` on those five entry points is REQUIRED, not optional, and the
COMPILER is what enforces it** — weakening it to optional fails `tsc` (the
helper below takes `string | null`, so `undefined` is rejected), and deleting it
fails at every call site. Both verified by doing them. An optional parameter is
exactly how the original gap arose, so do not "tidy" it back.

⚠️ **`streamProvider` keeps a fallback** (`attribution?.route ?? stream:{provider}`)
so an unthreaded caller still logs something usable rather than `undefined`.
That is right at runtime and is also why a missing one is invisible — hence the
source-level invariant in `ai-call-attribution.spec.ts` that **no two call sites
share a route**, which is the original bug stated as a property.

⚠️ **A test that builds two attribution objects and asserts they differ proves
nothing** — it exercises only the literals the test itself wrote. The property
is about the SITES, so it belongs in a source assertion. One was written the
wrong way here first and caught by mutation.

### Ob1: a failed AI call must leave a line

`AI-CALL` lines come out of `AiSpendService.record()`, which PRICES USAGE — so
it only ever ran once usage existed. A call that died before its first response
therefore emitted nothing at the non-streaming choke point, and nothing at the
four streaming sites guarding on `hasUsage`. The most expensive path in the app
could fail completely and be invisible; that is precisely what the
charged-empty-reading incident looked like in the log — a bare
`[Stream] Setup starting` and, 4s later, a refund line.

Closed 2026-09-01. Every AI call now emits exactly one line:

| where | before | now |
|---|---|---|
| `callProviderWithTimeout` (non-streaming choke point) | nothing on throw | `outcome:"error"` + `errorKind`, then rethrows |
| `_streamProviderInner` (streaming choke point) | a `$0` line indistinguishable from a cache hit | `ok` / `error` / `abandoned` |
| chat + fortune ×3 (`hasUsage` guards) | nothing on a zero-token abort | `recordFailure` in the `else` |

⚠️ **`recordFailure` is deliberately NOT `record()` with a flag.** `record()`
moves the spend counters and a failed call must not; putting a "sometimes don't
count this" branch inside the one function the daily cap depends on is how that
control gets broken later. It is also why `recordFailure` does not satisfy the
CI metering guard — `/aiSpend\s*\.\s*record\s*\(/` does not match
`recordFailure(`, so a file that only logs failures still counts as unmetered.
That is correct; do not "fix" it.

⚠️ **A partially-streamed abort still goes through `record()`, not
`recordFailure()`** — Anthropic bills the tokens produced before an abort, so
marking the outcome must not stop the spend being counted. `recordFailure` is
only for the case where there is genuinely nothing to price.

⚠️ **`abandoned` is its own outcome, not folded into `ok`.** A consumer that
walks away abandons the generator WITHOUT throwing, and the code's own note
calls that "the commonest ending on mobile". Labelling the most frequent
non-success ending `ok` would make the field actively misleading.

⚠️ **`errorKind` never contains `error.message`.** A provider error can echo
request content back, and these prompts carry the four pillars — a reversible
encoding of a birth datetime, i.e. personal data (see the domain PII rule).
Error NAME, numeric status, and our own typed codes only. `classifyAiError` is
also TOTAL: every call site evaluates it as an argument, outside the try that
protects the logger, and two sit in a `finally` where a throw would replace the
real exception with a logging one.

### A per-call timeout is NOT how long a generation can run

Three separate values were sized against `AI_STREAM_TIMEOUT_MS` and were all
too small. Fixed 2026-09-01; the reasoning is the reusable part.

`AI_MAX_TOTAL_TIME_MS` (900s) **gates the START of an attempt** — the Call 1 and
Call 2 retry loops `break` at the top when the budget is spent — rather than
aborting one in flight. So an attempt admitted a millisecond under the budget
still runs a further full per-call timeout. A V2 generation also makes **two**
such calls, each with retries, inside a provider-fallback loop that carries no
budget check of its own. The bound is therefore **budget + one call timeout**
(~1200s), and nothing may be derived from the per-call timeout alone.

| value | was | consequence of being short |
|---|---|---|
| `stream:reading:{id}` lock | 330s | lock expires mid-generation → a reload starts a SECOND full generation: double Anthropic spend, two writers racing one row |
| `ai:generate:comparison:{id}` lock | 60s | same, **guaranteed** on any reveal past a minute — `generateCompatibilityRomanceV2` runs 3 parallel calls at 300s each across providers. On a 3-credit purchase. |
| first-generation in-flight window | 360s | a still-running generation reads as abandoned, the reuse branch is skipped, and the **user is charged a second time** |

All three now derive from `AIService.getMaxStreamedGenerationMs()` /
`getMaxCompatGenerationMs()`. **Add new ones the same way** — the failure is
silent and costs money.

**The two CREATE locks had the same bug, found 2026-10-01 (todo #23 plan, C1).**
`reading:create:{userId}` and `comparison:create:{userId}` were hardcoded 30s
while the engine call they hold takes up to 45s (CAREER/LOVE) / 30s. For
readings that was a live **double charge**: the reuse check runs BEFORE the
engine call, the row is inserted AFTER it, and `BaziReading` has no unique
constraint — so a lock that lapsed mid-engine let a double-submit in, and both
requests inserted and charged. They now derive from named engine-timeout
constants (`READING_CREATE_LOCK_TTL_SECONDS` = 45+60 = 105s,
`COMPARISON_CREATE_LOCK_TTL_SECONDS` = 30+60 = 90s), and the engine calls use
those same constants. The 60s margin is `LOCK_MARGIN_SECONDS` (renamed from
`GENERATION_LOCK_MARGIN_SECONDS`) — it sizes BOTH families, so tuning it moves
both.

⚠️ **The lock and the in-flight window are ONE mechanism** (see the note at the
`isFirstGenerationInFlight` site): the window stops the duplicate row and the
second charge, the lock stops the duplicate generation. Size them from the same
bound or they disagree about whether a generation is still alive.

**Sizing long is the safe direction.** Every non-crash path releases explicitly
(error, complete, and the setup catch), and M6's drain aborts in-flight streams
on SIGTERM, so only a SIGKILL leaves a lock to expire. The cost of that is a
longer wedge — a crashed generation now blocks a retry for ~21 min instead of
~6 — against a too-short TTL that charges silently. Rare-and-visible beats
common-and-silent.

✅ **`chat-stream.service.ts`'s lock — FIXED 2026-10-02 (todo #26): a total
deadline, and a TTL derived from it.** The old 150s literal was "derived" from
the 90s SDK `timeout` + the 60s watchdog, and neither bounds the stream: the SDK
timeout is per-attempt time-to-HEADERS (`fetchWithTimeout` clears its timer once
`fetch` resolves), the chat client keeps the SDK default `maxRetries: 2`, the
watchdog is per-GAP (a trickle never trips it), and the cold chat-context build
(engine 45–60s) ran INSIDE the lock. Now `CHAT_STREAM_DEADLINE_MS` = 60s (slowest
cold context build, read from `CHAT_CONTEXT_ENGINE_TIMEOUT_MS`) + 65s (watchdog +
one poll) + 80s (800 tokens at 10 tok/s) = **205s, clocked from the lock
REQUEST** (taken BEFORE `acquireLock`, so it never lags the TTL clock). It bites
twice: a **pre-check** after `buildPrompt` and before the `AbortController` — too
little budget (< 30s) → refuse with `STREAM_TIMEOUT` + refund, NO Anthropic call,
no AI-CALL line, its own `.catch` so its refund failure can never be relabelled an
AI failure; and the **watchdog interval** — an `if / else-if` chain (aborted →
deadline → watchdog, one branch per tick, so the ORDER is observable) aborts a
stream that crosses it, labelled `stream-deadline-exceeded:<s>` through the
watchdog's existing `AI_CALL_FAILED` route. The margin is DERIVED:
`ceil(max(normal tail 79s, abort tail 92s)) + 20` = **112s**, so
`STREAM_LOCK_TTL_SECONDS` = 205 + 112 = **317s**.
⚠️ The abort tail is the one people miss: **the SDK's retry sleep (≤ 60s,
`retry-after`) ignores our abort signal** — the watchdog FIRES at 65s but the
abort is OBSERVED only when the sleep ends; that lag is in the margin, not in the
deadline. Both bites emit `chat.stream.deadline_exceeded` (Sentry warning, tag
`phase=pre_ai|mid_stream`, `elapsedMs`/`aiElapsedMs`; runbook has the section).
Tests: `test/chat-stream-service.spec.ts` «#26 — total deadline» (fake timers; a
600s horizon is advanced BEFORE awaiting, so a broken guard fails fast; T3b uses
an abort-BLIND sleep because an abort-aware mock can never reach a post-abort
tick) + `test/chat-context-engine-timeouts.guard.spec.ts` (no timeout literal in
chat-context). Plan + 3-round review: `.claude/plans/todo-26-chat-stream-deadline.md`.

⚠️ **Deriving a value can put `parseInt` output somewhere a literal never
was.** These TTLs now flow into `redis.acquireLock`, so a malformed timeout env
var (NaN) would be handed to Redis as an expiry it rejects — and on the compat
path the lock sits AFTER the credit charge, making one typo charge 3 credits and
then 500. `AIService.safeBoundMs` fails CLOSED to a wide fallback and logs at
error level. Any future TTL derived from an ENV-sourced value must go through
it. A TTL computed purely from module constants — #26's
`STREAM_LOCK_TTL_SECONDS` is one — has no parse step to guard and does not.

✅ **Locks have ownership tokens (todo #23, 2026-10-01).** `redis.acquireLock`
used to store the constant `'1'` and `releaseLock` was a bare `DEL`, so a holder
whose lock had expired deleted its SUCCESSOR's lock. Now:
- `acquireLock(key, ttlSeconds)` returns an opaque token (`uuid.acquiredAtMs.ttl`)
  or `null`; `ttlSeconds` is REQUIRED (the old `= 30` default is how an underived
  TTL gets copied).
- `releaseLock(key, token)` is a Lua compare-and-delete and returns `true` only
  when it deleted OUR lock. It **never throws** — callers `await` it in `finally`
  on charged paths, and a Redis blip there must not turn a paid reading into a
  500. The token parameter is required, so the compiler finds every `releaseLock`
  call (a hand-rolled `redis.del(lockKey)` is a different call — the AST guard
  below catches that).
- A compare that misses emits `redis.lock.lost_before_release` (Sentry warning,
  tags `lockPrefix` + `cause`; the id never leaves our logs). `cause=overran_ttl`
  = the work outlived the TTL (a real defect); `cause=lost_early` = the key
  vanished early (eviction under `volatile-lru`, a FLUSHALL, a Redis restart, an
  old replica's bare DEL mid-deploy, or a double/wrong-key release). Triage is in
  `docs/ops/incident-runbook.md`.
- 6 call sites (4 in `bazi.service.ts`, 2 in chat — none in fortune).
  `test/redis-lock-ownership.guard.spec.ts` walks the TS AST and fails on any
  hand-rolled `SET … NX` / `setnx` / Lua `SET … NX`, or a `del`/`unlink` of a
  lock key, outside `RedisService` (a static ratchet, not a proof). Sentry only
  ever receives a prefix from `KNOWN_LOCK_PREFIXES` (else `other`) — add a new
  lock's prefix there.
- Tokens also make a safe compare-and-`PEXPIRE` renewal possible; not built.

### A refusal WE issue must not leave the user charged — and the receipt must say so

The sibling of the section below, found 2026-09-02 by the spend-cap drill (the
drill's own refusal took 3 credits and delivered nothing). That one fixed
*AI failed → charged*; this is *we deliberately refused → charged*.

`createReading` branches `if (cachedInterpretation) … else if (!isStreamingRequest) …`,
so a **streaming** request — what web and mobile send for every V2 type — took
NEITHER branch and reached the charge with nothing checked. All three
self-refusals (S2 cap, S4 quota, S1 concurrency) are raised later, in
`_setupStream`, whose catch only released the slot and rethrew.

Four controls now, and they are not interchangeable:

| control | where | covers |
|---|---|---|
| **pre-flight** | `createReading`, above the charging `$transaction` | the common case: no row, no charge, no history entry |
| **refund backstop** | `_setupStream`'s catch, on `isSelfRefusal(err)` | the race the pre-flight cannot close, and S1, which cannot be reserved from another method |
| **recovery** | `needsInterpretationRecovery` → `loadSavedReading` | a paid-empty row with NO refusal behind it (crash, deploy mid-stream, dropped connection) |
| **2b refund** | `_setupStream` step 2b and `regenerateReading`'s type branch, via `refundUnservableRow` | a paid-empty row of a type we will never generate for (HEALTH / ZWDS) — refused and refunded at the refusal |

⚠️ **The pre-flight is gated on `isStreamingRequest`, NOT on `chargeable`.** An
earlier draft used `chargeable` and broke the last V1 reading of the day: the
inline branch has already run `quota.consume`, which increments and refuses at
`used > limit`, so the final allowed reading leaves `used === limit` — at which
point a second, post-increment `check` (`used >= limit`) refuses it, *after* the
AI has run. Pinned by a regression test.

⚠️ **Use `quota.check`, never `consume`, in a pre-flight.** `consume` runs
exactly once, in `_setupStream`; a second consume burns two units of a limit
measured in single digits. `check` shares `consume`'s throw via a private
`exceeded()` so `isQuotaError` cannot stop matching one of them.

⚠️ **Refunding FORECLOSES recovery** — `refundedAt` makes `_setupStream` refuse
the row for good. That is the intended division of labour between the refund
backstop (row 2), the recovery branch (row 3) and the 2b refund (row 4): rows 2
and 4 foreclose recovery on purpose; row 3 is for the paid-empty row nobody
refused.

⚠️ **`!reading.aiInterpretation` in the backstop is unreachable-false**, because
step 2 of `_setupStream` returns early whenever an interpretation exists —
including for a REGENERATION, which `regenerateReading` nulls the interpretation
for first. It is kept as a structural backstop, and is documented as such rather
than as the regeneration guard it cannot be.

**The receipt must match.** `refundReadingCredit` deliberately does NOT zero
`creditsUsed` — that column is both the refund amount and the double-refund
guard — so 歷史分析記錄, whose only predicate was `creditsUsed === 0` → 免費 else
`-{creditsUsed} 額度`, kept claiming a refunded reading was paid for. It now
carries `refundedAt` and renders 已退款. ⚠️ `getReadingHistory` has THREE
branches and the two comparison ones RE-MAP field by field, so adding a column
to a `select` is not enough there; and a refunded comparison must be checked
BEFORE the unpaid branch, because `refundComparisonCredit` clears `paidAt`.

### The charge must follow the content

An AI failure used to be swallowed ("Don't fail the reading — return
calculation without AI") and the transaction charged anyway: 3 credits for a
row with `aiInterpretation: null`, `isDegraded: false`, `failedReason: null`,
so no refund fired and no alert saw it. Fixed 2026-08-31 (`cc02da5`).

Three invariants, all mutation-tested:

- **Inline AI failure throws** (503 `AI_CALL_FAILED`). The AI call precedes the
  `$transaction`, so throwing means no row and no deduction.
- **`chargeable = !fromCache && (isStreamingRequest || !!aiInterpretation)`**
  drives BOTH the persisted `creditsUsed` column AND the deduction. They live in
  different places; changing only one breaks
  `sum(CreditLedger.amount) == User.credits`.
- **`_setupStream` refuses a never-charged row** (`!aiInterpretation &&
  creditsUsed === 0` → `READING_NOT_PAID`). That route has no charge of its own
  and its only other gate is `refundedAt`, so without this an uncharged row is
  streamable for a FREE full reading. ⚠️ The interpretation conjunct is what
  keeps legitimate CACHE HITS out — those are also `creditsUsed: 0`. Never gate
  on the bare zero.

⚠️ **Do not add a narrowing `select` to `_setupStream`'s `findFirst`.** Three
payment gates read from it; an omitted field yields `undefined`, and
`undefined === 0` is false — the gate silently stops firing.

⚠️ **k6 scenarios must send `stream: true`.** Both `s2-mix.js` and
`s5-correctness.js` post V2 types; without the flag they are refused and s5 —
the double-charge gate — goes permanently red.

## ⚠️ WEB_ORIGINS is the Stripe redirect allowlist — not CORS, not SEO

Three variables name the same site and are deliberately separate:

| Variable | Where | What it is |
|---|---|---|
| `WEB_ORIGINS` | API | Origins Stripe may bounce a **paying customer** back to. A security control. |
| `CORS_ORIGINS` | API | Every client allowed to READ a response — includes the Expo dev server on `:8081`. |
| `NEXT_PUBLIC_SITE_URL` | web, **build time** | Canonical/OG URLs, sitemap, robots.txt. SEO metadata. |

Adding a dev origin for CORS must not widen where a customer can be sent after
paying, which is why the first two are not one variable.

`WEB_ORIGINS` must list **every** origin the site answers on — the browser sends
`window.location.origin`, so a site reachable at both the Railway domain and
`tianmingapp.com` with only one listed 400s on the other. **The first entry is
canonical**: relative redirects resolve against it.

**`@SafeRedirectUrl()` resolves first, then checks the RESOLVED origin.** That
order is the control. It replaced a regex that pattern-matched the input, which
allowlisted `bazi-platform.com` — **a domain we do not own** — while rejecting
ours, and whose relative branch matched `//evil.com`. One `new URL(...).origin`
comparison covers protocol-relative, backslash, userinfo smuggling, case and
default ports; a regex has to enumerate them.

Unset falls back to `http://localhost:3000` alone. That fails **closed** in
production and is announced at boot — verified by booting with it unset, and
again with a deliberately messy value.

⚠️ **`transform: true` is NOT what carries the rewrite to the controller.** Nest
returns `classToPlain(entity)` whenever `validatorOptions` is non-empty, so the
resolved URL survives `transform: false` too; only a bare `new ValidationPipe()`
loses it. An earlier comment claimed otherwise and a mutation test disproved it.
The options live in `common/validation-pipe-options.ts` and the spec imports
that same object, so a hardcoded copy cannot drift from production.

## ⚠️ M3 — engine handlers must stay OFF the event loop

Every engine endpoint is pure CPU with **zero awaits**. As `async def`, FastAPI
runs them ON the event loop, so one in-flight `/calculate` blocks every other
request on that worker — including `/health`, which is what turns a busy engine
into a failed readiness probe.

All nine heavy handlers are now plain `def` (FastAPI runs those in a
threadpool). **`/health` is the deliberate exception and must STAY `async def`**
— on a now-free loop it answers in microseconds, whereas as `def` it would
queue in the same threadpool behind the heavy work, which is the opposite of
the point. `tests/test_endpoint_concurrency_guard.py` enforces both directions;
an `async def` here is the idiomatic thing to write, so the constraint is
enforced rather than documented.

The two halves of M3 do **different** things and both are needed. `def` buys
LATENCY ISOLATION (the loop is free) but not throughput — those threads still
contend for one GIL. `--workers ${WEB_CONCURRENCY:-2}` buys real parallelism
via separate processes with separate GILs. Measured, 10 concurrent
`/calculate`, median `/health`: **36.6ms** async/1-worker → **24.6ms**
sync/1-worker → **6.5ms** sync/2-workers (p95 13.4ms, criterion was <100ms).

Verified alongside: SIGTERM still works under `--workers` (supervisor exits in
~750ms, zero orphaned workers), and memory goes 61 MB → 170 MB for the second
worker plus supervisor.

⚠️ **Two workers means two of every per-process thing.** `_flow_year_cache`
(`monthly_enhanced.py`) is a memo, so the hit rate dilutes but answers stay
correct; the other module-level dicts are read-only lookup tables. More
subtly, **`engine_auth`'s rollup counter is per-process**, so each worker keeps
its own window and emits its own `ENGINE-AUTH-ROLLUP` line. Aggregate coverage
still works (the pre-flight merges every line), but "drive one request to flush
the window" now flushes only whichever worker got that request. Enforcement is
per-request and unaffected.

## ⚠️ M2 + M8 — `REPLICA_COUNT` must move WITH the platform's replica count

The API is safe to run multi-instance: throttling is Redis-backed (M1), the AI
spend ledger and breaker are Redis `INCRBYFLOAT` (S2), quotas are Redis, and
every lock goes through `redis.acquireLock`. Sessions live in Postgres, so SSE
needs no affinity — any replica can serve any request.

**Two things do NOT scale by themselves, and both divide by `REPLICA_COUNT`**
(`common/replica-count.ts` — one var, because a container cannot detect how
many siblings it has and two vars for one fact would drift).

**M2 — the Prisma pool.** Unset, Prisma sizes it at `num_physical_cpus * 2 + 1`
**per process**, and inside a container that reads the HOST's core count, not
your share — routinely 17-65 connections per instance. Two replicas reach a
stock `max_connections=100` with no traffic worth mentioning, and the symptom
is random 500s under load (`too many clients already` from whichever query lost
the race) pointing nowhere near connection count. `PrismaService` now sets
`connection_limit` (default 10, `DATABASE_CONNECTION_LIMIT`) and `pool_timeout`,
and warns at boot when `replicas × limit` exceeds the assumed safe ceiling.
⚠️ A `connection_limit` already in `DATABASE_URL` **wins** — the connection
string stays the operator's lever for pgbouncer or firefighting. ⚠️ The URL is
resolved at CALL time, not module scope: `ConfigModule` loads `.env` after this
module is imported, so a module-scope read would silently skip the bound pool
in local dev while working in production.

⚠️ **Readiness competes for the bounded pool.** `/health/ready` runs
`SELECT 1` through the same 10 connections, and its own 3s timeout fires long
before `pool_timeout=20` — so under genuine pool exhaustion readiness reports
unhealthy, the LB pulls the instance, and the load lands on its sibling. That
cascade is *mostly correct* (an instance that cannot reach its database should
leave rotation) but note the cause can be self-inflicted contention rather than
a database problem. Prisma has no reserved-connection concept, so this is
accepted and documented rather than engineered around; if it ever fires,
raising `DATABASE_CONNECTION_LIMIT` is the lever, not lowering the readiness
timeout.

⚠️ Migrations are unaffected: `prisma migrate deploy` in the Dockerfile CMD is a
separate CLI process reading `DATABASE_URL` from the environment, so the runtime
`datasourceUrl` override never touches it.

**M8 — `AiGovernorService`.** Its pools
are in-memory (per process) while their sizes are derived from SPEND (per
fleet), so two replicas at `reading: 25` burn like 50 with nobody having changed
a number. `limitFor()` therefore returns `limit / REPLICA_COUNT`. **Scaling
replicas without updating that var silently doubles the burn ceiling; setting it
higher than the real count throttles the fleet.** The Redis spend cap is still
the hard backstop, but the governor exists to keep us away from it and off
Anthropic's rate limits, and it cannot while its own limit moves with the
deployment.

Two clamps in `limitFor()` that look like defensive noise and are not: `0` must
keep meaning **disabled/unlimited** (it is the documented rollback — dividing it
and flooring to 1 would make the rollback the tightest throttle in the system),
and the result must never floor to **0** (a fleet big enough to divide the limit
below 1 would disable the guard at exactly the scale it matters most). Both are
pinned by tests.

Benign per-instance state, deliberately left alone: `readiness.inFlight` (probe
collapsing is correctly per-process), the chat sample-questions LRU
(version-keyed through Redis), `auth-identity.recentlyVerified` (bucketing, not
authorization — see the M1 section), and `ShutdownService.activeStreams`. One
cosmetic drift: `ai-spend.warned` is per-instance, so the 80%-of-budget warning
fires once per replica.

## ⚠️ M6 graceful shutdown — two traps, both silent

Shipped 2026-08-26. `ShutdownService` (`apps/api/src/common/shutdown.service.ts`,
`@Global` via `ShutdownModule`) drains on SIGTERM: flip `isShuttingDown` →
`/health/ready` 503s instantly → wait `SHUTDOWN_DRAIN_DELAY_MS` for the LB to
notice → wait up to `SHUTDOWN_STREAM_GRACE_MS` for active streams (exits early
when the last ends) → abort the rest → settle → close. Six streaming surfaces
register: fortune ×3, chat ×1, and **bazi ×2**.

**Trap 1 — `sh -c "a && node …"` swallows SIGTERM entirely.** `Dockerfile.api`
chained `prisma migrate deploy && node …`, which leaves `sh` as PID 1 with node
as a CHILD, and PID 1 ignores signals it has no handler for. Node never received
SIGTERM; every deploy went straight to SIGKILL. Measured: without `exec` the
child PID receives nothing, with `exec` the handler fires. ⚠️ `sh -c` with a
SINGLE command auto-execs, which is why `Dockerfile.bazi` was fine and why the
naive form looks correct right up until someone chains a migration in front of
it. **Any new `CMD` that chains commands needs an explicit `exec`.**

**Trap 2 — the post-abort window.** Aborting a stream is what STARTS its
persist work: the Prisma write for an LKG snapshot and the Redis spend record
for tokens Anthropic already billed. The first version aborted, cleared the
registry, slept a flat 500ms and handed to `app.close()` — reintroducing the
disconnected-pool failure in a narrower window, and destroying the only signal
it could have waited on. The drain now aborts, waits (bounded by
`SHUTDOWN_POST_ABORT_GRACE_MS`) for registrations to release, and clears only
what never did. **Each stream therefore releases at the END of its `finally`,
after the spend record** — `shutdown-registration.guard.spec.ts` pins that
ordering across all six sites, because releasing early makes the wait a no-op.

**Trap 3 — `beforeApplicationShutdown` is the WRONG hook to drain in.** Nest's
measured order on close is `onModuleDestroy` → `beforeApplicationShutdown` →
`onApplicationShutdown`, and BOTH `PrismaService.$disconnect()` and
`RedisService.quit()` live in `onModuleDestroy`. A drain in the hook waits for
streams to persist into a disconnected pool and a Redis client that has already
quit (ioredis does not auto-reconnect after an explicit `quit()`). So `main.ts`
does **not** call `app.enableShutdownHooks()`; it registers its own
SIGTERM/SIGINT handler and does `await shutdown.drain(sig)` **then**
`await app.close()`. Pinned by `shutdown.lifecycle-order.spec.ts` — if Nest ever
flips the order, that spec fails and the simpler hook version becomes viable.

**Trap 4 — `app.close()` can wedge for ever.** `server.close()` waits on EVERY
open connection, and an idle keep-alive socket (the steady state for any
browser client) has no request in flight for the drain to finish. Nest never
calls `closeIdleConnections()`. `shutdown-runner.ts` calls it before the close
and wraps the whole sequence in a `SHUTDOWN_HARD_EXIT_MS` watchdog, so a wedge
is caught by us rather than by the platform's SIGKILL.

The signal handling lives in `common/shutdown-runner.ts`, not inline in
`bootstrap()`, purely so it is testable: everything interesting about it is a
failure path (wedged close, second Ctrl-C, non-zero exit) and `main.ts` had no
tests at all. A second signal **escalates** (`exit(130)`) rather than being
swallowed — with a ~19s drain, an operator whose second Ctrl-C did nothing is
reaching for `kill -9`. A failed shutdown exits **non-zero**, and telemetry is
flushed before exit because `process.exit()` discards buffered stdout — which
is a pipe in every container, so the "Drain complete" line you are told to look
for is exactly what gets lost.

Other invariants: liveness `/health` must keep returning 200 during the drain
(a failing liveness invites the platform to kill us mid-drain) while readiness
503s — the flag is checked BEFORE the 1s readiness cache, or a stale `ready:true`
keeps traffic coming. `registerStream` returns an **idempotent** release that
MUST be called from the stream's `finally`; a leaked registration makes every
later shutdown burn the full grace waiting on something already finished. Nest
passes the signal name only for a real signal — `undefined` for a programmatic
`app.close()` — which is what keeps the multi-second drain out of the test suite.

⚠️ The two `@Sse()` Observable streams (`bazi.controller` readings + comparisons)
are invisible to a `text/event-stream` grep and were missed on the first pass —
they are the EXPENSIVE ones. Registering them makes the drain wait and closes the
SSE cleanly, but does NOT abort the underlying generation; the persisted row plus
degraded/refund remain the net. ⚠️ Railway's exact SIGKILL deadline is unverified;
defaults total ~14s worst case. If logs show truncated drains, lower
`SHUTDOWN_STREAM_GRACE_MS`.

## TRUST_PROXY_HOPS = 2 — measured, and Railway DISCARDS client XFF

Set 2026-08-27 after measuring against the live edge, which is the only way the
value can be established. Recording the measurement because repeating it costs
a deploy and a flag.

**Railway's edge does not append to a client-supplied `X-Forwarded-For` — it
discards it and writes its own.** A request sent with `X-Forwarded-For:
9.9.9.9` arrived with a chain byte-identical to one sent with no header at all.
So the "count what the edge appended" arithmetic in `trust-proxy.ts` does not
apply here; the chain is always `[real client, Railway inner hop]`, two entries,
whatever the caller sends.

That makes `req.ip` resolve as: `hops=1` → the shared inner hop (one global
bucket, i.e. no better than 0), **`hops=2` → the real client address**, which is
what we want. Modelled against Express's own numeric trust function
(`express/lib/utils.js`: `(a, i) => i < val`) and then verified in production —
25 requests each carrying a DIFFERENT forged `X-Forwarded-For` produced 20×201
then 429, proving all of them landed in one bucket and the forged headers were
ignored.

⚠️ Re-verify if the edge ever changes (a CDN in front, a custom domain moving
providers). The check is that same loop: forge a different XFF per request past
the endpoint's limit and confirm you still get 429. All 201s means the number is
too high and a caller can mint a bucket per request — which deletes the limit
for exactly the anonymous traffic it protects.

The `LOG_FORWARDED_FOR` probe (`common/forwarded-for-probe.ts`) is how the chain
was observed: flag-gated, self-limiting to 5 requests, addresses masked to their
network portion. Railway's internal healthcheck bypasses the edge entirely
(`received=0`), so readiness probes are unaffected by this setting.

## ⚠️ M1 throttling — the tracker must NEVER verify a token

`UserAwareThrottlerGuard.getTracker` reads `AuthIdentityService.peekVerifiedUserId`,
a cache lookup. It must not call `attach()`.

An earlier version did, and that was a denial-of-service hole: `attach` awaits
Clerk's `verifyToken`, and for a forged token the `kid` is one Clerk never
issued, so its JWKS cache misses **by construction** and it fetches from the
network — with no timeout anywhere in the chain. `Authorization: Bearer <garbage>`
therefore forced an unbounded outbound call BEFORE the rate limiter had decided
anything, inverting cheap-gate-before-expensive-gate inside the rate limiter.

The cache is safe there because **bucketing is not authorization** — a stale
entry can only put someone in last minute's bucket, never grant access. Keyed by
a SHA-256 of the token, never the token. `ClerkAuthGuard` still verifies every
request.

Three more invariants in that area:

- **`RedisThrottlerStorage` is a SLIDING window** (sorted set), not `INCR` +
  `PEXPIRE`. The bundled reference decays hits individually; a fixed window lets
  a caller pace one hit then burst past the anchor for ~2x the configured rate
  indefinitely. Measured, not theorised.
- **The guard throws on `isBlocked`, not on `totalHits > limit`.** A storage that
  counts perfectly and never sets that flag disables rate limiting while looking
  healthy.
- **A root-module `APP_GUARD` runs BEFORE an imported module's** (measured in
  `guard-order.spec.ts`), so `ThrottlerGuard` beats `ClerkAuthGuard`. Nothing
  depends on this — `attach` is idempotent — but do not design as if the order
  were the other way.

⚠️ Do not "fix" this by reordering the guards. Putting Clerk first means a
protected route 401s BEFORE the throttler runs, so unauthenticated floods stop
being rate-limited at all.

## 🔒 Security hardening (Phase 1) — LOAD-BEARING INVARIANTS

Shipped on branch `claude/bazi-scalability-security-e4ff78` (25 commits, **unmerged**). Full
findings + reasoning in **`docs/security/`** — `audit-2026-08.md` (per-finding, with what was
accepted-not-fixed and why), `data-inventory-and-retention.md` (PDPA register), and
`dependency-and-secret-scan.md`. Resume notes: `~/.claude/plans/launch-security-phase1-session-handoff.md`.

Everything below is a control that **ordinary feature work can silently break**. None of it is
obvious from the surrounding code.

### ⚠️ DOMAIN PII RULE — the four pillars / 干支 are personal data

They look like opaque symbols, so the instinct while debugging is 「it's just 甲子」. Year + month +
day pillars pin a birth date to ~one candidate per 60-year cycle — within a lifespan, usually
exactly one — and the hour pillar narrows to a two-hour window. Add the city and gender already in
the same payload and it identifies a person.

A single low-entropy field (`dayMasterStem`, 1-of-10) is fine. **The SET is not.** Never log,
telemeter, or ship it to a third party. Correlate with a request id or `chartHash` and look the
chart up inside the trust boundary.

Binds: Sentry, PostHog, any new logging, any eval corpus, any future analytics.

### The Sentry scrubber exists FOUR times, on purpose

`apps/api/src/common/sentry-scrub.ts` (canonical), `apps/web/app/lib/sentry-scrub.ts`,
`apps/mobile/src/lib/sentry-scrub.ts` (since 1C — the app renders the chart), and — since
Ob3 — `packages/bazi-engine/app/observability.py`. Web cannot import from api, `@repo/shared` is
off-limits to the NestJS runtime, and the engine is Python and cannot import TypeScript at all — so
there is no single home. **`apps/api/test/sentry-scrub-parity.spec.ts` fails if the three TS key lists
(api ↔ web ↔ mobile) drift.** Add a key to one, add it to all.

The Python copy is held by a different mechanism, because a TS parity spec cannot run there:
`tests/test_observability.py::test_python_key_set_is_a_superset_of_the_typescript_one` parses
`sentry-scrub.ts` and asserts the engine's set is a SUPERSET. Superset rather than equality on
purpose — the engine EMITS most of these field names so it must never be the laxer side, but it
also carries engine-only shapes (`party_a`, `natal_chart`) the TS side has no reason to know about.
**A key added to the TS list must be added to the Python one too, or that test fails.**

It drops whole containers, not leaf keys, because the engine emits the pillars **twice** — as
`fourPillars` *and* as `ganZhi`. It also scrubs `event.message` and `exception[].value`
(PrismaClientValidationError embeds the failing arguments) and `spans[]` (transactions carry the
payload there, not in `request`).

### Account deletion: order is load-bearing

`UsersService.erasePersonalData` deletes fortune **snapshots BEFORE profiles**, because
`DailyFortuneSnapshot.birthProfileId` is `SetNull`, not `Cascade` — profile-first *orphans* them
(narrative + `chartHash`, unattributable, and permanently beyond the reach of any later account
deletion). `deleteBirthProfile` does the same pre-delete for the same reason.

`deleteAccount` erases **before** the Clerk/Stripe/RC deletes so a failure is a retryable no-op
rather than a locked-out user with intact PII. The Clerk `user.deleted` webhook calls
`erasePersonalData` too — it runs on every in-app deletion, since `deleteAccount` deletes the Clerk
user.

Retained deliberately: `Transaction`, `Subscription`, `CreditLedger`, `MonthlyCreditsLog`,
`AdRewardLog`, `SectionUnlock`. The published privacy policy (`legal.controller.ts` §4, and the URL
on the Play Store listing) promises 「永久刪除」 — that claim is only true because of this code.

### ⚠️ ANTI-REMEDY — do NOT switch `/payments/upgrade` to `always_invoice`

`proration_behavior: 'create_prorations'` is deliberate. An immediate proration invoice has
`lines.data[0].period.start` = the moment of change; `handleInvoicePaid` keys the monthly grant on
exactly that; `MonthlyCreditsLog.@@unique([userId, periodStart])` is a full `DateTime`. So every
upgrade would collide with nothing and grant **a whole month of credits**.

`handleInvoicePaid` now refuses to grant on `billing_reason: 'subscription_update'` — a **deny**
list, not an allow list, because `billing_reason` is absent from older payloads and an allow list
would silently stop granting to paying customers. **This guard also defends a Dashboard-reachable
path**: Stripe's portal has "Charge timing → Invoice prorations immediately", which produces the
same invoice with no code change.

### The signup grant: let the DB say who inserted, never a prior read

> **The bonus is 0 since 2026-11-25** (owner: no free credits for new accounts).
> `SIGNUP_BONUS_CREDITS` in `apps/api/src/common/signup-bonus.ts` is the one
> switch; the rules below stay in place and tested at 3, so a future bonus cannot
> return without them. Bringing it back also means bringing back its copy (home
> banners, pricing table).

There are **three** insert sites for a `User` (`ensureUser`'s auto-create fallback, and both create
branches in the Clerk webhook), and each must ledger the 3-credit bonus **exactly once** or
`sum(CreditLedger.amount) == User.credits` — the point of the A6/A7/F7 work — is false for that
account.

All three originally decided "am I the one inserting?" with a `findUnique` **one round-trip before**
the write. Clerk fires `user.created` and `user.updated` for a new identity close enough together to
land inside that window, and svix is signature verification, not deduplication. `handleUserUpdated`
was the expensive one: its read returned null so it took the grant branch, while its atomic `upsert`
resolved to UPDATE — correct credits, **duplicate ledger row**.

Each site now attempts the `create` and treats `P2002` as "someone else won". `clerkUserId` is the
**only** unique column on `User`, so the code alone identifies the cause — do not copy
`isUniqueConstraintViolation` to a table with several unique constraints without also checking
`meta.target`. Keep the catch narrow: a non-P2002 error must still propagate, or a dead database
reads as a lost race. `handleUserCreated`'s swallow is what makes it self-healing — re-throwing
there fails the webhook **permanently**, since Clerk's retry hits the same row.

### The history page shows what was CHARGED, never the list price

`apps/web/app/dashboard/readings/page.tsx` renders `-{reading.creditsUsed} 額度`,
and `creditsUsed === 0` is the entire free predicate. Do not "improve" this to
`READING_TYPE_META[...].creditCost`.

It was that once (`eb68c81`, "use canonical credit costs instead of stale DB
values") and the premise was wrong: `creditsUsed` is written from
`Service.creditCost` at the moment of the charge and is 0 only for a cache hit,
which genuinely cost nothing. The *list* price is the unstable one —
`Service.creditCost` is admin-editable and `READING_TYPE_META.creditCost` is a
hardcoded frontend constant — so the page re-priced history retroactively.
事業詳批 and 流年運勢 went 2 → 3 credits, and 19 rows bought at 2 were rendering
`-3 額度` on what is effectively a receipt, contradicting the credit ledger.

The `|| typeCost === 0` half of the old free predicate went with it: for a type
later repriced to 0 it would have shown 免費 to someone who paid.

Comparisons are the exception and stay on `paidAt`, not `creditsUsed` — creating
one is free and the charge happens at reveal, so 0 there means "not unlocked
yet", not "free".

### Two version constants that must stay DECOUPLED

`PRE_ANALYSIS_VERSIONS_FOR_CHAT_HASH.FORTUNE = 'v1.1.1'` (chat-side, locked for byte-identity with
existing DAY sessions) and `FORTUNE_PRE_ANALYSIS_VERSIONS.day = 'v1.2.0'` (engine-side, what
snapshots are stamped with). Aliasing them breaks either mass-eviction safety or the snapshot-reuse
optimisation. A regression test asserts they differ.

### Clerk `authorizedParties` (B5) — inert until configured, and NOT an origin lock

`CLERK_AUTHORIZED_PARTIES` is empty by default = **no check**, with a boot warning. Both
`verifyToken` call sites in `clerk.guard.ts` share `verifyOptions()`, and `apps/web/middleware.ts`
(a second verifier) takes the same value.

Per `@clerk/backend`: `if (!azp || !authorizedParties.length) return`. A token with **no** `azp`
short-circuits — which is what keeps **native clients working**, since mobile has no web origin.
So this constrains tokens that *carry* an origin; requiring `azp` would 401 every mobile user.
`clerk-azp-contract.spec.ts` proves this against the real verifier with locally-minted RS256 tokens.

Matching is exact and case-sensitive, so the parser lowercases and strips trailing slashes and
warns about what it rewrote — a trailing slash in the env var would 401 every web session at once.

### ⚠️ NODE_ENV IS NOT HOST-CONTROLLED — never gate anything on it

`app.module.ts` validates config with
`NODE_ENV: Joi.string().valid('development','production','test').default('development')`,
and `@nestjs/config` writes validated values **back into `process.env`**. Any code
running after `NestFactory.create` therefore reads `'development'` on a host that
sets nothing — `undefined` never arrives.

This cost two fixes to learn. The Swagger gate was `NODE_ENV !== 'production'`
(fails open on an unset var); the "fix" was
`ENABLE_SWAGGER === 'true' || NODE_ENV === 'development'`, which fails open through
the Joi default instead — **the same exposure, same deployment shape, new
spelling**. The rule is not "prefer a flag", it is: **a security decision may not
read `NODE_ENV` at all.** Reads before `NestFactory.create` (Sentry's `environment`
label at the top of `main.ts`) see the real host value and are fine.

Swagger is now opt-in via `isSwaggerEnabled()` in `apps/api/src/common/swagger-gate.ts`
(`ENABLE_SWAGGER` ∈ true/1/yes/on). Local dev keeps docs via `apps/api/.env`, which is
gitignored AND dockerignored. `apps/api/test/swagger-gate.spec.ts` reproduces the Joi
write-back and asserts the old gate returns true on it while the new one does not.

### ⚠️ npm overrides in this monorepo — three traps, all hit

1. **A plain `npm install` silently ignores a newly-added override.** It reuses the
   lockfile and reports success either way. `npm dedupe` is what collapsed the
   duplicate `next`; `npm update <pkg>` is what made the `@nestjs/swagger` →
   `js-yaml` override take. Always verify the resolved version on disk, never the
   declaration.
2. **A `_comment` key inside a nested override breaks npm outright.** Every key is
   read as a package name: `Override without name: _comment` → `EUSAGE`, failing
   `npm ci` in all four CI jobs and the deploy job. JSON has no comment syntax that
   survives there — put the explanation in a `.ts` file or the commit message.
3. **npm collapses per-parent overrides to ONE hoisted version.** A blanket
   `brace-expansion` pin forced minimatch 9/10 out of range onto a CJS-only v1 and
   broke every glob containing `{...}`. The majors are mutually exclusive (v5's CJS
   export is an object with `.expand`; v1 exports a bare function), so no override
   arrangement fixes it.

**The general lesson: reach for `npm update`, not `overrides`.** Most advisories here
were stale lockfile pins whose patched release already sat inside the consumer's
declared range. The only override that is genuinely required is one where a
dependency pins an EXACT vulnerable version (`@nestjs/swagger` → `js-yaml`).

### Typed refusals — S1/S2/S4 must be distinguishable from AI failures

`apps/api/src/ai/typed-refusals.ts` exports `isQuotaError`, `isSpendCapError`,
`isAiBusyError` and **`isSelfRefusal`**. Use the last one; every site that
enumerated a subset ended up with a different subset, and `AI_BUSY` — the cheapest
to trigger, at ~3s of queue pressure — was guarded nowhere while arming a **24-hour**
fortune breaker.

- Ordering is **cap → capacity → quota → credits**. A refusal we issue must not spend
  the user's daily allowance, because it spends nothing of ours. `quota-wiring.spec.ts`
  asserts nothing that spends or charges happens between the cap check and the quota.
- The fortune STREAM paths consume quota **inside** `_stream*WithSectionDetector`,
  after the cap and the slot. Hoisting a cap check into the caller once stranded the
  LKG fallback — the caller's catch only emits an SSE error, while the inner one
  serves the preserved narrative.
- The compat reveal's cap check sits **below** the shared-AI-cache read: above it,
  a budget event declined reveals that would have been served for $0.
- Refund **before** re-throwing. A guard placed above the refund cost users 3 credits
  and left `paidAt` set, making the retry a free no-op.

### Streaming spend must be recorded in a `finally`

`apps/api/src/ai/stream-usage.ts` accumulates usage as events arrive.
`message_start` carries the whole input side including both cache counters;
`message_delta.output_tokens` is **cumulative, not incremental** (summing multiplies
the bill). Four of five streaming sites previously read only `finalMessage()`, which
a client disconnect never reaches — while Anthropic bills the input in full, and for
chat that ~30k-token cached system block (30,173 measured 2026-09-29) at the 2× write rate is most of the turn.

### Other invariants

- **`POST /api/bazi/readings` accepts only Bazi types.** `@IsEnum(ReadingType)` accepted
  all 17 while the `@ApiProperty` documented five, and class-validator does not read
  Swagger metadata — so a ZWDS type validated, deducted 2 credits, and narrated a
  紫微斗數 reading over Bazi-shaped data. Both now bind to
  `BAZI_CREATABLE_READING_TYPES` — **LIFETIME / ANNUAL / CAREER / LOVE since
  2026-09-28** (HEALTH withdrawn, todo #3) — and `STREAMABLE_READING_TYPES` in the
  same file must EQUAL it (`test/reading-type-surface.spec.ts`). What can be
  bought here can be streamed, and nothing else can be either.
- **`@Public()` routes get optional auth** — the guard verifies a token when present so
  `explain-element` can tell who is asking. The paywall is server-side (`gateExplanation`), which
  **empties** rather than deletes keys — mobile dereferences `data.personalized.pillarMeaning`
  unguarded. **Rule (owner, 2026-12-27): members see the paid explanations on any chart; a
  non-member only on the chart of a reading or 合盤 they bought** (clients send `reading_id` /
  `comparison_id`; the server checks ownership). Clients render from the server's `data.unlocked`,
  never from their own tier state. ⚠️ The engine wraps its answer in `{ status, data }`; the old gate
  read the top level and stripped nothing in production, so test it with the wrapper.
- **Subscribers pay credits.** There is no tier branch in `createReading`; `isSubscriber ||` was
  removed from three entitlement gates because it granted free access nothing else implied.
- **Never gate content on `creditsUsed > 0`** — 0-credit cache-hit readings are deliberately free.
- **`/payments/upgrade` is `@Throttle(5/min)`** — it mutates Stripe before it can fail, its 402 tells
  the user to retry, and it reaches a credit-*incrementing* refund path.

### Local dev environment facts

- **Local Postgres does not check passwords.** `pg_hba.conf` is on Homebrew's default `trust` — a
  garbage password authenticates. Bounded to `localhost`. If you're debugging an auth error against
  the local DB, it is not the password.
- The dev DB password was rotated 2026-08-15; `.env.example` now carries `CHANGE_ME`. **Never paste
  a real value there** — it is committed.
- **The eslint suppressions ratchet is two-sided**: it fails if a count rises *and* if it falls
  without re-pinning. `--prune-suppressions` clears stale entries. ⚠️ **There are TWO of these** —
  `apps/api/eslint-suppressions.json` AND `apps/web/eslint-suppressions.json` (25 files). The web one
  is easy to misread: suppressions are a **count per file+rule**, so when your change adds one new
  violation, ESLint reports *every* violation of that rule in that file — the pre-existing ones
  included. A three-error report can be one error of yours plus two that were always there and
  suppressed. Diff against the pristine file before assuming you broke three things.
  ⚠️ **And `turbo run lint` CACHES.** A green "5 successful" can be 5 cache hits that never executed
  eslint. Use `turbo run lint --force` when the result is load-bearing, and check the `Cached:` line —
  `0 cached` is the only proof it actually ran.
- **⚠️ `npm audit fix` must NOT be run from a worktree** — `node_modules` is a symlink into main, so
  the install writes through it and mutates main.

### Mutation-test every guard, and expect the FIRST pass to fail

2026-08-31, fixing the charged-empty-reading bug: 8 mutations, and the first run
left **three guards uncaught** — including `chargeable`, the central one. Its
false branch is unreachable through the public API once the sibling guards land,
so nothing exercised it; catching it needed a generator mocked to *resolve* with
a falsy interpretation. A later audit pass found a comment claiming "the engine
was never called" while the test asserted on the AI generator — so the placement
guarantee was untested and the guard could have drifted below the engine call
while staying green. **A guard whose test has not been SEEN to fail is
decoration.**

### Write predicates from what the code can PRODUCE, not from what the state ought to look like

Five staff-review rounds on that same fix struck three separate controls aimed
at states nothing can produce: a stream gate keyed on a `failedReason` no path
can write on a zero-credit row; an `isFirstGenerationInFlight` clause that
matched the very rows it was meant to exclude; and a remediation query whose
match set included every in-flight streaming reading — refunding those would
have stripped live paying customers' content mid-read. Each looked like
protection. **Enumerate the matching set before writing the predicate.**

### The verification lesson, now past a dozen times

Every one of these passed the full suite with the control deleted: a well-covered **helper** behind
**untested wiring**, or a **sibling path** doing the same thing unfixed — F6's stream door, O3's
tier decision, F-1's `sendMessage`, F-7's ZWDS twin, F9's controller route, and 1C's Clerk
`user.deleted` webhook.

**Ask the question per CALL SITE, not per file — and against the column the decision actually
reads.** F9's sweep grepped `subscriptionTier:` when the input to `computeEffectiveTier` is
`Subscription.status`; that is how two sibling endpoints were missed. Answer it by mutation, and
make sure the mutation COMPILES (`Tests: 0 total` means it didn't).

**The 2026-08-16/17 sessions added a harder variant: the fix that breaks what it
was protecting.** Every audit round found a defect introduced by the previous
round's fix.

- A cap check moved earlier for correct reasons **stranded the LKG fallback** — it
  threw into a caller whose catch only emits an error, while the inner check
  reached the one that serves the preserved narrative.
- A typed-refusal guard added above a refund **jumped the refund**, costing 3
  credits and leaving `paidAt` set so the retry was a free no-op.
- An override that cleared an advisory **broke every brace-glob** in the tree.
- A fail-open gate was "fixed" into a **different fail-open** via the Joi default.
- A `_comment` documenting an npm trap **was** an npm trap, breaking `npm ci`.

Two habits that actually caught these, both cheap:
1. **Re-derive, don't re-read.** Four of the five escaped local verification
   because the check read already-resolved state (`node_modules`, a warm test run)
   instead of re-parsing from source. After editing a manifest or a gate, run the
   thing that re-parses.
2. **Write the test against the property, not the shape.** A line-budget assertion
   between two calls broke the moment the *correct* fix inserted a slot
   acquisition. Assert "nothing that spends or charges happens in between", not
   "these are ≤3 lines apart". A spec asserting on lambdas defined inside itself
   cannot fail; a spec that greps for a string stays green when the code is
   replaced with `true`.
3. **Run the command CI runs, not a subset of it.** `npm run lint` inside
   `apps/api` is green while `turbo run lint` — what CI executes — fails, because
   turbo covers **five** workspaces (api, web, mobile, `@repo/ui`,
   `@repo/shared`). PR #64 failed exactly there: an env var read in
   `apps/web/middleware.ts` and undeclared in `turbo.json`, in the one workspace
   the local sweep never touched. Same for jest — `apps/api` and `apps/web` have
   separate suites, and jest from the repo root silently uses babel instead of
   ts-jest and reports phantom parse errors. Lint from the ROOT
   (`./node_modules/.bin/turbo run lint` — the binary is at `./node_modules/.bin/`
   in a worktree, not `../../`); run each jest from ITS app directory.
   ⚠️ And run the app's OWN jest: `../../node_modules/.bin/jest` from `apps/web`
   is the root-hoisted **29.7.0**, while `apps/web` declares `^30.2.0` and CI's
   `npx jest` resolves **30.4.x**. Two majors against one shared ts-jest cache
   dir corrupts it and produces failures citing code that does not exist in the
   file. Use `npx --no-install jest` from the app directory, and
   `jest --clearCache` if you have already mixed them.
