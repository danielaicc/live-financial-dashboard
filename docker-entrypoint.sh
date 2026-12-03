#!/bin/sh
# Starts the app inside the container. Cloud hosts attach the data disk owned
# by the administrator ("root"), so when started as root this hands the data
# folder to the app's unprivileged user and then runs the app as that user.
set -e
if [ "$(id -u)" = 0 ]; then
  mkdir -p /app/data
  chown -R node:node /app/data
  export HOME=/home/node
  exec setpriv --reuid=node --regid=node --init-groups "$@"
fi
exec "$@"
