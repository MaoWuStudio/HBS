// SPDX-License-Identifier: MPL-2.0
import { describe, expect, it } from 'vitest'

import {
  HBS_BUILT_IN_PERMISSION_PROFILE_DANGER_FULL_ACCESS,
  HBS_BUILT_IN_PERMISSION_PROFILE_READ_ONLY,
  HBS_BUILT_IN_PERMISSION_PROFILE_WORKSPACE,
  compileHbsPermissionProfileCatalog,
} from './command-sandbox-profile-catalog'
import {
  materializeHbsTargetShellEnvironment,
  normalizeHbsShellEnvironmentPolicy,
} from './shell-environment-policy'

const CWD = String.raw`C:\workspace`

function compile(catalog: unknown, selectedProfileId?: string) {
  return compileHbsPermissionProfileCatalog({ catalog, policyCwd: CWD, selectedProfileId })
}

describe('PermissionProfile catalog compiler', () => {
  it('compiles the three reserved built-ins without a user catalog entry', () => {
    const catalog = { default_permissions: HBS_BUILT_IN_PERMISSION_PROFILE_WORKSPACE, permissions: {} }
    const workspace = compile(catalog)
    const readOnly = compile(catalog, HBS_BUILT_IN_PERMISSION_PROFILE_READ_ONLY)
    const fullAccess = compile(catalog, HBS_BUILT_IN_PERMISSION_PROFILE_DANGER_FULL_ACCESS)

    expect(workspace).toMatchObject({
      status: 'compiled',
      profileId: ':workspace',
      permissionProfile: { type: 'managed', network: 'restricted' },
    })
    if (workspace.status === 'compiled' && workspace.permissionProfile.type === 'managed') {
      expect(workspace.permissionProfile.file_system).toMatchObject({
        type: 'restricted',
        entries: expect.arrayContaining([
          { path: { type: 'special', value: { kind: 'root' } }, access: 'read' },
          { path: { type: 'special', value: { kind: 'project_roots' } }, access: 'write' },
          { path: { type: 'special', value: { kind: 'tmpdir' } }, access: 'write' },
          {
            path: { type: 'special', value: { kind: 'project_roots', subpath: '.git' } },
            access: 'read',
            missing_path_behavior: 'skip',
          },
        ]),
      })
      if (workspace.permissionProfile.file_system.type === 'restricted') {
        expect(workspace.permissionProfile.file_system.entries.slice(0, 4)).toEqual([
          { path: { type: 'special', value: { kind: 'root' } }, access: 'read' },
          { path: { type: 'special', value: { kind: 'project_roots' } }, access: 'write' },
          { path: { type: 'special', value: { kind: 'slash_tmp' } }, access: 'write' },
          { path: { type: 'special', value: { kind: 'tmpdir' } }, access: 'write' },
        ])
      }
    }
    expect(readOnly).toMatchObject({
      status: 'compiled',
      permissionProfile: {
        type: 'managed',
        file_system: {
          entries: [{ path: { type: 'special', value: { kind: 'root' } }, access: 'read' }],
        },
      },
    })
    expect(fullAccess).toMatchObject({
      status: 'compiled',
      permissionProfile: { type: 'disabled' },
    })
  })

  it('resolves parent-first inheritance, scoped descendants, roots, and network domains', () => {
    const result = compile({
      default_permissions: 'development',
      permissions: {
        base: {
          extends: ':read-only',
          filesystem: {
            ':workspace_roots': { '.cache': 'write', '.git': 'read' },
          },
          network: {
            enabled: true,
            domains: { 'EXAMPLE.COM': 'allow', 'blocked.example': 'deny' },
          },
        },
        development: {
          extends: 'base',
          workspace_roots: { '.': true, '..\\shared': false },
          filesystem: {
            glob_scan_max_depth: 4,
            ':workspace_roots': { '**\\*.secret': 'deny', '.git': 'read' },
          },
          network: { domains: { 'example.com': 'deny' } },
        },
      },
    })

    expect(result).toMatchObject({
      status: 'compiled',
      profileId: 'development',
      additionalWorkspaceRoots: [CWD],
      configuredNetworkProxyConfig: {
        enabled: true,
        domains: { 'example.com': 'deny', 'blocked.example': 'deny' },
      },
    })
    if (result.status === 'compiled' && result.permissionProfile.type === 'managed') {
      expect(result.permissionProfile.network).toBe('enabled')
      expect(result.permissionProfile.file_system).toMatchObject({
        type: 'restricted',
        glob_scan_max_depth: 4,
        entries: expect.arrayContaining([
          {
            path: { type: 'special', value: { kind: 'project_roots', subpath: '.cache' } },
            access: 'write',
          },
          {
            path: { type: 'glob_pattern', pattern: 'codex-project-roots://**\\*.secret' },
            access: 'deny',
          },
          {
            path: { type: 'special', value: { kind: 'project_roots', subpath: '.git' } },
            access: 'read',
          },
        ]),
      })
    }
  })

  it('rejects reserved user names, missing defaults, inheritance cycles, unknown keys, legacy wrappers, and non-deny globs', () => {
    expect(compile({
      default_permissions: 'safe',
      permissions: { ':workspace': {} },
    })).toMatchObject({ status: 'invalid', reasonCode: 'sandbox_permission_profile_catalog_invalid' })

    expect(compile({
      default_permissions: 'missing',
      permissions: {},
    })).toMatchObject({
      status: 'invalid',
      reasonCode: 'sandbox_permission_profile_invalid',
      details: ['undefined:missing'],
    })

    expect(compile({
      default_permissions: 'a',
      permissions: { a: { extends: 'b' }, b: { extends: 'a' } },
    })).toMatchObject({
      status: 'invalid',
      reasonCode: 'sandbox_permission_profile_invalid',
      details: ['cycle:a->b->a'],
    })

    expect(compile({
      default_permissions: 'bad',
      permissions: { bad: { filesystem: {}, surprise: true } },
    })).toMatchObject({ status: 'invalid', reasonCode: 'sandbox_permission_profile_catalog_invalid' })

    expect(compile({
      default_permissions: 'bad',
      permissions: { bad: { filesystem: { entries: { ':root': 'read' } } } },
    })).toMatchObject({ status: 'invalid' })

    expect(compile({
      default_permissions: 'bad',
      permissions: {
        bad: { filesystem: { [String.raw`C:\workspace\*\file.txt`]: 'write' } },
      },
    })).toMatchObject({ status: 'invalid', reasonCode: 'sandbox_permission_profile_invalid' })
  })

  it.each([
    '',
    '..',
    String.raw`..\outside`,
    String.raw`.\child`,
    String.raw`C:relative`,
    String.raw`C:\absolute`,
    String.raw`\\server\share`,
    String.raw`\\?\C:\device`,
  ])('rejects malformed scoped descendant %j', (subpath) => {
    const result = compile({
      default_permissions: 'bad',
      permissions: {
        bad: {
          filesystem: { ':workspace_roots': { [subpath]: 'read' } },
        },
      },
    })
    expect(result.status).toBe('invalid')
  })

  it('does not let a scoped absolute base escape through a parent subpath', () => {
    expect(compile({
      default_permissions: 'bad',
      permissions: {
        bad: {
          filesystem: {
            [String.raw`C:\safe`]: { [String.raw`..\outside`]: 'write' },
          },
        },
      },
    })).toMatchObject({ status: 'invalid', reasonCode: 'sandbox_permission_profile_invalid' })
  })

  it('normalizes Windows device drive and UNC filesystem bases, subtree shorthands, absolute deny globs, and none alias', () => {
    const deviceResult = compile({
      default_permissions: 'device-paths',
      permissions: {
        'device-paths': {
          filesystem: {
            [String.raw`\\?\C:\device-drive`]: 'read',
            [String.raw`\\.\C:\device-dot-drive`]: 'write',
            [String.raw`\\?\UNC\server\share\device-unc`]: 'read',
            [String.raw`\\.\UNC\server\share\device-dot-unc`]: 'write',
          },
        },
      },
    })
    expect(deviceResult.status).toBe('compiled')
    if (deviceResult.status === 'compiled'
      && deviceResult.permissionProfile.type === 'managed'
      && deviceResult.permissionProfile.file_system.type === 'restricted') {
      expect(deviceResult.permissionProfile.file_system.entries).toEqual(expect.arrayContaining([
        { path: { type: 'path', path: String.raw`C:\device-drive` }, access: 'read' },
        { path: { type: 'path', path: String.raw`C:\device-dot-drive` }, access: 'write' },
        { path: { type: 'path', path: String.raw`\\server\share\device-unc` }, access: 'read' },
        { path: { type: 'path', path: String.raw`\\server\share\device-dot-unc` }, access: 'write' },
      ]))
    }

    const subtreeResult = compile({
      default_permissions: 'subtrees',
      permissions: {
        subtrees: {
          filesystem: {
            [String.raw`C:\unscoped/**`]: 'write',
            ':workspace_roots': { 'nested/**': 'read' },
          },
        },
      },
    })
    expect(subtreeResult.status).toBe('compiled')
    if (subtreeResult.status === 'compiled'
      && subtreeResult.permissionProfile.type === 'managed'
      && subtreeResult.permissionProfile.file_system.type === 'restricted') {
      expect(subtreeResult.permissionProfile.file_system.entries).toEqual(expect.arrayContaining([
        { path: { type: 'path', path: String.raw`C:\unscoped` }, access: 'write' },
        {
          path: { type: 'special', value: { kind: 'project_roots', subpath: 'nested' } },
          access: 'read',
        },
      ]))
    }
    for (const filesystem of [
      { [String.raw`C:\unscoped\**`]: 'write' },
      { ':workspace_roots': { [String.raw`nested\**`]: 'read' } },
    ]) {
      expect(compile({
        default_permissions: 'bad-subtree',
        permissions: { 'bad-subtree': { filesystem } },
      })).toMatchObject({ status: 'invalid', reasonCode: 'sandbox_permission_profile_invalid' })
    }

    const absoluteGlob = String.raw`C:\workspace\secrets\**\*.env`
    const globResult = compile({
      default_permissions: 'deny-secrets',
      permissions: {
        'deny-secrets': { filesystem: { [absoluteGlob]: 'deny' } },
      },
    })
    expect(globResult.status).toBe('compiled')
    if (globResult.status === 'compiled'
      && globResult.permissionProfile.type === 'managed'
      && globResult.permissionProfile.file_system.type === 'restricted') {
      expect(globResult.permissionProfile.file_system.entries).toContainEqual({
        path: { type: 'glob_pattern', pattern: absoluteGlob },
        access: 'deny',
      })
    }

    expect(compile({
      default_permissions: 'legacy',
      permissions: { legacy: { filesystem: { ':root': 'none' } } },
    })).toMatchObject({
      status: 'compiled',
      permissionProfile: {
        type: 'managed',
        file_system: {
          entries: [{ path: { type: 'special', value: { kind: 'root' } }, access: 'deny' }],
        },
      },
    })
  })

  it('drops skip-only metadata guards when extending :workspace and honors subtree metadata overrides', () => {
    for (const ruleKey of ['.codex', '.codex/**'] as const) {
      const result = compile({
        default_permissions: 'development',
        permissions: {
          development: {
            extends: ':workspace',
            filesystem: {
              ':workspace_roots': {
                '**/*.env': 'deny',
                [ruleKey]: 'write',
              },
            },
          },
        },
      })
      expect(result.status).toBe('compiled')
      if (result.status !== 'compiled'
        || result.permissionProfile.type !== 'managed'
        || result.permissionProfile.file_system.type !== 'restricted') continue

      expect(result.permissionProfile.file_system.entries).toEqual(expect.arrayContaining([
        { path: { type: 'special', value: { kind: 'project_roots' } }, access: 'write' },
        { path: { type: 'special', value: { kind: 'project_roots', subpath: '.codex' } }, access: 'write' },
      ]))
      for (const metadataName of ['.git', '.agents', '.codex']) {
        expect(result.permissionProfile.file_system.entries).not.toContainEqual({
          path: { type: 'special', value: { kind: 'project_roots', subpath: metadataName } },
          access: 'read',
          missing_path_behavior: 'skip',
        })
      }
    }
  })

  it('normalizes and deeply merges the complete network table and rejects malformed MITM definitions', () => {
    const result = compile({
      default_permissions: 'child',
      permissions: {
        parent: {
          filesystem: { ':root': 'read' },
          network: {
            enabled: true,
            proxy_url: 'http://127.0.0.1:3128',
            enable_socks5: true,
            socks_url: 'http://127.0.0.1:8081',
            enable_socks5_udp: false,
            allow_upstream_proxy: false,
            dangerously_allow_non_loopback_proxy: false,
            dangerously_allow_all_unix_sockets: false,
            mode: 'limited',
            allow_local_binding: false,
            domains: {
              ' Example.COM.:443 ': 'allow',
              '[::1]:8080': 'deny',
            },
            unix_sockets: {
              '/tmp/old.sock': 'allow',
              '/var/run/docker.sock': 'allow',
            },
            mitm: {
              actions: {
                authorize: {
                  inject_request_headers: [{
                    name: 'authorization',
                    secret_env_var: 'OPENAI_API_KEY',
                  }],
                },
              },
              hooks: {
                api: {
                  host: 'api.example.com',
                  methods: ['POST'],
                  path_prefixes: ['/v1'],
                  query: { model: ['literal:gpt'] },
                  action: ['authorize'],
                },
              },
            },
          },
        },
        child: {
          extends: 'parent',
          network: {
            domains: { 'example.com': 'deny' },
            unix_sockets: { '/tmp/old.sock': 'deny' },
            mitm: {
              actions: {
                authorize: { strip_request_headers: ['x-old-auth'] },
              },
              hooks: {
                api: {
                  host: 'api.example.com',
                  methods: ['GET'],
                  path_prefixes: ['/v2'],
                  action: ['authorize'],
                },
              },
            },
          },
        },
      },
    })

    expect(result).toMatchObject({
      status: 'compiled',
      permissionProfile: { type: 'managed', network: 'enabled' },
      configuredNetworkProxyConfig: {
        enabled: true,
        proxy_url: 'http://127.0.0.1:3128',
        enable_socks5: true,
        socks_url: 'http://127.0.0.1:8081',
        enable_socks5_udp: false,
        allow_upstream_proxy: false,
        dangerously_allow_non_loopback_proxy: false,
        dangerously_allow_all_unix_sockets: false,
        mode: 'limited',
        allow_local_binding: false,
        domains: { '::1': 'deny', 'example.com': 'deny' },
        unix_sockets: {
          '/tmp/old.sock': 'deny',
          '/var/run/docker.sock': 'allow',
        },
        mitm: {
          actions: {
            authorize: {
              strip_request_headers: ['x-old-auth'],
              inject_request_headers: [],
            },
          },
          hooks: {
            api: {
              host: 'api.example.com',
              methods: ['GET'],
              path_prefixes: ['/v2'],
              query: { model: ['literal:gpt'] },
              headers: {},
              action: ['authorize'],
            },
          },
        },
      },
    })

    expect(compile({
      default_permissions: 'bad',
      permissions: {
        bad: {
          filesystem: { ':root': 'read' },
          network: { mitm: { actions: { empty: {} } } },
        },
      },
    })).toMatchObject({ status: 'invalid', reasonCode: 'sandbox_permission_profile_catalog_invalid' })

    expect(compile({
      default_permissions: 'bad',
      permissions: {
        bad: {
          filesystem: { ':root': 'read' },
          network: {
            mitm: {
              hooks: {
                empty: { host: 'example.com', methods: [], path_prefixes: [], action: [] },
              },
            },
          },
        },
      },
    })).toMatchObject({ status: 'invalid', reasonCode: 'sandbox_permission_profile_catalog_invalid' })
  })

  it('preserves forward-compatibility, glob, and empty-filesystem warnings', () => {
    const result = compile({
      default_permissions: 'future',
      permissions: {
        future: {
          filesystem: {
            ':future': 'read',
            ':future_scoped': { docs: 'write' },
            ':workspace_roots': { '**/*.env': 'deny' },
          },
        },
      },
    })

    expect(result.status).toBe('compiled')
    if (result.status !== 'compiled') return
    expect(result.warnings).toEqual([
      'Filesystem deny-read glob `:workspace_roots/**/*.env` uses `**`. Non-macOS sandboxing does not support unbounded `**` natively; set `glob_scan_max_depth` in this filesystem profile to cap Linux glob expansion and silence this warning, or enumerate explicit depths such as `*.env`, `*/*.env`, and `*/*/*.env`.',
      'Configured filesystem path `:future` is not recognized by this version of HBS and will be ignored. Upgrade HBS if this path is required.',
      'Configured filesystem path `:future_scoped` with nested entry `docs` is not recognized by this version of HBS and will be ignored. Upgrade HBS if this path is required.',
    ])
    expect(result.permissionProfile).toMatchObject({
      type: 'managed',
      file_system: {
        entries: expect.arrayContaining([
          { path: { type: 'special', value: { kind: 'unknown', path: ':future' } }, access: 'read' },
          {
            path: {
              type: 'special',
              value: { kind: 'unknown', path: ':future_scoped', subpath: 'docs' },
            },
            access: 'write',
          },
        ]),
      },
    })

    for (const profile of [{}, { filesystem: {} }]) {
      expect(compile({ default_permissions: 'empty', permissions: { empty: profile } })).toMatchObject({
        status: 'compiled',
        warnings: [
          'Permissions profile `empty` does not define any recognized filesystem entries for this version of HBS. Filesystem access will remain restricted. Upgrade HBS if this profile expects filesystem permissions.',
        ],
      })
    }
  })
})

