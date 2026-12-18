// SPDX-License-Identifier: MPL-2.0 AND Apache-2.0
// Modified by HBS. OpenAI Codex portions retain Apache-2.0, HBS changes use MPL-2.0.
// Upstream: codex-rs/shell-command/src/command_safety/powershell_parser.ps1.
// HBS embedded and modified the script for explicit module loading and managed parser processes.
// See third_party/openai-codex/ for the revision, LICENSE and NOTICE.
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'

/*
 * Behavior port of stable rust-v0.148.0
 * shell-command/src/command_safety/powershell_parser.ps1. Stable keeps one
 * parser process alive. HBS likewise serializes requests through one parser per
 * selected PowerShell executable. Parser startup failure, parse failure, and
 * unsupported AST shapes return no commands, which makes the caller evaluate
 * the complete shell argv.
 */
const POWERSHELL_PARSER_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
# JSON is the only external cmdlet dependency; avoid cold automatic module discovery before approval.
$PSModuleAutoLoadingPreference = 'None'
Import-Module ($PSHOME + '\Modules\Microsoft.PowerShell.Utility\Microsoft.PowerShell.Utility.psd1')

$utf8 = [System.Text.UTF8Encoding]::new($false)
$stdin = [System.IO.StreamReader]::new([Console]::OpenStandardInput(), $utf8, $false)
$stdout = [System.IO.StreamWriter]::new([Console]::OpenStandardOutput(), $utf8)
$stdout.AutoFlush = $true

function Invoke-ParseRequest {
    param($RequestId, $Source)

    $tokens = $null
    $errors = $null
    $ast = $null
    try {
        $ast = [System.Management.Automation.Language.Parser]::ParseInput(
            $Source,
            [ref]$tokens,
            [ref]$errors
        )
    } catch {
        return @{ id = $RequestId; status = 'parse_failed' }
    }

    if ($errors.Count -gt 0) {
        return @{ id = $RequestId; status = 'parse_errors' }
    }

    $cleanBlock = $ast.PSObject.Properties['CleanBlock']
    if (
        $ast.ParamBlock -ne $null -or
        $ast.DynamicParamBlock -ne $null -or
        $ast.BeginBlock -ne $null -or
        $ast.ProcessBlock -ne $null -or
        ($cleanBlock -ne $null -and $cleanBlock.Value -ne $null) -or
        $ast.UsingStatements.Count -gt 0 -or
        $ast.EndBlock.Traps.Count -gt 0
    ) {
        return @{ id = $RequestId; status = 'unsupported' }
    }

    foreach ($token in $tokens) {
        if ($token.Text -eq '--%') {
            return @{ id = $RequestId; status = 'unsupported' }
        }
    }

    $commands = [System.Collections.ArrayList]::new()
    foreach ($statement in $ast.EndBlock.Statements) {
        if (-not (Add-CommandsFromPipelineBase $statement $commands)) {
            $commands = $null
            break
        }
    }

    if ($commands -ne $null) {
        $normalized = [System.Collections.ArrayList]::new()
        foreach ($cmd in $commands) {
            if ($cmd -is [string]) {
                $null = $normalized.Add(@($cmd))
                continue
            }
            if ($cmd -is [System.Array] -or $cmd -is [System.Collections.IEnumerable]) {
                $null = $normalized.Add(@($cmd))
                continue
            }
            $normalized = $null
            break
        }
        $commands = $normalized
    }

    if ($commands -eq $null) {
        return @{ id = $RequestId; status = 'unsupported' }
    }

    return @{ id = $RequestId; status = 'ok'; commands = $commands }
}

function Write-Response {
    param($Response)
    $stdout.WriteLine(($Response | ConvertTo-Json -Compress -Depth 3))
}

function Convert-CommandElement {
    param($element)

    if ($element -is [System.Management.Automation.Language.StringConstantExpressionAst]) {
        return @($element.Value)
    }
    if ($element -is [System.Management.Automation.Language.ExpandableStringExpressionAst]) {
        if ($element.NestedExpressions.Count -gt 0) {
            return $null
        }
        return @($element.Value)
    }
    if ($element -is [System.Management.Automation.Language.ConstantExpressionAst]) {
        return @($element.Value.ToString())
    }
    if ($element -is [System.Management.Automation.Language.CommandParameterAst]) {
        if ($element.Argument -eq $null) {
            return @('-' + $element.ParameterName)
        }
        if ($element.Argument -is [System.Management.Automation.Language.StringConstantExpressionAst]) {
            return @('-' + $element.ParameterName, $element.Argument.Value)
        }
        if ($element.Argument -is [System.Management.Automation.Language.ConstantExpressionAst]) {
            return @('-' + $element.ParameterName, $element.Argument.Value.ToString())
        }
        return $null
    }
    return $null
}

