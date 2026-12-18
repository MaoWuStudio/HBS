// SPDX-License-Identifier: MPL-2.0
import type { Element, ElementContent, Properties, Root, RootContent } from 'hast'

declare module 'hast' {
  interface ElementData {
    hbsMarkdownSection?: Root
  }
}

export const MARKDOWN_SECTION_MIN_BLOCKS = 6
export const MARKDOWN_SECTION_BLOCK_GROUP_SIZE = 3

export interface MarkdownSectionCache {
  roots: Root[]
}

const URL_ATTRIBUTE_KEYS = new Set([
  'href',
  'src',
  'cite',
  'action',
  'formAction',
  'poster',
  'longDesc',
])

function isInterBlockWhitespace(node: RootContent): boolean {
  return node.type === 'text' && node.value.trim().length === 0
}

function arePropertyValuesEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true
  if (Array.isArray(left) && Array.isArray(right)) {
    if (left.length !== right.length) return false
    for (let index = 0; index < left.length; index += 1) {
      if (!Object.is(left[index], right[index])) return false
    }
    return true
  }
  return false
}

function arePropertiesEqual(left: Properties | undefined, right: Properties | undefined): boolean {
  if (left === right) return true
  const leftKeys = left ? Object.keys(left) : []
  const rightKeys = right ? Object.keys(right) : []
  if (leftKeys.length !== rightKeys.length) return false
  for (const key of leftKeys) {
    if (!right || !Object.hasOwn(right, key)) return false
    if (!arePropertyValuesEqual(left![key], right[key])) return false
  }
  return true
}

function areHastNodesEqual(
  left: RootContent | ElementContent,
  right: RootContent | ElementContent,
): boolean {
  if (left === right) return true
  if (left.type !== right.type) return false
  if (left.type === 'text' || left.type === 'comment' || left.type === 'raw') {
    return left.value === (right as typeof left).value
  }
  if (left.type !== 'element' || right.type !== 'element') {
    return true
  }
  if (left.tagName !== right.tagName) return false
  if (left.position?.start.offset !== right.position?.start.offset) return false
  if (left.position?.end.offset !== right.position?.end.offset) return false
  if (left.data?.hbsDeferredCodeHighlight !== right.data?.hbsDeferredCodeHighlight) return false
  if (!arePropertiesEqual(left.properties, right.properties)) return false
  return areHastNodeListsEqual(left.children, right.children)
}

export function areHastNodeListsEqual(
  left: readonly (RootContent | ElementContent)[],
  right: readonly (RootContent | ElementContent)[],
): boolean {
  if (left === right) return true
  if (left.length !== right.length) return false
  for (let index = 0; index < left.length; index += 1) {
    if (!areHastNodesEqual(left[index]!, right[index]!)) return false
  }
  return true
}

function hasMutableUrlProperty(properties: Properties | undefined): boolean {
  if (!properties) return false
  for (const key of URL_ATTRIBUTE_KEYS) {
    if (Object.hasOwn(properties, key)) return true
  }
  return false
}

function cloneUrlBearingElement(node: Element): Element {
  let clonedChildren: ElementContent[] | undefined
  for (let index = 0; index < node.children.length; index += 1) {
    const child = node.children[index]!
    const nextChild = child.type === 'element' ? cloneUrlBearingElement(child) : child
    if (nextChild !== child) {
      clonedChildren ??= node.children.slice(0, index)
    }
    clonedChildren?.push(nextChild)
  }
  const needsPropertyClone = hasMutableUrlProperty(node.properties)
  if (!needsPropertyClone && !clonedChildren) {
    return node
  }
  return {
    ...node,
    ...(needsPropertyClone ? { properties: { ...node.properties } } : {}),
    ...(clonedChildren ? { children: clonedChildren } : {}),
  }
}

function cloneUrlBearingRootIfNeeded(tree: Root): Root {
  let clonedChildren: RootContent[] | undefined
  for (let index = 0; index < tree.children.length; index += 1) {
    const child = tree.children[index]!
    const nextChild = child.type === 'element' ? cloneUrlBearingElement(child) : child
    if (nextChild !== child) {
      clonedChildren ??= tree.children.slice(0, index)
    }
    clonedChildren?.push(nextChild)
  }
  return clonedChildren ? { ...tree, children: clonedChildren } : tree
}

/** Split only the rendered tree, after full-document references and anchors resolve. */
export function rehypeMarkdownSections(options?: { cache?: MarkdownSectionCache }) {
  const cache = options?.cache
  return (tree: Root) => {
    const blockUnits: RootContent[][] = []
    for (const child of tree.children) {
      if (isInterBlockWhitespace(child) && blockUnits.length > 0) {
        blockUnits[blockUnits.length - 1]!.push(child)
      } else {
        blockUnits.push([child])
      }
    }

    // Short responses stay on the single-pass fragment without wrapper section nodes.
    if (blockUnits.length <= MARKDOWN_SECTION_MIN_BLOCKS) {
      if (cache) cache.roots.length = 0
      return
    }

    const sections: Element[] = []
    for (let unitIndex = 0; unitIndex < blockUnits.length; unitIndex += MARKDOWN_SECTION_BLOCK_GROUP_SIZE) {
      const sectionIndex = sections.length
      const children = blockUnits
        .slice(unitIndex, unitIndex + MARKDOWN_SECTION_BLOCK_GROUP_SIZE)
        .flat()
      const cachedRoot = cache?.roots[sectionIndex]
      const sectionRoot: Root = cachedRoot && areHastNodeListsEqual(cachedRoot.children, children)
        ? cachedRoot
        : { type: 'root', children }
      if (cache) {
        cache.roots[sectionIndex] = sectionRoot
      }
      sections.push({
        type: 'element',
        tagName: 'div',
        properties: {},
        children: [],
        data: { hbsMarkdownSection: sectionRoot },
      })
    }
    if (cache) {
      cache.roots.length = sections.length
    }
    tree.children = sections
  }
}

export function rehypeMarkdownSection(tree: Root) {
  // Shallow-clone only URL-bearing spines so react-markdown's urlTransform cannot
  // mutate cached section HAST nodes while avoiding full-tree structuredClone.
  return () => cloneUrlBearingRootIfNeeded(tree)
}
