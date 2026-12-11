#!/bin/sh
# Disks on hosting platforms (and folders Docker creates for bind mounts) are
# usually owned by root. Start as root, hand the data folder to the "node"
# user, then drop privileges and run the app as that user.
set -e

if [ "$(id -u)" = "0" ]; then
  data_dir="${DATA_DIR:-/data}"
  mkdir -p "$data_dir"
  if [ "$(stat -c %u "$data_dir")" != "$(id -u node)" ]; then
    echo "Giving the node user ownership of $data_dir"
    chown -R node:node "$data_dir"
  fi
  exec su-exec node "$@"
fi

exec "$@"
