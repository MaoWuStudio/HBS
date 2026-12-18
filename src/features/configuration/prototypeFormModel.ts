// SPDX-License-Identifier: MPL-2.0
import type { ReactNode } from 'react'
import type { ConfigurationTemplateValues } from '@/frontends/default/templates/ConfigurationTemplate'

export type PrototypeFormValues = NonNullable<ConfigurationTemplateValues['v']>
export type PrototypeFormBlock = NonNullable<PrototypeFormValues['setBlocks']>[number]
export type PrototypeFormRow = NonNullable<PrototypeFormBlock['rows']>[number]
export type PrototypeFormItem = NonNullable<PrototypeFormBlock['items']>[number]
export type PrototypeFormModule = NonNullable<PrototypeFormBlock['mods']>[number]
type ElementOf<T> = NonNullable<T> extends readonly (infer Item)[] ? Item : never
type Segment = Omit<ElementOf<PrototypeFormBlock['segs']>, 'on'> & { dis?: boolean; on?: boolean }
type RowSegment = ElementOf<PrototypeFormRow['segs']> & { dis?: boolean; on?: boolean }
type ButtonVariant = 'primary' | 'danger' | 'secondary'
type RowOption = ElementOf<PrototypeFormRow['ddOptions']>
export type PrototypeFormRowInput = Omit<PrototypeFormRow, 'segs' | 'ddOptions'> & {
  locked?: boolean
  btnVariant?: ButtonVariant
  segs?: readonly RowSegment[]
  ddOptions?: readonly RowOption[]
}
export type PrototypeFormItemInput = Omit<PrototypeFormItem, 'btns'> & {
  locked?: boolean
  eye?: boolean
  chevOpen?: boolean
  btns?: readonly (ElementOf<PrototypeFormItem['btns']> & { variant?: ButtonVariant })[]
}
export type PrototypeFormModuleInput = Omit<PrototypeFormModule, 'manifest' | 'acts'> & {
  open?: boolean
  srcJump?: boolean
  manifest?: readonly (ElementOf<PrototypeFormModule['manifest']> | readonly [ReactNode, ReactNode, ReactNode])[]
  acts?: readonly (ElementOf<PrototypeFormModule['acts']> & { danger?: boolean })[]
}
type Skill = ElementOf<PrototypeFormBlock['skills']>
export type PrototypeSkillRowInput = Omit<Skill, 'catOptions'> & {
  catDead?: boolean
  catOptions?: readonly (ElementOf<Skill['catOptions']> & { active?: boolean })[]
}
export type PrototypeFormBlockInput = Omit<PrototypeFormBlock, 'rows' | 'items' | 'mods' | 'segs' | 'skills' | 'catOptions' | 'slotOptions' | 'btns2' | 'bottomBtns'> & {
  cfgOut?: boolean
  rows?: readonly PrototypeFormRowInput[]
  items?: readonly PrototypeFormItemInput[]
  mods?: readonly PrototypeFormModuleInput[]
  segs?: readonly Segment[]
  skills?: readonly PrototypeSkillRowInput[]
  catOptions?: readonly (ElementOf<PrototypeFormBlock['catOptions']> & { active?: boolean })[]
  slotOptions?: readonly (ElementOf<PrototypeFormBlock['slotOptions']> & { active?: boolean; dead?: boolean })[]
  btns2?: readonly (ElementOf<PrototypeFormBlock['btns2']> & { primary?: boolean })[]
  bottomBtns?: readonly (ElementOf<PrototypeFormBlock['bottomBtns']> & { variant?: ButtonVariant })[]
}

const buttonStyle = (variant?: ButtonVariant) => ({ bg: 'transparent', color: variant === 'danger' ? 'var(--danger)' : 'var(--text-secondary)', border: variant === 'danger' ? '1px solid var(--danger)' : '1px solid var(--border-strong)' })

