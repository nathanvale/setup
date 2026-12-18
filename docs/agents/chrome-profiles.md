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

4. Join the two outputs: the folder step 3 prints (for example
   `Profile 13`) is a key in step 2's list, and that row's name is the
   profile. Call `select_browser` with the `deviceId` whose folder's name is
   `nathanvale.com` (personal) or `Monash` (work). Selecting it is read-only.

The commands only read files. Use the fallback when a `deviceId` matches no
folder or more than one, when zsh prints `no matches found`, or when `grep`
prints any error (an unreadable profile folder makes the search incomplete,
even if it also prints one folder).

## Fallback

When step 3 finds no single folder (the extension was reinstalled, its data
was cleared, or the connection is on another Mac):

1. Select each connection in turn and open `https://myaccount.google.com` in
   a new tab.
2. Pick a connection as personal only when exactly one connection shows a
   Google account on the `nathanvale.com` domain and every other connection
   shows another account or redirects to Monash's sign-in page.
3. Close each tab you opened.

The page shows a profile's default account, and a profile signed in to
several Google accounts can show the personal one even when it is the Monash
profile. Personal data must never go to the Monash profile, so when the
fallback does not give exactly one personal connection, stop and ask Nathan,
saying which check failed.

## Limits

- Never sign out, change a browser or account setting, or enter credentials
  to identify a profile.
- `switch_browser` asks Nathan to click Connect in Chrome; use it only when
  he asks to pick the browser himself.
