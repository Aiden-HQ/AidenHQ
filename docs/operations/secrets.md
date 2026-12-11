# Secrets

Secrets live in the install's database. Each one is sealed under the master key at `/var/lib/aidenhq/master.key`. The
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

The master key is the only way to read the sealed secrets. Keep a copy in a password manager, as described in
[restore](restore.md). A replacement key does not help: the vault must decrypt its existing rows before it accepts new
ones.

If the key is lost and no copy exists, the sealed secrets cannot be read again. The way forward is a fresh install: its
database and its key are new, and each connection is connected again on that install.
