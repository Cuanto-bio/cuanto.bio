# Publishing to TestFlight

The mechanical steps to get a build from this repo onto a device via
TestFlight, and the pitfalls that have each cost a full Apple-processing
round-trip (10+ minutes each) to discover. **Verify locally first** (step 4):
every pitfall below except TestFlight visibility itself can be caught before
you ever upload.

## 1. Cut the version

Follow Releasing in the README: from a clean, up-to-date `main`, after running
through `docs/native-release-smoke-checklist.md`, run `pnpm version minor` (or
`patch` / `major`) and push `main` with its tag.

`pnpm version` runs `scripts/ios-version.js` as its `version` lifecycle script.
That sets `MARKETING_VERSION` to the new `package.json` version and increments
`CURRENT_PROJECT_VERSION` (the build number) in every build configuration of
`project.pbxproj`, and the change lands in the version commit and tag. You
don't need to touch either value in Xcode.

**Uploading another build of the same version** (say, the first upload was
broken or rejected) is the one case that still needs a hand bump. App Store
Connect never accepts the same version and build number twice, including a
combo you uploaded and later found broken. Increment `CURRENT_PROJECT_VERSION`
in Xcode (target App → General → Build) and commit it. There's no `agvtool`
set up (`VERSIONING_SYSTEM` isn't configured). The next `pnpm version`
continues from the highest build number in the project.

## 2. Point the wrapper at the right host

```
# in .env, uncomment the Production block (or whichever target host), then:
pnpm cap:sync
```

See `docs/native-release-smoke-checklist.md` for the full host-switching
mechanics. Confirm it took:

```
cat ios/Env.xcconfig   # should show WK_APP_BOUND_DOMAIN = <your host>
```

## 3. Archive

Product → Archive. Uses the `Release` configuration — **not** the same config
your everyday Run/Debug session uses, and historically the less-exercised one
(see the pitfall below).

## 4. Verify the archive locally before uploading

This is the step that would have saved most of a day's debugging once
already. Don't skip it.

```
ARCHIVE=~/Library/Developer/Xcode/Archives/<date>/<name>.xcarchive
PLIST="$ARCHIVE/Products/Applications/App.app/Info.plist"
/usr/libexec/PlistBuddy -c "Print :WKAppBoundDomains" "$PLIST"
```

Confirm it lists your actual target host (e.g. `cuanto.bio`), not just
`localhost` or an empty entry. An empty/missing host here means the WKWebView
will silently refuse to load anything — a white screen — and no amount of
deleting and reinstalling the app fixes it, because it's baked into the
binary, not cached on the device.

Then install straight to a connected device and check it renders, with no
TestFlight upload at all:

```
xcrun devicectl device install app --device <device-name> \
  "$ARCHIVE/Products/Applications/App.app"
xcrun devicectl device process launch --device <device-name> bio.cuanto.app
```

(`--device` takes the name shown in `xcrun devicectl list devices`, not just a
UUID. Archive folder names contain a narrow no-break space before AM/PM, not a
regular space — use a glob like `*.xcarchive` rather than typing the name.)

## 5. Upload, and get past App Store Connect's dialogs

- **Distribution method**: in Organizer → Distribute App, choose **App Store
  Connect**, not **TestFlight Internal Only**. An internal-only build is marked
  "Internal" under its build number in TestFlight and can never be added to an
  external group such as Public Beta; that group's Add Builds dialog just says
  "No builds available." The marker can't be removed after upload, so the fix
  is a fresh archive with a hand-bumped build number (step 1).
- **"App Encryption Documentation"**: this app only uses HTTPS via Apple's own
  networking stack, nothing custom. Select **"None of the algorithms mentioned
  above."** `ITSAppUsesNonExemptEncryption = false` is already set in
  `Info.plist` so this shouldn't even prompt going forward.
- **"Missing purpose string" warning (90683) for
  `NSLocationAlwaysAndWhenInUseUsageDescription`**: expected, not a bug. We
  deliberately don't declare it — see
  `docs/2026-07-20-capacitor-phase-3-ios-background-gps.md` §3.2 — so the
  background-geolocation plugin's internal Always-authorization escalation
  stays a silent no-op. It's a warning, not an error; the build still ships.

## 6. Make the build visible to testers

A build showing "Ready to Test" is **not** visible to anyone yet.

**Internal testers** (the Beta Testers group): add the build to the group, or
add testers by Apple ID email under TestFlight → Internal Testing. They must
already be a user on the App Store Connect team, under Users and Access. Sign
into TestFlight on the device with that same Apple ID. No review is needed.

**External testers** (the Public Beta group and its public link):

1. TestFlight → Test Information must be filled in: Beta App Description,
   Feedback Email, and Beta App Review contact information. This is per app,
   so it should already be done; check it if a submission is refused.
2. TestFlight → External Testing → Public Beta → Add Builds, pick the build,
   and fill in What to Test. If the build isn't listed, it was uploaded as
   TestFlight Internal Only (step 5).
3. The build then goes to Beta App Review, which a person does and which can
   take a day or more. Public-link testers can't install it until it's
   approved. Later builds of an approved version may skip full review.

## Known pitfall: Release config isn't wired the same as Debug

`ios/Env.xcconfig` (and therefore `WK_APP_BOUND_DOMAIN`) only reaches the app
via `ios/debug.xcconfig`, included through each build configuration's
`baseConfigurationReference` in `project.pbxproj`. If a future Xcode project
regeneration or manual edit ever drops that reference from the `Release`
configs (it did once — Debug had it, Release didn't, silently, for who knows
how long), you get exactly this symptom: works everywhere you'd normally test
(Debug builds, simulator, Safari) and white-screens only in what you actually
ship. Step 4's `Info.plist` check catches it in the archive; this catches it
in seconds, before you archive at all:

```
xcodebuild -project ios/App/App.xcodeproj -scheme App -configuration Release \
  -showBuildSettings | grep WK_APP_BOUND_DOMAIN
```

Empty output means it's broken.
