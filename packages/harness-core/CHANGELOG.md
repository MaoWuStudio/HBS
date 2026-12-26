# @hongbaoshu/harness-core

## 0.1.0

- Run a conversation with `createHarnessCore`, a host model and optional tools, compaction and storage.
- Schedule tool batches independently with `createHarnessToolLoop`.
- Overlap named async calls with model requests, wait for selected results and release a read lock after taking a private snapshot.
- Keep deferred and unsent steering inputs available across model and tool boundaries.
- Recover interrupted sessions and preserve uncertain tool outcomes for the host to reconcile.