function Convert-PipelineElement {
    param($element)

    if ($element -is [System.Management.Automation.Language.CommandAst]) {
        if ($element.Redirections.Count -gt 0) {
            return $null
        }
        if (
            $element.InvocationOperator -ne $null -and
            $element.InvocationOperator -ne [System.Management.Automation.Language.TokenKind]::Unknown
        ) {
            return $null
        }
        $parts = @()
        foreach ($commandElement in $element.CommandElements) {
            $converted = Convert-CommandElement $commandElement
            if ($converted -eq $null) {
                return $null
            }
            $parts += $converted
        }
        return $parts
    }

    if ($element -is [System.Management.Automation.Language.CommandExpressionAst]) {
        if ($element.Redirections.Count -gt 0) {
            return $null
        }
        if ($element.Expression -is [System.Management.Automation.Language.ParenExpressionAst]) {
            $innerPipeline = $element.Expression.Pipeline
            if ($innerPipeline -and $innerPipeline.PipelineElements.Count -eq 1) {
                return Convert-PipelineElement $innerPipeline.PipelineElements[0]
            }
        }
        return $null
    }
    return $null
}

function Add-CommandsFromPipelineAst {
    param($pipeline, $commands)
    if ($pipeline.PipelineElements.Count -eq 0) {
        return $false
    }
    foreach ($element in $pipeline.PipelineElements) {
        $words = Convert-PipelineElement $element
        if ($words -eq $null -or $words.Count -eq 0) {
            return $false
        }
        $null = $commands.Add($words)
    }
    return $true
}

function Add-CommandsFromPipelineChain {
    param($chain, $commands)
    if (-not (Add-CommandsFromPipelineBase $chain.LhsPipelineChain $commands)) {
        return $false
    }
    if (-not (Add-CommandsFromPipelineAst $chain.RhsPipeline $commands)) {
        return $false
    }
    return $true
}

function Add-CommandsFromPipelineBase {
    param($pipeline, $commands)
    if ($pipeline -is [System.Management.Automation.Language.PipelineAst]) {
        return Add-CommandsFromPipelineAst $pipeline $commands
    }
    if ($pipeline.GetType().FullName -eq 'System.Management.Automation.Language.PipelineChainAst') {
        return Add-CommandsFromPipelineChain $pipeline $commands
    }
    return $false
}