/** Data normalization ported from the prototype. Missing actions remain missing, never demo successes. */
export function normRows(rows: readonly PrototypeFormRowInput[]): PrototypeFormRow[] {
  return rows.map((row, index) => ({
    desc: '', value: '', ph: '', dval: '', ddOpen: false, pct: '0%', valueText: '', barColor: 'var(--accent)', roValue: '', roColor: 'var(--text-secondary)', valColor: 'var(--text-primary)', labelColor: 'var(--text-primary)', taMinH: '104px', inputW: '240px', on: false,
    ...row,
    hasDesc: Boolean(row.desc), hasWarn: Boolean(row.warn), hasROLink: Boolean(row.roLink && row.roClick), hasInh: Boolean(row.inhText), hasActs: Boolean(row.acts?.length), hasSelNote: Boolean(row.selNote),
    acts: row.acts?.map((action) => ({ c: 'var(--accent)', ...action })) ?? [],
    inhColor: row.inhOvr ? 'var(--accent)' : 'var(--text-faint)',
    segs: row.segs?.map((segment) => ({ ...segment, aria: Boolean(segment.dis), tabi: segment.dis ? -1 : 0 })) ?? [],
    ddOptions: row.ddOptions?.map((option) => ({ ...option, live: !option.dead, tabi: option.dead ? -1 : 0, why2: option.dead ? option.why2 ?? String(option.why ?? '') : '' })) ?? [],
    dir: row.isTextarea ? 'column' : 'row', align: row.isTextarea ? 'stretch' : 'center', gap: row.isTextarea ? '10px' : '16px', ctlW: row.isTextarea ? '100%' : 'auto',
    minH: row.desc ? '52px' : '44px', sep: index === rows.length - 1 ? 'none' : '1px solid var(--border-subtle)',
    lockFlag: Boolean(row.locked), ctlTabi: row.locked ? -1 : 0, lockWhy: row.lockWhy ?? '', ctlCursor: row.locked ? 'default' : 'pointer',
    tBg: row.on ? 'var(--accent)' : row.locked ? 'var(--surface-2)' : 'var(--disabled)', tJust: row.on ? 'flex-end' : 'flex-start',
    btnWeight: row.btnVariant === 'primary' ? 500 : 400, btnBg: row.btnVariant === 'primary' ? 'var(--accent)' : 'transparent',
    btnColor: row.btnVariant === 'primary' ? 'var(--accent-contrast)' : row.btnVariant === 'danger' ? 'var(--danger)' : 'var(--text-secondary)',
    btnBorder: row.btnVariant === 'primary' ? 'none' : row.btnVariant === 'danger' ? '1px solid var(--danger)' : '1px solid var(--border-strong)',
  }))
}

export function normItems(items: readonly PrototypeFormItemInput[]): PrototypeFormItem[] {
  return items.map((item) => {
    const rowClick = item.rowClick ?? (
      (item.hasCheck || item.hasRadio)
      && item.toggle
      && !item.locked
      && !item.btns?.length
      && !item.hasToggle
      && !item.hasKeyEdit
        ? item.toggle
        : undefined
    )
    const hasCheckRowClick = Boolean(
      item.hasCheck
      && item.checkClick
      && !rowClick
      && !item.btns?.length
      && !item.hasToggle
      && !item.hasKeyEdit
      && !item.hasChev
      && !item.eye
    )
    return {
      iconBg: 'var(--surface-2)', iconColor: 'var(--text-tertiary)', avatarBg: 'var(--surface-2)', avatarColor: 'var(--text-secondary)', metaColor: 'var(--text-faint)', titleFont: 'inherit', metaFont: 'inherit', subColor: 'var(--text-faint)', dim: 1,
      ...item,
      rowClick,
      hasCheckRowClick,
      hasIcon: Boolean(item.p1), hasAvatar: Boolean(item.avatarText), hasSub: Boolean(item.sub), hasMeta: Boolean(item.meta), hasOrigin: Boolean(item.origin), hasRowClick: Boolean(rowClick), plainTitle: !rowClick,
      hasKey: Boolean(item.keyText), hasEye: Boolean(item.eye), hasHint: Boolean(item.hint), hasKeyEdit: Boolean(item.hasKeyEdit),
      keyColor: item.keyColor ?? 'var(--text-primary)', keyBorder: item.keyBorder ?? 'var(--border-subtle)', keyRing: item.keyRing ?? 'none', keyFont: item.keyFont ?? 'inherit',
      lockFlag: Boolean(item.locked), ctlTabi: item.locked ? -1 : 0, lockWhy: item.lockWhy ?? '', ctlCursor: item.locked ? 'default' : 'pointer',
      cBg: item.checked ? 'var(--text-primary)' : 'transparent', cBd: item.checked ? 'var(--text-primary)' : item.locked ? 'var(--disabled)' : 'var(--border-strong)', rBd: item.radioOn ? 'var(--accent)' : item.locked ? 'var(--disabled)' : 'var(--border-strong)',
      chevRot: item.chevOpen ? '90deg' : '0deg', chevExpanded: Boolean(item.chevOpen), kvOpen: Boolean(item.chevOpen && item.kvs?.length), kvs: item.kvs?.map((row) => ({ ...row, hasNote: Boolean(row.note) })) ?? [],
      btnOpacity: .55, tBg: item.on ? 'var(--accent)' : 'var(--disabled)', tJust: item.on ? 'flex-end' : 'flex-start',
      btns: item.btns?.map((button) => ({ ...button, ...buttonStyle(button.variant) })) ?? [],
    }
  })
}

export function normMods(modules: readonly PrototypeFormModuleInput[]): PrototypeFormModule[] {
  return modules.map((module) => ({
    name: '', body: '', open: false, editing: false, statusColor: 'var(--text-tertiary)', ...module,
    hasSrc: Boolean(module.srcText && !module.srcJump), hasSrcLink: Boolean(module.srcText && module.srcJump && module.srcClick), hasStatus: Boolean(module.status),
    chevRot: module.open ? '90deg' : '0deg', viewOpen: Boolean(module.open && !module.editing), hasBody: Boolean(module.body), hasManifest: Boolean(module.manifest?.length), hasManifestMore: Boolean(module.manifestMore),
    manifest: module.manifest?.map((row) => Array.isArray(row) ? { layer: row[0], name: row[1], tok: row[2] } : row as ElementOf<PrototypeFormModule['manifest']>) ?? [],
    acts: module.acts?.map((action) => ({ ...action, color: action.danger ? 'var(--danger)' : 'var(--text-secondary)' })) ?? [],
  }))
}