describe('ShellEnvironmentPolicy normalization and target environment materialization', () => {
  it('defaults to the runnable core environment with inherited secrets filtered', () => {
    expect(normalizeHbsShellEnvironmentPolicy({})).toEqual({
      status: 'normalized',
      policy: {
        schemaVersion: 1,
        inherit: 'core',
        ignore_default_excludes: false,
        exclude: [],
        set: {},
        include_only: [],
        use_profile: false,
      },
    })
  })

  it.each([
    null,
    { inherit: 'host' },
    { exclude: '*' },
    { include_only: [null] },
    { set: { 'BAD=KEY': 'value' } },
    { set: { PATH: 'one', Path: 'two' } },
    { providerAuthority: true },
  ])('rejects malformed or authority-shaped policy input %#', (input) => {
    expect(normalizeHbsShellEnvironmentPolicy(input)).toEqual({
      status: 'rejected',
      reasonCode: 'hbs_shell_environment_policy_invalid',
    })
  })

  it('inherits only the runnable core by default and never inherits Host secrets', () => {
    const result = materializeHbsTargetShellEnvironment({
      policy: {},
      platform: 'win32',
      sourceEnvironment: {
        Path: 'C:\\SDK\\bin;C:\\Windows\\System32',
        PATHEXT: '.EXE;.CMD',
        SDK_ROOT: 'C:\\SDK',
        OPENAI_API_KEY: 'filtered',
        GITHUB_TOKEN: 'filtered',
        CLIENT_SECRET: 'filtered',
        DATABASE_PASSWORD: 'filtered',
        CLOUD_CREDENTIAL: 'filtered',
        AUTH_HEADER: 'filtered',
        SESSION_COOKIE: 'filtered',
        'ProgramFiles(x86)': 'C:\\Program Files (x86)',
      },
    })

    expect(result).toMatchObject({ status: 'materialized' })
    if (result.status !== 'materialized') return
    expect(result.environment).toEqual({
      Path: 'C:\\SDK\\bin;C:\\Windows\\System32',
      PATHEXT: '.EXE;.CMD',
      'ProgramFiles(x86)': 'C:\\Program Files (x86)',
    })
  })

  it.each(['win32', 'linux'] as const)('inherits credential-free proxy addresses on %s', (platform) => {
    const env = materializeHbsTargetShellEnvironment({
      policy: {},
      platform,
      sourceEnvironment: {
        HTTP_PROXY: 'http://127.0.0.1:7890',
        http_proxy: 'http://alternate:8080',
        ALL_PROXY: 'socks5://127.0.0.1:7890',
        https_proxy: 'https://user:password@proxy',
        no_proxy: 'localhost,127.0.0.1,.internal',
      },
    })
    expect(env).toMatchObject({
      status: 'materialized',
      environment: {
        HTTP_PROXY: 'http://127.0.0.1:7890',
        ALL_PROXY: 'socks5://127.0.0.1:7890',
        no_proxy: 'localhost,127.0.0.1,.internal',
      },
    })
    if (env.status !== 'materialized') throw new Error(env.reasonCode)
    expect(env.environment.http_proxy).toBe(platform === 'linux' ? 'http://alternate:8080' : undefined)
    expect(env.environment.https_proxy).toBeUndefined()
  })

  it('retains offline sandbox proxy defaults when inherited proxies are unavailable', () => {
    const env = materializeHbsTargetShellEnvironment({
      policy: {},
      platform: 'win32',
      inheritProxyEnvironment: false,
      sourceEnvironment: { http_proxy: 'http://local:7890', NO_PROXY: '*' },
    })
    expect(env).toMatchObject({ status: 'materialized', environment: { PATHEXT: expect.any(String) } })
    if (env.status === 'materialized') expect(Object.keys(env.environment)).toEqual(['PATHEXT'])
  })

  it('matches Windows core names and wildcard filters case-insensitively and preserves inherit:none PATH/PATHEXT', () => {
    const core = materializeHbsTargetShellEnvironment({
      policy: {
        inherit: 'core',
        ignore_default_excludes: true,
        exclude: ['*profile'],
      },
      platform: 'win32',
      sourceEnvironment: {
        path: 'C:\\Windows\\System32',
        AppData: 'C:\\Users\\owner\\AppData\\Roaming',
        USERPROFILE: 'C:\\Users\\owner',
        SDK_ROOT: 'C:\\SDK',
      },
    })
    expect(core).toMatchObject({ status: 'materialized' })
    if (core.status === 'materialized') {
      expect(core.environment.path).toBe('C:\\Windows\\System32')
      expect(core.environment.AppData).toBe('C:\\Users\\owner\\AppData\\Roaming')
      expect(core.environment.USERPROFILE).toBeUndefined()
      expect(core.environment.SDK_ROOT).toBeUndefined()
      expect(core.environment.PATHEXT).toBe('.COM;.EXE;.BAT;.CMD')
    }

    const none = materializeHbsTargetShellEnvironment({
      policy: {
        inherit: 'none',
        ignore_default_excludes: true,
        exclude: [],
        set: {},
        include_only: [],
      },
      platform: 'win32',
      sourceEnvironment: {
        Path: 'C:\\HostTools',
        pathext: '.EXE;.BAT',
        SECRET: 'not inherited',
      },
    })
    expect(none).toMatchObject({ status: 'materialized' })
    if (none.status === 'materialized') {
      expect(none.environment).toEqual({
        Path: 'C:\\HostTools',
        pathext: '.EXE;.BAT',
      })
    }
  })

  it('filters conventional inherited credentials before explicit Host set entries', () => {
    const result = materializeHbsTargetShellEnvironment({
      policy: {
        inherit: 'all',
        ignore_default_excludes: false,
        exclude: ['DROP_*'],
        set: {
          BUILD_TOKEN: 'Host-configured-value',
          KEEP_SET: 'set-value',
        },
        include_only: ['PATH', 'KEEP_*', 'BUILD_TOKEN'],
      },
      platform: 'win32',
      sourceEnvironment: {
        PATH: 'C:\\Windows\\System32',
        SERVICE_API_KEY: 'filtered',
        ACCESS_TOKEN: 'filtered',
        CLIENT_SECRET: 'filtered',
        DATABASE_PASSWORD: 'filtered',
        CLOUD_CREDENTIAL: 'filtered',
        AUTH_HEADER: 'filtered',
        BROWSER_COOKIE: 'filtered',
        SESSION_ID: 'filtered',
        PRIVATE_CERTIFICATE: 'filtered',
        BUILD_TOKEN: 'inherited-value-must-not-win',
        DROP_THIS: 'filtered',
        KEEP_SOURCE: 'source-value',
      },
    })

    expect(result).toMatchObject({ status: 'materialized' })
    if (result.status !== 'materialized') return
    expect(result.environment).toEqual({
      BUILD_TOKEN: 'Host-configured-value',
      KEEP_SET: 'set-value',
      KEEP_SOURCE: 'source-value',
      PATH: 'C:\\Windows\\System32',
      PATHEXT: '.COM;.EXE;.BAT;.CMD',
    })
  })

  it('rejects ambiguous Windows case variants and imposes no Host-only entry-count ceiling', () => {
    expect(materializeHbsTargetShellEnvironment({
      policy: {},
      platform: 'win32',
      sourceEnvironment: { PATH: 'one', Path: 'two' },
    })).toEqual({
      status: 'rejected',
      reasonCode: 'hbs_shell_environment_source_invalid',
    })

    const sourceEnvironment = Object.fromEntries(
      Array.from({ length: 1_100 }, (_, index) => [`HBS_PARITY_${index}`, String(index)]),
    )
    const result = materializeHbsTargetShellEnvironment({
      policy: { inherit: 'all', ignore_default_excludes: true },
      platform: 'win32',
      sourceEnvironment,
    })
    expect(result.status).toBe('materialized')
    if (result.status !== 'materialized') return
    expect(Object.keys(result.environment).length).toBe(1_101)
  })
})
