#!/usr/bin/env bash
# submit.sh NAME IMAGE CMD...  -- 1-GPU runai training job
# NFS_ARGS: the --nfs flags that mount the run folder and $HOME (cluster-specific). NODE_POOL: the H100 pool.
set -e
NAME=$1 IMAGE=$2; shift 2
exec ${RUNAI:-runai} training submit "$NAME" --image "$IMAGE" $NFS_ARGS \
  --node-pools "$NODE_POOL" -g 1 -e HOME=$HOME ${EXTRA} -- "$@"
