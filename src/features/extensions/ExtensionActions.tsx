// SPDX-License-Identifier: MPL-2.0
import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import { readQuickActions } from '@shared/extensions/extensionQuickActions'
import { ExtensionQuickMenu } from './ExtensionQuickMenu'
import type { HbsPluginQuickAction } from '@hongbaoshu/frontend-api/plugin'
import { Puzzle } from 'lucide-react'
import type {
  ExtensionActionContribution,
  ExtensionAppState,
  ExtensionCommand,
  ExtensionWidgetContribution,
  ExtensionWidgetTone,
  InstalledExtension,
} from '@shared/extensions/extensionContracts'
import { extensionAppPath, resolveExtensionIconUrl, useInstalledExtensions } from './ExtensionRegistry'
import { deliverToMountedComposer } from '@/features/chat/composer/composerInsertion'
import './ExtensionActions.css'
import { openExtensionApp } from './extensionWorkbenchViews'
import { useWorkbenchStore } from '@/store'
import { useThemeOptional } from '@/theme/ThemeProvider'
import { ExtensionWidgetPrimitive } from './ExtensionWidgetPrimitives'
import { useExtensionHostTelemetry, type ExtensionHostTelemetryContext } from './useExtensionHostTelemetry'
import { requestExtensionAppPopover, type AnchoredExtensionAppRequest } from './extensionAppPopoverRequest'

type ActionContext = ExtensionHostTelemetryContext & Pick<AnchoredExtensionAppRequest, 'workspaceId' | 'modelId'>

export interface ActivityBarExtensionEntryItem {
  readonly id: string
  readonly label: string
  readonly node: ReactNode
}

export function useActivityBarExtensionEntries(options?: {
  context?: ActionContext
  onAction?: () => void
  side?: 'left' | 'right'
}): ActivityBarExtensionEntryItem[] {
  const { extensions } = useInstalledExtensions()
  const safeMode = useThemeOptional()?.customizationSafeMode
  const context = options?.context
  const onAction = options?.onAction
  const side = options?.side

  return useMemo(() => {
    if (safeMode) return []
    const enabledExtensions = extensions.filter((extension) => extension.enabled)
    const usedIds = new Set<string>()
    const nextEntryId = (base: string, extensionId: string): string => {
      if (!usedIds.has(base)) {
        usedIds.add(base)
        return base
      }
      const qualified = `${base}:${extensionId}`
      usedIds.add(qualified)
      return qualified
    }
    const items: ActivityBarExtensionEntryItem[] = []
    for (const extension of enabledExtensions) {
      const stableExtKey = extension.packageId || extension.id
      for (const widget of extension.contributes.widgets ?? []) {
        if (widget.placement !== 'activity-bar') continue
        const id = nextEntryId(`ext-widget:${stableExtKey}:${widget.id}`, extension.id)
        items.push({
          id,
          label: widget.label,
          node: (
            <ExtensionWidgetItem
              key={`widget:${extension.id}:${widget.id}`}
              extension={extension}
              widget={widget}
              context={context}
              side={side}
            />
          ),
        })
      }
    }
    for (const extension of enabledExtensions) {
      const stableExtKey = extension.packageId || extension.id
      for (const action of extension.contributes.actions ?? []) {
        if (action.placement !== 'activity-bar') continue
        const id = nextEntryId(`ext-action:${stableExtKey}:${action.id}`, extension.id)
        items.push({
          id,
          label: action.label,
          node: (
            <ExtensionActionButton
              key={`${extension.id}:${action.id}`}
              extension={extension}
              action={action}
              context={context}
              onAction={onAction}
              side={side}
            />
          ),
        })
      }
    }
    return items
  }, [context, extensions, onAction, safeMode, side])
}

