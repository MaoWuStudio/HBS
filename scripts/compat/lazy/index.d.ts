// SPDX-License-Identifier: MPL-2.0
export declare class Lazy<T> {
  constructor(create: () => Promise<T>)
  readonly hasValue: boolean
  value: Promise<T>
}
