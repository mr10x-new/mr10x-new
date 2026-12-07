#!/bin/sh
# Runs as root for one job only: make the data directory writable by the
# unprivileged `node` user, then drop privileges. Railway mounts the volume
# (RAILWAY_VOLUME_MOUNT_PATH, usually /data) owned by root, which made
# db.js fail with EACCES once the image switched to USER node (M-08).
set -eu

DATA_DIR="${RAILWAY_VOLUME_MOUNT_PATH:-/data}"

if [ "$(id -u)" = "0" ]; then
  mkdir -p "$DATA_DIR"
  # chown only what is not already owned by node; a large volume would
  # otherwise be re-chowned on every boot.
  if [ "$(stat -c %u "$DATA_DIR")" != "$(id -u node)" ]; then
    chown -R node:node "$DATA_DIR"
  fi
  exec su-exec node "$@"
fi

exec "$@"