export function ExtensionActions({ placement, context, onAction }: {
  placement: ExtensionActionContribution['placement'] | ExtensionWidgetContribution['placement']
  context?: ActionContext
  onAction?: () => void
}) {
  const { extensions } = useInstalledExtensions()
  const safeMode = useThemeOptional()?.customizationSafeMode
  if (safeMode) return null
  const enabledExtensions = extensions.filter((extension) => extension.enabled)
  return (
    <>
      {placement !== 'composer-menu'
        ? enabledExtensions.flatMap((extension) =>
            (extension.contributes.widgets ?? [])
              .filter((widget) => widget.placement === placement)
              .map((widget) => (
                <ExtensionWidgetItem
                  key={`widget:${extension.id}:${widget.id}`}
                  extension={extension}
                  widget={widget}
                  context={context}
                />
              )),
          )
        : null}
      {enabledExtensions.flatMap((extension) =>
        (extension.contributes.actions ?? [])
          .filter((action) => action.placement === placement)
          .map((action) => (
            <ExtensionActionButton key={`${extension.id}:${action.id}`} extension={extension} action={action} context={context} onAction={onAction} />
          )),
      )}
    </>
  )
}

function runExtensionCommand(
  extension: InstalledExtension,
  command: ExtensionCommand,
  navigate: ReturnType<typeof useNavigate>,
  anchor: HTMLElement,
  context?: ActionContext,
  hostBinding?: ExtensionWidgetContribution['hostBinding'],
): void {
  if (command.type === 'open-popover') {
    const targetApp = extension.contributes.apps.find((app) => app.id === command.appId)
    if (targetApp?.hostSurface === 'chat') {
      openExtensionApp(extension, command.appId, navigate)
      return
    }
    requestExtensionAppPopover({ ...context, extensionId: extension.id, appId: command.appId, width: command.width, height: command.height, anchor, hostBinding })
  } else if (command.type === 'open-app') {
    openExtensionApp(extension, command.appId, navigate, command.params)
  } else if(!context?.draftScope || context.sessionId===undefined || !deliverToMountedComposer({kind:'text',text:command.text},{scope:context.draftScope,sessionId:context.sessionId})){
    useWorkbenchStore.getState().addToast({type:'warning',message:'请在目标对话的输入器中重新选择此操作。'})
  }
}

function truncateCodePoints(value: string, maxCodePoints: number): string {
  const codePoints = Array.from(value)
  return codePoints.length > maxCodePoints ? codePoints.slice(0, maxCodePoints).join('') : value
}

function extractScalarWidgetText(
  state: Readonly<Record<string, unknown>> | null | undefined,
  stateKey: string,
): string | undefined {
  if (!state || typeof state !== 'object') return undefined
  const raw = state[stateKey]
  if (typeof raw === 'string') {
    const trimmed = raw.replace(/[\r\n]+/gu, ' ').trim()
    return trimmed ? truncateCodePoints(trimmed, 32) : undefined
  }
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return truncateCodePoints(String(raw), 32)
  }
  if (typeof raw === 'boolean') {
    return raw ? 'ON' : 'OFF'
  }
  return undefined
}

function resolveToneColor(tone: ExtensionWidgetTone | undefined): string {
  switch (tone) {
    case 'accent':
      return 'var(--accent)'
    case 'success':
      return 'var(--success)'
    case 'warning':
      return 'var(--warning)'
    default:
      return 'var(--text-secondary)'
  }
}

interface WidgetProps {
  extension: InstalledExtension
  widget: ExtensionWidgetContribution
  context?: ActionContext
  side?: 'left' | 'right'
}
interface WidgetReading { quickActions?: HbsPluginQuickAction[]; value?: string; progress?: number; tone?: ExtensionWidgetTone }
type StateBinding = NonNullable<ExtensionWidgetContribution['stateBinding']>

function projectWidgetState(state: ExtensionAppState['state'], binding: StateBinding): WidgetReading {
  const rawProgress = binding.progressKey ? state[binding.progressKey] : undefined
  const progress = typeof rawProgress === 'number' && Number.isFinite(rawProgress)
    ? Math.min(1, Math.max(0, rawProgress > 1 ? rawProgress / 100 : rawProgress)) : undefined
  const rawTone = binding.toneKey ? state[binding.toneKey] : undefined
  const tone = rawTone === 'neutral' || rawTone === 'accent' || rawTone === 'success' || rawTone === 'warning' ? rawTone : undefined
  return { ...(binding.quickActionsKey ? { quickActions: readQuickActions(state[binding.quickActionsKey]) } : {}), value: extractScalarWidgetText(state, binding.stateKey), progress, tone }
}

