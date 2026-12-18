# Chrome Profiles

Run personal work in the `nathanvale.com` profile and Monash work in the
`Monash` profile. Identify each Claude in Chrome connection by its stored
`deviceId`, not its name: `list_connected_browsers` names connections only
"Browser 1", "Browser 2", and a name moves to another connection when one
drops. Each profile's Claude extension stores its own connection's `deviceId`
in that profile's folder.

## Pick a profile

1. Call `list_connected_browsers` and note each `deviceId`.
2. List the profile folders and their names:

   ```bash
   cd "$HOME/Library/Application Support/Google/Chrome" && jq -r '.profile.info_cache|to_entries[]|"\(.key)\t\(.value.name)"' "Local State"
   ```

3. For each `deviceId`, print the folder whose extension storage holds it
   (`fcoeoabgfenejglbffodgkkbkcdhcgfn` is the Claude extension's ID):

   ```bash
   cd "$HOME/Library/Application Support/Google/Chrome" && grep -rlaF "<deviceId>" */"Local Extension Settings"/fcoeoabgfenejglbffodgkkbkcdhcgfn | cut -d/ -f1 | sort -u
   ```

4. Call `select_browser` with the `deviceId` whose folder is named
   `nathanvale.com` (personal) or `Monash` (work). Selecting it is read-only.

The commands only read files. A `deviceId` that matches no folder, matches
more than one, or makes zsh print `no matches found` falls through to the
fallback.

## Fallback

When step 3 finds no single folder (the extension was reinstalled, its data
was cleared, or the connection is on another Mac):

1. Select each connection in turn and open `https://myaccount.google.com` in
   a new tab.
2. The connection showing a Google account on the `nathanvale.com` domain is
   the personal profile. One that shows another account, or redirects to
   Monash's sign-in page, is not.
3. Close each tab you opened.

Ask Nathan only when both checks fail, and say which one failed.

## Limits

- Never sign out, change a browser or account setting, or enter credentials
  to identify a profile.
- `switch_browser` asks Nathan to click Connect in Chrome; use it only when
  he asks to pick the browser himself.
