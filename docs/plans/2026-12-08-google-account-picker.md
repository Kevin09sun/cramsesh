# Browser agent: picking the Google account (owner decision 2026-12-08)

Owner chose: let the browsing agent pick the account already signed in in
Cramsesh's Chrome when a class site sends it to Google's account chooser. The
goal is a routine grab that does not stop for the learner; a password, 2FA,
passkey or captcha is still theirs.

## Allowed

- Navigation to Google's own sign-in steps, and no other account page:
  - the OAuth authorization page (`accounts.google.com/o/oauth2/…auth`);
  - the account chooser (`/v3/signin/accountchooser`, `/AccountChooser`);
  - the consent step (`/o/oauth2/consent`);
  - Google Identity Services pages (`/gsi/`).
- On those pages only: clicking the account entry (its accessible name carries
  the address) or a plain Continue/Allow. A sign-in click may submit its form
  through the submit blocker, once.
- The page's text and picture are never handed to the agent — only its
  clickable items.
- A class site's "Sign in with Google" link or button may start the flow.
- While the learner drives, the submit blocker is off. It was blocking their
  sign-in forms too; it returns when they hand back.

## Still refused

- Identifier, password, challenge and recovery pages; account settings; token
  and revoke endpoints; every other Google account page.
- Typing on a sign-in page, so no address or password is ever entered.
- Using another account, adding or removing accounts, signing out, and page
  chrome (privacy, terms, help).
- Saving or hidden page reads that land on a sign-in page.