function StateBoundWidget({ binding, ...props }: WidgetProps & { binding: StateBinding }) {
  const [reading, setReading] = useState<WidgetReading>({})
  const extensionId = props.extension.id
  const { appId, stateKey, progressKey, toneKey, quickActionsKey } = binding
  useEffect(() => {
    let cancelled = false
    let receivedUpdate = false
    const host = window.workbench
    const project = (state: ExtensionAppState['state']) => {
      const next = projectWidgetState(state, { appId, stateKey, progressKey, toneKey, quickActionsKey })
      setReading(prev => prev.value === next.value && prev.progress === next.progress && prev.tone === next.tone && !quickActionsKey ? prev : next)
    }
    const unsubscribe = host?.onExtensionsAppStateChanged?.(event => {
      if (event.extensionId === extensionId && event.appId === appId) {
        receivedUpdate = true
        project(event.state.state)
      }
    })
    void host?.extensionsReadAppState?.({ extensionId, appId }).then(result => {
      if (!cancelled && !receivedUpdate && result.ok) {
        project(result.value.state)
      }
    }).catch(() => {}) // A missing initial state leaves the declaration's display defaults in place.
    return () => {
      cancelled = true
      unsubscribe?.()
    }
  }, [extensionId, appId, stateKey, progressKey, toneKey, quickActionsKey])
  return <ExtensionWidgetView {...props} reading={reading} />
}

function HostBoundWidget({ binding, ...props }: WidgetProps & { binding: NonNullable<ExtensionWidgetContribution['hostBinding']> }) {
  const reading = useExtensionHostTelemetry(binding, props.context)
  return <ExtensionWidgetView {...props} reading={reading} />
}

export function ExtensionWidgetItem(props: WidgetProps) {
  const { hostBinding, stateBinding } = props.widget
  if (hostBinding) return <HostBoundWidget {...props} binding={hostBinding} />
  if (stateBinding) return <StateBoundWidget key={JSON.stringify([props.extension.generation, stateBinding.appId, stateBinding.stateKey, stateBinding.progressKey, stateBinding.toneKey])} {...props} binding={stateBinding} />
  return <ExtensionWidgetView {...props} />
}

function RailMask({ url }: { url: string }) {
  const mask = 'url(' + JSON.stringify(url) + ') center / contain no-repeat'
  return <span aria-hidden="true" data-rail-mask style={{ width: 20, height: 20, backgroundColor: 'currentColor', WebkitMask: mask, mask }} />
}