while (($requestLine = $stdin.ReadLine()) -ne $null) {
    $request = $null
    try {
        $request = $requestLine | ConvertFrom-Json
    } catch {
        Write-Response @{ id = $null; status = 'parse_failed' }
        continue
    }

    $requestId = $request.id
    $payload = $request.payload
    if ([string]::IsNullOrEmpty($payload)) {
        Write-Response @{ id = $requestId; status = 'parse_failed' }
        continue
    }

    try {
        $source =
            [System.Text.Encoding]::Unicode.GetString(
                [System.Convert]::FromBase64String($payload)
            )
    } catch {
        Write-Response @{ id = $requestId; status = 'parse_failed' }
        continue
    }

    Write-Response (Invoke-ParseRequest -RequestId $requestId -Source $source)
}
`.trimStart()

const ENCODED_PARSER_SCRIPT = Buffer.from(POWERSHELL_PARSER_SCRIPT, 'utf16le').toString('base64')

type ParsedPowerShellCommands = readonly (readonly string[])[]

interface PendingParse {
  readonly id: number
  readonly resolve: (commands: ParsedPowerShellCommands | undefined) => void
  readonly reject: (error: Error) => void
}

function hasOnlyKeys(record: Readonly<Record<string, unknown>>, allowed: readonly string[]) {
  const keys = Object.keys(record)
  return keys.length <= allowed.length && keys.every((key) => allowed.includes(key))
}

function validCommands(value: unknown): ParsedPowerShellCommands | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined
  const commands: string[][] = []
  for (const command of value) {
    if (!Array.isArray(command)
      || command.length === 0
      || command.some((word) => typeof word !== 'string' || word.length === 0)) {
      return undefined
    }
    commands.push([...command] as string[])
  }
  return Object.freeze(commands.map((command) => Object.freeze(command)))
}

function setStreamReferenced(stream: unknown, referenced: boolean) {
  const candidate = stream as { ref?: () => void; unref?: () => void }
  if (referenced) candidate.ref?.()
  else candidate.unref?.()
}

function parseResponseLine(
  line: string,
  requestId: number,
): ParsedPowerShellCommands | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(line) as unknown
  } catch {
    throw new Error('hbs_powershell_parser_response_invalid')
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('hbs_powershell_parser_response_invalid')
  }
  const response = parsed as Record<string, unknown>
  if (!hasOnlyKeys(response, ['id', 'status', 'commands']) || response.id !== requestId) {
    throw new Error('hbs_powershell_parser_response_invalid')
  }
  if (response.status !== 'ok') return undefined
  const commands = validCommands(response.commands)
  if (!commands) throw new Error('hbs_powershell_parser_response_invalid')
  return commands
}

class HbsPowerShellAstParserProcess {
  private readonly child: ChildProcessWithoutNullStreams
  private nextRequestId = 0
  private stdoutBuffer = ''
  private pending: PendingParse | undefined
  private queue: Promise<void> = Promise.resolve()
  private closed = false

  constructor(executable: string) {
    this.child = spawn(executable, [
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-EncodedCommand',
      ENCODED_PARSER_SCRIPT,
    ], {
      windowsHide: true,
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    this.child.stderr.resume()
    this.child.stdout.setEncoding('utf8')
    this.child.stdout.on('data', (chunk: string) => {
      this.stdoutBuffer += chunk
      this.drainResponse()
    })
    this.child.once('error', () => this.fail())
    this.child.once('exit', () => this.fail())
    this.child.unref()
    this.setReferenced(false)
  }

  parse(source: string): Promise<ParsedPowerShellCommands | undefined> {
    const operation = this.queue.then(() => this.request(source))
    this.queue = operation.then(() => undefined, () => undefined)
    return operation
  }

  dispose() {
    if (this.closed) return
    this.closed = true
    this.fail()
    try { this.child.kill() } catch { /* child is already terminal */ }
  }

  private request(source: string): Promise<ParsedPowerShellCommands | undefined> {
    if (this.closed || this.pending) {
      return Promise.reject(new Error('hbs_powershell_parser_unavailable'))
    }
    this.setReferenced(true)
    const id = this.nextRequestId
    this.nextRequestId = (this.nextRequestId + 1) % Number.MAX_SAFE_INTEGER
    return new Promise((resolve, reject) => {
      this.pending = { id, resolve, reject }
      const request = JSON.stringify({
        id,
        payload: Buffer.from(source, 'utf16le').toString('base64'),
      }) + '\n'
      this.child.stdin.write(request, 'utf8', (error) => {
        if (error) this.fail(error)
      })
      this.drainResponse()
    })
  }

  private drainResponse() {
    const pending = this.pending
    if (!pending) return
    const newline = this.stdoutBuffer.indexOf('\n')
    if (newline < 0) return
    const line = this.stdoutBuffer.slice(0, newline).replace(/\r$/u, '')
    this.stdoutBuffer = this.stdoutBuffer.slice(newline + 1)
    this.pending = undefined
    this.setReferenced(false)
    try {
      pending.resolve(parseResponseLine(line, pending.id))
    } catch (error) {
      pending.reject(error instanceof Error
        ? error
        : new Error('hbs_powershell_parser_response_invalid'))
    }
  }

  private fail(error = new Error('hbs_powershell_parser_unavailable')) {
    const pending = this.pending
    this.pending = undefined
    this.closed = true
    this.setReferenced(false)
    pending?.reject(error)
  }

  private setReferenced(referenced: boolean) {
    setStreamReferenced(this.child.stdin, referenced)
    setStreamReferenced(this.child.stdout, referenced)
    setStreamReferenced(this.child.stderr, referenced)
  }
}

const parserProcesses = new Map<string, HbsPowerShellAstParserProcess>()

/** Returns stable AST-lowered commands; unsupported/failed parses return undefined. */
export async function tryParseHbsPowerShellAstCommands(
  executable: string,
  source: string,
): Promise<ParsedPowerShellCommands | undefined> {
  for (let attempt = 0; attempt <= 1; attempt += 1) {
    let parser = parserProcesses.get(executable)
    if (!parser) {
      try {
        parser = new HbsPowerShellAstParserProcess(executable)
        parserProcesses.set(executable, parser)
      } catch {
        return undefined
      }
    }
    try {
      return await parser.parse(source)
    } catch {
      if (parserProcesses.get(executable) === parser) parserProcesses.delete(executable)
      parser.dispose()
    }
  }
  return undefined
}

export function shutdownHbsPowerShellAstParsers() {
  for (const parser of parserProcesses.values()) parser.dispose()
  parserProcesses.clear()
}
