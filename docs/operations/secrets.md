# Secrets

Secrets live in the install's database, sealed under the install's data key, which the master key at
`/var/lib/aidenhq/master.key` opens at boot ([design](../design/master-key.md)). The
board's Connect fields are the normal way to set a secret. Use the command below only when a field is not available.

## Rotate a secret

The value is read from stdin, never from the command line. Put the new value in a root-only file, then run the kernel's
`secret put` in its container as root, and remove the file only after it succeeds:

```sh
sudo bash -c 'umask 077; IFS= read -rsd "" v; printf "%s" "$v" > /root/new-secret; unset v'
# paste the whole value (a multi-line key too), then press Ctrl-D on a new line; nothing is echoed
sudo sh -c 'docker compose -p aidenhq -f /opt/aidenhq/compose.yaml run --rm -T kernel secret put <name> < /root/new-secret' \
  && sudo rm -f /root/new-secret
```

The board's Connect fields are the normal way to set a secret; use this only when a field is not available.

## Lost master key

The master key opens the data key on this server only. If it is lost, restore the latest backup onto a server (this one
after a fresh install, or a new one) with the owner's password or recovery code: the restore wraps the data key under that
server's own key ([restore](restore.md)). Without a backup, a password and a recovery code, the sealed secrets cannot be
read again: install afresh and connect each connection again.