function ExtensionWidgetView({ extension, widget, context, side, reading }: WidgetProps & { reading?: WidgetReading }) {
  const navigate = useNavigate()
  const location = useLocation()
  const isDark = useThemeOptional()?.resolvedThemePreset === 'dark'
  const activeIconUrl = resolveExtensionIconUrl(extension, isDark)
  const [failedIconUrl, setFailedIconUrl] = useState<string | null>(null)
  const variant = widget.variant ?? 'pill'
  const progress = reading?.progress
  const displayValue = reading?.value ?? widget.value ?? (progress !== undefined ? `${Math.round(progress * 100)}%` : undefined)
  const tone = reading?.tone ?? widget.tone
  const rail = widget.placement === 'activity-bar'
  const panel = useWorkbenchStore((state) => state.workbenchPanel)
  const surface = panel.activeSurface ? panel.extensionViews?.[panel.activeSurface] : undefined
  const active =
    widget.command?.type === 'open-app'
    && (location.pathname === extensionAppPath(extension.id, widget.command.appId)
      || (location.pathname === '/'
        && panel.open
        && surface?.extensionId === extension.id
        && surface.appId === widget.command.appId))
  const showCustomIcon = Boolean(activeIconUrl && failedIconUrl !== activeIconUrl)
  const interactive = Boolean(widget.command)
  const tooltip = widget.description ?? (displayValue ? `${widget.label}: ${displayValue}` : widget.label)
  const toneColor = resolveToneColor(tone)
  const primitive = variant !== 'pill' ? <ExtensionWidgetPrimitive variant={variant} progress={progress} color={toneColor} /> : null
  const command = widget.command
  const onClick = command ? (event: React.MouseEvent<HTMLElement>) =>
    runExtensionCommand(extension, command, navigate, event.currentTarget, context, widget.hostBinding) : undefined

  const items = [...new Map([...(widget.quickActions ?? []), ...(reading?.quickActions ?? [])].map(item => [item.id, item])).values()].filter(item => item.command.type === 'insert-draft' || extension.contributes.apps.some(app => 'appId' in item.command && item.command.appId === app.id))
  if (rail) {
    return (
      <ExtensionQuickMenu items={items} run={(item, anchor) => runExtensionCommand(extension, item.command, navigate, anchor, context)}><button
        type="button"
        className="prototype-extension-action"
        data-extension-widget={`${extension.id}:${widget.id}`}
        data-widget-variant={variant}
        disabled={!interactive && !items.length}
        aria-label={tooltip}
        data-hbs-tooltip={tooltip}
        onClick={onClick}
        style={{
          position: 'relative',
          flex: 'none',
          width: 34,
          height: 34,
          borderRadius: 8,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          padding: 0,
          background: active ? 'var(--selected)' : 'transparent',
          color: active ? 'var(--text-primary)' : 'var(--text-tertiary)',
          cursor: interactive ? 'pointer' : 'default',
        }}
      >
        {active && (
          <span
            aria-hidden="true"
            style={{
              position: 'absolute',
              ...(side === 'right' ? { right: -6 } : { left: -6 }),
              top: 9,
              width: 2.5,
              height: 16,
              borderRadius: 2,
              background: 'var(--accent)',
            }}
          />
        )}
        {primitive ?? (showCustomIcon && activeIconUrl && widget.iconMode === 'mask' ? <RailMask url={activeIconUrl} /> : showCustomIcon ? (
          <img
            src={activeIconUrl}
            alt=""
            aria-hidden="true"
            draggable={false}
            onError={() => setFailedIconUrl(activeIconUrl ?? null)}
            style={{ flex: 'none', width: 20, height: 20, borderRadius: 5, objectFit: 'cover', display: 'block' }}
          />
        ) : (
          <Puzzle size={20} aria-hidden="true" />
        ))}
        {displayValue ? (
          <span
            data-extension-widget-value="true"
            style={{
              position: 'absolute',
              right: -2,
              bottom: -1,
              maxWidth: 32,
              padding: '0 3px',
              borderRadius: 999,
              background: 'var(--surface-1)',
              border: '1px solid var(--border-subtle)',
              color: tone && tone !== 'neutral' ? toneColor : 'var(--text-secondary)',
              fontSize: 9.5,
              fontWeight: 600,
              lineHeight: 1.35,
              fontVariantNumeric: 'tabular-nums',
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
            }}
          >
            {displayValue}
          </span>
        ) : null}
      </button></ExtensionQuickMenu>
    )
  }

  const Tag = interactive || items.length ? 'button' : 'span'
  const element = (
    <Tag
      {...(interactive || items.length ? { type: 'button' as const } : {})}
      className="prototype-extension-action"
      data-extension-widget={`${extension.id}:${widget.id}`}
      data-widget-variant={variant}
      aria-label={tooltip}
      data-hbs-tooltip={tooltip}
      onClick={onClick}
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: 5,
        height: 24,
        padding: '0 8px',
        borderRadius: 999,
        border: '1px solid var(--border-subtle)',
        background: active ? 'var(--selected)' : 'var(--surface-2)',
        color: active ? 'var(--text-primary)' : 'var(--text-secondary)',
        fontSize: 11.5,
        lineHeight: 1,
        whiteSpace: 'nowrap',
        cursor: interactive ? 'pointer' : 'default',
      }}
    >
      {primitive ?? (tone && tone !== 'neutral' ? (
        <span
          aria-hidden="true"
          style={{ width: 6, height: 6, borderRadius: '50%', background: toneColor, flex: 'none' }}
        />
      ) : showCustomIcon ? (
        <img
          src={activeIconUrl}
          alt=""
          aria-hidden="true"
          draggable={false}
          onError={() => setFailedIconUrl(activeIconUrl ?? null)}
          style={{ flex: 'none', width: 13, height: 13, borderRadius: 3, objectFit: 'cover', display: 'block' }}
        />
      ) : null)}
      {variant === 'pill' || variant === 'meter' || !displayValue ? <span>{widget.label}</span> : null}
      {displayValue ? (
        <span
          data-extension-widget-value="true"
          style={{
            color: tone && tone !== 'neutral' ? toneColor : 'var(--text-tertiary)',
            fontWeight: 600,
            fontVariantNumeric: 'tabular-nums',
          }}
        >
          {displayValue}
        </span>
      ) : null}
    </Tag>
  )
  return items.length ? <ExtensionQuickMenu items={items} run={(item,anchor)=>runExtensionCommand(extension,item.command,navigate,anchor,context)}>{element}</ExtensionQuickMenu> : element
}

