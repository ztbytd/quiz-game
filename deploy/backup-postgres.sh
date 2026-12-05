#!/bin/sh
set -eu
umask 077
cd /opt/zhixu/current
exec "${ZHIXU_NODE:-/opt/zhixu/runtime/node-v24.22.3-linux-x64/bin/node}" scripts/run-managed-backup.ts
