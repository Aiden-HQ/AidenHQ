#!/bin/sh
# Usage: ~/aiden-msg.sh [<T-n|WOR-n|agent key>] < message.txt — posts the message as a labelled operator comment (the core's marker: not the owner's words) that reopens a closed chat and wakes its agent. No argument: Aiden's chat. WOR-n means T-n (the cutover kept the numbers).
exec node "${AIDENHQ_OPS:-$(dirname "$0")/aidenhq-ops.mjs}" msg "$@"