export function ExtensionActionButton({ extension, action, context, onAction, side, dispatch }: {
  dispatch?:(anchor:HTMLElement)=>void; extension: InstalledExtension; action: ExtensionActionContribution; context?: ActionContext; onAction?: () => void; side?: 'left' | 'right'
}) {
  const navigate = useNavigate()
  const location = useLocation()
  const isDark = useThemeOptional()?.resolvedThemePreset === 'dark'
  const activeIconUrl = resolveExtensionIconUrl(extension, isDark)
  const [failedIconUrl, setFailedIconUrl] = useState<string | null>(null)
  const rail = action.placement === 'activity-bar'
  const menu = action.placement === 'composer-menu'
  const panel = useWorkbenchStore((state) => state.workbenchPanel)
  const surface = panel.activeSurface ? panel.extensionViews?.[panel.activeSurface] : undefined
  const active =
    action.command.type === 'open-app'
    && (location.pathname === extensionAppPath(extension.id, action.command.appId)
      || (location.pathname === '/'
        && panel.open
        && surface?.extensionId === extension.id
        && surface.appId === action.command.appId))
  const showCustomIcon = Boolean(activeIconUrl && failedIconUrl !== activeIconUrl)
  // The source rail and context-header button geometry also owns contributed actions.
  return (
    <ExtensionQuickMenu key={JSON.stringify([extension.id,extension.installedAt,extension.version,context?.workspaceId,context?.draftScope,context?.sessionId])}
      items={action.quickActions} run={(item, anchor) => {
        runExtensionCommand(extension, item.command, navigate, anchor, context)
        onAction?.()
      }}><button
      type="button"
      role={menu ? 'menuitem' : undefined}
      className="prototype-extension-action"
      style={{
        position: 'relative',
        flex: 'none',
        width: menu ? '100%' : rail ? 34 : 24,
        height: menu ? 28 : rail ? 34 : 24,
        borderRadius: rail ? 8 : 7,
        display: 'flex',
        alignItems: 'center',
        justifyContent: menu ? 'flex-start' : 'center',
        gap: menu ? 7 : 0,
        padding: menu ? '0 9px' : 0,
        background: active ? 'var(--selected)' : 'transparent',
        color: active ? 'var(--text-primary)' : 'var(--text-tertiary)',
        cursor: 'pointer',
        fontSize: 12.5,
      }}
      aria-label={action.label}
      data-hbs-tooltip={action.description ?? action.label}
      onClick={event => {
        if(dispatch)dispatch(event.currentTarget)
        else runExtensionCommand(extension, action.command, navigate, event.currentTarget, context)
        onAction?.()
      }}
    >
      {active && rail && (
        <span
          aria-hidden="true"
          style={{
            position: 'absolute',
            ...(side === 'right' ? { right: -6 } : { left: -6 }),
            top: 9,
            width: 2.5,
            height: 16,
            borderRadius: 2,
            background: 'var(--accent)',
          }}
        />
      )}
      {rail && showCustomIcon && activeIconUrl && action.iconMode === 'mask' ? <RailMask url={activeIconUrl} /> : showCustomIcon ? (
        <img
          src={activeIconUrl}
          alt=""
          aria-hidden="true"
          draggable={false}
          onError={() => setFailedIconUrl(activeIconUrl ?? null)}
          style={{
            flex: 'none',
            width: rail ? 20 : 15,
            height: rail ? 20 : 15,
            borderRadius: rail ? 5 : 4,
            objectFit: 'cover',
            display: 'block',
          }}
        />
      ) : (
        <Puzzle size={rail ? 20 : 13} aria-hidden="true" />
      )}
      <span hidden={!menu}>{action.label}</span>
    </button></ExtensionQuickMenu>
  )
}
