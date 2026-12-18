// SPDX-License-Identifier: MPL-2.0
import { shell } from 'electron'
import { FileBatchService, installFileBatchService } from '../tools/workspace-files/file-batch-service'
import { FileBatchStore } from '../persistence/database/file-batch-store'
import { getDb } from '../persistence/database/app-database'
import { getWorkspaceFilesystemAuthorityPort } from '../workspace/files/workspace-filesystem-authority-port'

export function installHostFileBatchService() {
  const service = new FileBatchService({ store: new FileBatchStore(getDb), authority: getWorkspaceFilesystemAuthorityPort, trash: (path) => shell.trashItem(path) })
  installFileBatchService(service)
  return service
}
