# Secrets

Secrets live in the install's database. Each one is sealed under the master key at `/var/lib/aidenhq/master.key`. The
board's Connect fields are the normal way to set a secret. Use the command below only when a field is not available.

## Rotate a secret

The value is read from stdin, never from the command line. Run the kernel's `secret put` in its container, with the new
value in a file that is removed afterwards:

```sh
sudo docker compose -p aidenhq -f /opt/aidenhq/compose.yaml run --rm -T kernel secret put <name> < /root/new-secret
sudo rm /root/new-secret
```

## Lost master key

The master key is the only way to read the sealed secrets. Without it, a restored database has no usable secrets. Keep a
copy in a password manager, as described in [restore](restore.md).

If the key is lost and no copy exists:

1. The sealed secrets cannot be read again. Nothing in them can be recovered.
2. Connect each service again on the board, which stores new secrets.
3. Check that each connection works from the board before relying on it.
