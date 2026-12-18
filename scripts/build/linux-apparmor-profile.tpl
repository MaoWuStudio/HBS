# SPDX-License-Identifier: MPL-2.0
# Keep the standard Electron user-namespace profile on the actual binary,
# with the same profile name and local overrides as the desktop command.
abi <abi/4.0>,
include <tunables/global>

profile "${executable}" "/opt/${sanitizedProductName}/${executable}-bin" flags=(unconfined) {
  userns,
  include if exists <local/${executable}>
}
