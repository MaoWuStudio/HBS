// SPDX-License-Identifier: MPL-2.0
import { Component, type ErrorInfo, type ReactNode } from 'react'
import { detectAppLocale, normalizeLocale, translate } from '@shared/i18n/core'
import './WorkbenchErrorBoundary.css'
import { reportRendererFault } from '@/shared/rendererFaults'
import { DiagnosticExportButton } from './DiagnosticExportButton'

export interface WorkbenchErrorBoundaryProps {
  readonly children: ReactNode
  readonly boundaryName?: string
  readonly resetKeys?: readonly unknown[]
  readonly onReset?: () => void
  readonly onError?: (error: Error, errorInfo: ErrorInfo) => void
  readonly fallbackRender?: (input: { error: Error; reset: () => void }) => ReactNode
}

interface WorkbenchErrorBoundaryState {
  readonly error: Error | null
}

function resolveBoundaryCopy() {
  const docLocale = typeof document !== 'undefined' ? normalizeLocale(document.documentElement?.lang) : null
  const candidates = typeof navigator !== 'undefined'
    ? (Array.isArray(navigator.languages) && navigator.languages.length > 0
        ? navigator.languages
        : [navigator.language])
    : []
  const locale = docLocale ?? detectAppLocale(candidates)
  return {
    title: translate(locale, 'errorBoundary.title'),
    description: translate(locale, 'errorBoundary.description'),
    retry: translate(locale, 'errorBoundary.retry'),
  }
}

function resetKeysChanged(
  previous: readonly unknown[] | undefined,
  next: readonly unknown[] | undefined,
): boolean {
  if (previous === next) return false
  if (!previous || !next || previous.length !== next.length) return true
  for (let index = 0; index < previous.length; index += 1) {
    if (!Object.is(previous[index], next[index])) return true
  }
  return false
}

export class WorkbenchErrorBoundary extends Component<
  WorkbenchErrorBoundaryProps,
  WorkbenchErrorBoundaryState
> {
  override state: WorkbenchErrorBoundaryState = { error: null }

  static getDerivedStateFromError(error: unknown): WorkbenchErrorBoundaryState {
    return {
      error: error instanceof Error ? error : new Error(String(error)),
    }
  }

  override componentDidCatch(error: Error, errorInfo: ErrorInfo): void {
    const scope = this.props.boundaryName ?? 'workbench'
    reportRendererFault('boundary', error, { boundary: scope })
    console.error(`[WorkbenchErrorBoundary:${scope}]`, error, errorInfo)
    this.props.onError?.(error, errorInfo)
  }

  override componentDidUpdate(prevProps: WorkbenchErrorBoundaryProps): void {
    if (this.state.error && resetKeysChanged(prevProps.resetKeys, this.props.resetKeys)) {
      this.setState({ error: null })
    }
  }

  private readonly handleReset = (): void => {
    this.setState({ error: null })
    this.props.onReset?.()
  }

  override render(): ReactNode {
    const { error } = this.state
    if (!error) {
      return this.props.children
    }
    if (this.props.fallbackRender) {
      return this.props.fallbackRender({ error, reset: this.handleReset })
    }
    const copy = resolveBoundaryCopy()
    return (
      <div
        className="workbench-error-boundary"
        role="alert"
        data-boundary-name={this.props.boundaryName ?? 'workbench'}
      >
        <div className="workbench-error-boundary__card">
          <strong className="workbench-error-boundary__title">{copy.title}</strong>
          <p className="workbench-error-boundary__description">{copy.description}</p>
          {error.message && (
            <pre className="workbench-error-boundary__detail">{error.message}</pre>
          )}
          <div className="workbench-error-boundary__actions">
            <button
              type="button"
              className="workbench-error-boundary__retry"
              onClick={this.handleReset}
            >
              {copy.retry}
            </button>
            <DiagnosticExportButton target={{ kind: 'recent' }} />
          </div>
        </div>
      </div>
    )
  }
}
