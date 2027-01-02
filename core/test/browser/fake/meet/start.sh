#!/bin/sh
# As root in the test's container: a certificate for Google's names that this container's Chromium alone trusts.
set -e
mkdir -p /tmp/meet && cd /tmp/meet
openssl req -x509 -newkey rsa:2048 -nodes -days 2 -keyout ca.key -out ca.pem -subj "/CN=pretend" -addext basicConstraints=critical,CA:TRUE -addext keyUsage=critical,keyCertSign 2>/dev/null
openssl req -newkey rsa:2048 -nodes -keyout leaf.key -out leaf.csr -subj "/CN=google.com" 2>/dev/null
printf 'subjectAltName=DNS:meet.google.com,DNS:accounts.google.com,DNS:myaccount.google.com\nextendedKeyUsage=serverAuth\n' > ext
openssl x509 -req -days 2 -in leaf.csr -CA ca.pem -CAkey ca.key -CAcreateserial -extfile ext -out leaf.pem 2>/dev/null
printf '{"CACertificates":["%s"]}' "$(openssl x509 -in ca.pem -outform DER | base64 -w0)" > /etc/chromium/policies/managed/test.json
chown -R 1000 /tmp/meet
