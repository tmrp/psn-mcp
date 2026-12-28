# Security Policy

psn-mcp signs in to the PlayStation Network as you, so it handles a token that
gives access to your account. Reports about how it does that are especially
welcome.

## Reporting a vulnerability

Please report it privately, not in a public issue or pull request:

**[Report a vulnerability](https://github.com/tmrp/psn-mcp/security/advisories/new)**

This opens a private report on GitHub that only you and the maintainers can see.
You need a GitHub account. If the link does not work for you, open an issue that
asks for a private contact and leaves out the details.

It helps to include:

- the psn-mcp version, your operating system, and your MCP client
- what an attacker could do, and what they would need first
- the steps to reproduce it

Never include a real NPSSO token, access token, or `credentials.json`, even in a
private report.

This is a small project, so a first reply can take a few days. A confirmed
vulnerability is fixed in a new release and then published as a security
advisory, which credits you unless you prefer otherwise.

## Supported versions

Only the [latest release on npm](https://www.npmjs.com/package/psn-mcp) gets
security fixes. Older versions are not patched, so please check that the problem
is still there in the latest one.

Releases are published from GitHub Actions with npm provenance, which
`npm audit signatures` verifies in a project that has psn-mcp installed.

## How your sign-in is handled

- **On disk:** the browser login saves your NPSSO token, unencrypted, in
  `~/.config/psn-mcp/credentials.json` or the file `PSN_NPSSO_FILE` names. On
  macOS and Linux only your user can read it. Windows ignores those file
  permissions, so there it is as private as the folder it is in. A token set
  through `PSN_NPSSO` is not saved.
- **In memory:** the access tokens it is exchanged for are never written to disk.
- **Over the network:** the NPSSO token is sent only to Sony's sign-in service,
  and access tokens only to Sony's APIs. psn-mcp has no servers or telemetry of
  its own.
- **To your MCP client:** no tool returns a token. What the tools look up, such
  as your profile, friends, and games, does go to your client and the model it
  uses.
- **While you sign in:** the login browser can be controlled through a debugging
  port that only your own computer can reach, but that any program on it can use.
  `psn_complete_login` and `psn_cancel_login` close the browser and delete its
  temporary profile, and so does the server if it stops first. Only a server
  that is killed outright cannot, so then close the window yourself.

If your token may have leaked, change your PlayStation password, choose **Sign
Out on All Devices** in your
[account's security settings](https://www.playstation.com/en-us/support/account/sign-in/),
and delete `credentials.json`.

## Scope

Examples of what to report here:

- a token reaching another user of the computer, your MCP client, a log, or any
  host that is not Sony's
- a way to make psn-mcp change something on a PlayStation account, since its
  tools only read
- tool input, or content from PSN or the store, that runs code or reaches files
- a published release that does not match this repository

Please report these elsewhere, or not as a vulnerability:

- **Problems in PlayStation Network itself:** use the
  [PlayStation bug bounty program](https://hackerone.com/playstation).
- **Programs already running as your user:** they can read your files, including
  `credentials.json`.
- **A tool that stopped working because Sony changed an API:** open a regular
  [issue](https://github.com/tmrp/psn-mcp/issues).
