# Owner lockout

The owner signs in with a password and an authenticator. If the authenticator is lost, or the owner is locked out after
failed sign-ins, the host resets it. Run these on the server, as root.

## Get a new setup link

```sh
sudo aidenhq-updater link
```

It prints one link at the board's address (or, for a local-only board, the SSH tunnel command to open it on a laptop). The
link works once, for 24 hours. It replaces an owner whose first run never finished; an enrolled owner is not touched.

## Reset an owner's authenticator

```sh
sudo aidenhq-updater reset <email>
```

This ends the owner's sessions, clears its authenticator and lifts the lockout. It prints a link bound to that email, which
works once, so the owner enrols again. `reset` works only on the workspace's owner account; any other email is refused.

`reset` prints only the path, which starts `/setup?token=`. Open it at the board's address: the address that
`sudo aidenhq-updater link` prints, with the path after it. On a local-only board, that address is reached through the SSH
tunnel command `link` prints.

## Check what happened

```sh
sudo aidenhq-updater status
```

Shows the running release, the update phase, the exposure mode and any unacknowledged alerts.