export function normBlocks(blocks: readonly PrototypeFormBlockInput[]): PrototypeFormBlock[] {
  return blocks.map((block) => ({
    footerPlus: true, noteBg: 'transparent', nameFont: 'inherit', stateColor: 'var(--text-faint)', ...block,
    hasTitle: Boolean((block.title || block.cfgOut) && !block.isTopBar && !(block.isSeg && !block.title)), segCfg: Boolean(block.cfgOut && !block.title && block.isSeg), hasTitleMeta: Boolean(block.titleMeta), hasReadout: Boolean(block.readout), hasSegCaption: Boolean(block.segCaption),
    noteBoxed: Boolean(block.noteBg && block.noteBg !== 'transparent'), notePad: block.noteBg && block.noteBg !== 'transparent' ? '9px 12px' : '0 2px', noteRadius: block.noteBg && block.noteBg !== 'transparent' ? '9px' : '0',
    hasFilterMeta: Boolean(block.filterMeta), hasTitleAct: Boolean(block.titleAct && block.titleActClick), hasCfgOut: Boolean(block.cfgOut && block.cfgClick), hasTitleInh: Boolean(block.inhText), inhColor: block.inhOvr ? 'var(--accent)' : 'var(--text-faint)',
    hasFooterAlt: Boolean(block.footerAlt && block.footerAltClick), hasNoteLink: Boolean(block.noteLink && block.noteLinkClick),
    rows: normRows(block.rows ?? []), items: normItems(block.items ?? []), mods: normMods(block.mods ?? []),
    stats: block.stats?.map((stat, index) => ({ sep: index ? '1px solid var(--border-subtle)' : 'none', ...stat })) ?? [],
    segs: block.segs?.map((segment) => ({ ...segment, aria: Boolean(segment.dis), tabi: segment.dis ? -1 : 0 })) ?? [],
    catOptions: block.catOptions?.map((option) => ({ ...option, tick: option.active ? '✓' : '', isPick: !option.isMgr, optColor: option.active ? 'var(--text-primary)' : 'var(--text-secondary)' })) ?? [],
    slotOptions: block.slotOptions?.map((option) => ({ ...option, tick: option.active ? '✓' : '', optColor: option.dead ? 'var(--text-faint)' : option.active ? 'var(--text-primary)' : 'var(--text-secondary)' })) ?? [],
    skills: block.skills?.map((skill) => ({
      descColor: 'var(--text-faint)', dim: 1, nameColor: 'var(--text-primary)', hasToggle: true, ...skill,
      hasFlag: Boolean(skill.flag), srcStatic: !skill.srcLink, hasExtHint: Boolean(skill.extHint), hasCat: Boolean(skill.catName), hasRow2: !skill.isHead,
      catBg: skill.catDead ? 'var(--disabled)' : 'var(--code-bg)', catFg: skill.catDead ? 'var(--text-faint)' : 'var(--text-secondary)',
      catOptions: skill.catOptions?.map((option) => ({ ...option, isOpt: !option.isNew && !option.isMgr, tick: option.active ? '✓' : '', optColor: option.active ? 'var(--text-primary)' : 'var(--text-secondary)' })) ?? [],
      acts: skill.acts?.map((action) => ({ color: 'var(--text-tertiary)', ...action })) ?? [], tBg: skill.on ? 'var(--accent)' : 'var(--disabled)', tJust: skill.on ? 'flex-end' : 'flex-start',
    })) ?? [],
    picks: block.picks?.map((pick) => ({ minH: '38px', pad: '4px', size: '12.5px', color: 'var(--text-primary)', font: 'inherit', ...pick, cBg: pick.on ? 'var(--accent)' : 'transparent', cBd: pick.on ? 'var(--accent)' : 'var(--border-strong)', tabi: pick.lock ? -1 : 0, cursor: pick.lock ? 'default' : 'pointer' })) ?? [],
    initRows: block.initRows?.map((row) => ({ font: 'inherit', ...row })) ?? [],
    btns2: block.btns2?.map((button) => ({ ...button, bg: button.primary ? 'var(--accent)' : 'transparent', fg: button.primary ? 'var(--accent-contrast)' : 'var(--text-secondary)', bd: button.primary ? 'none' : '1px solid var(--border-strong)', w: button.primary ? 500 : 400 })) ?? [],
    bottomBtns: block.bottomBtns?.map((button) => ({ ...button, ...buttonStyle(button.variant) })) ?? [],
  }))
}

export function segList(names: readonly string[], current: string, pick: (value: string) => void, displayLabel: (value: string) => string = (value) => value): Segment[] {
  return names.map((name) => ({ name: displayLabel(name), on: name === current, weight: name === current ? 500 : 400, color: name === current ? 'var(--text-primary)' : 'var(--text-tertiary)', bg: name === current ? 'var(--selected)' : 'transparent', click: () => pick(name) }))
}
