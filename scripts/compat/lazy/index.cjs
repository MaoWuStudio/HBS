// SPDX-License-Identifier: MPL-2.0
'use strict'

// Electron's updater and builder share a promise for each deferred operation.
class Lazy {
  #create
  #pending

  constructor(create) {
    this.#create = create
  }

  get hasValue() {
    return this.#pending !== undefined
  }

  get value() {
    if (!this.hasValue) this.#pending = this.#create()
    return this.#pending
  }

  set value(promise) {
    this.#pending = promise
  }
}

module.exports = { Lazy }
