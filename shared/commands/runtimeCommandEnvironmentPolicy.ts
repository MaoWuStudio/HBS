// SPDX-License-Identifier: MPL-2.0
export type RuntimeCommandEnvironmentRefClass =
  | 'host_non_secret'
  | 'host_unmanaged'
  | 'sensitive_rejected'
  | 'forbidden_injection'

const SAFE_HOST_NON_SECRET_REFS = new Set([
  'CI',
  'COLORTERM',
  'FORCE_COLOR',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'LC_MESSAGES',
  'NO_COLOR',
  'RUST_BACKTRACE',
  'TERM',
  'TZ',
])

export const RUNTIME_COMMAND_FORBIDDEN_ENVIRONMENT_REF_EXACT = Object.freeze([
  'ALL_PROXY',
  'ANT_OPTS',
  'APPDATA',
  'AR',
  'AS',
  'BASH_ENV',
  'BROWSER',
  'CARGO_ENCODED_RUSTFLAGS',
  'COMSPEC',
  'CARGO_HOME',
  'CARGO_MAKEFLAGS',
  'CARGO_TARGET_DIR',
  'CC',
  'CFLAGS',
  'CLASSPATH',
  'CMAKE_GENERATOR_INSTANCE',
  'CMAKE_PREFIX_PATH',
  'CMAKE_TOOLCHAIN_FILE',
  'COMPILER_PATH',
  'CPATH',
  'CPPFLAGS',
  'CPLUS_INCLUDE_PATH',
  'C_INCLUDE_PATH',
  'CXX',
  'CXXFLAGS',
  'CYGWIN_TESTING',
  'DOTNET_STARTUP_HOOKS',
  'EDITOR',
  'ELECTRON_RUN_AS_NODE',
  'ENV',
  'GIT_ASKPASS',
  'GIT_EDITOR',
  'GIT_EXTERNAL_DIFF',
  'GIT_EXEC_PATH',
  'GIT_PAGER',
  'GIT_SEQUENCE_EDITOR',
  'GIT_SSH',
  'GIT_SSH_COMMAND',
  'GIT_TEMPLATE_DIR',
  'GCC_EXEC_PREFIX',
  'GNUMAKEFLAGS',
  'HOME',
  'HOMEDRIVE',
  'HOMEPATH',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'GOENV',
  'GOFLAGS',
  'GOROOT',
  'GOTOOLDIR',
  'GOTOOLCHAIN',
  'GOWORK',
  'GRADLE_OPTS',
  'JAVA_HOME',
  'JAVA_TOOL_OPTIONS',
  'JDK_JAVA_OPTIONS',
  'LD_LIBRARY_PATH',
  'LD_PRELOAD',
  'LDFLAGS',
  'LIBRARY_PATH',
  'LD',
  'LESSCLOSE',
  'LESSOPEN',
  'LOCALAPPDATA',
  'LUA_CPATH',
  'LUA_INIT',
  'LUA_PATH',
  'MAKEFLAGS',
  'MAKEFILES',
  'MANPAGER',
  'MAVEN_OPTS',
  'MFLAGS',
  'NODE_OPTIONS',
  'NODE_PATH',
  'NO_PROXY',
  'OBJCOPY',
  'OBJC_INCLUDE_PATH',
  'OPENSSL_CONF',
  'OPENSSL_MODULES',
  'PAGER',
  'PATH',
  'PATHEXT',
  'PERL5OPT',
  'PERL5DB',
  'PERL5LIB',
  'PHPRC',
  'PHP_INI_SCAN_DIR',
  'PKG_CONFIG',
  'PROMPT_COMMAND',
  'PSMODULEPATH',
  'PYTHONHOME',
  'PYTHONPATH',
  'PYTHONSTARTUP',
  'RUBYOPT',
  'RUBYLIB',
  'RANLIB',
  'RUSTC',
  'RUSTC_BOOTSTRAP',
  'RUSTC_WRAPPER',
  'RUSTC_WORKSPACE_WRAPPER',
  'RUSTDOC',
  'RUSTDOCFLAGS',
  'RUSTFLAGS',
  'RUSTUP_HOME',
  'RUSTUP_TOOLCHAIN',
  'SSH_ASKPASS',
  'SBT_OPTS',
  'SHELL',
  'STRIP',
  'SYSTEMROOT',
  'TEMP',
  'TMP',
  'USERDOMAIN',
  'USERDOMAIN_ROAMINGPROFILE',
  'USERNAME',
  'USERPROFILE',
  'VIRTUAL_ENV',
  'VISUAL',
  'WINDIR',
  'ZDOTDIR',
  '_JAVA_OPTIONS',
])

export const RUNTIME_COMMAND_FORBIDDEN_ENVIRONMENT_REF_PREFIXES = Object.freeze([
  'BASH_FUNC_',
  'BUN_',
  'CARGO_BUILD_',
  'CARGO_TARGET_',
  'CCACHE_',
  'COMPLUS_',
  'CONDA_',
  'COREPACK_',
  'CORECLR_',
  'COR_',
  'DISTCC_',
  'DOTNET_',
  'DYLD_',
  'GIT_',
  'GIT_CONFIG',
  'GRADLE_',
  'ICECC_',
  'LD_',
  'MAVEN_',
  'MSBUILD',
  'NODE_',
  'NUGET_',
  'NPM_CONFIG_',
  'PERL',
  'PNPM_',
  'PYTHON',
  'RUBY',
  'SCCACHE_',
  'YARN_',
])

export const RUNTIME_COMMAND_FORBIDDEN_ENVIRONMENT_REF_SUFFIXES = Object.freeze([
  '_PROXY',
])

const FORBIDDEN_INJECTION_REFS = new Set(RUNTIME_COMMAND_FORBIDDEN_ENVIRONMENT_REF_EXACT)

export function classifyRuntimeCommandEnvironmentRef(
  value: string,
): RuntimeCommandEnvironmentRefClass {
  const key = value.toUpperCase()
  if (
    FORBIDDEN_INJECTION_REFS.has(key)
    || RUNTIME_COMMAND_FORBIDDEN_ENVIRONMENT_REF_PREFIXES.some((prefix) => key.startsWith(prefix))
    || RUNTIME_COMMAND_FORBIDDEN_ENVIRONMENT_REF_SUFFIXES.some((suffix) => key.endsWith(suffix))
  ) {
    return 'forbidden_injection'
  }
  if (SAFE_HOST_NON_SECRET_REFS.has(key)) return 'host_non_secret'
  return isRuntimeCommandSensitiveEnvironmentRef(key)
    ? 'sensitive_rejected'
    : 'host_unmanaged'
}

export function isRuntimeCommandSensitiveEnvironmentRef(value: string): boolean {
  return /(?:API_?KEY|AUTH|BEARER|COOKIE|CREDENTIAL|KEY|PASS(?:WORD)?|PRIVATE|SECRET|SESSION|TOKEN)/
    .test(value.toUpperCase())
}
/**
 * Value-free names synthesized by the HBS restricted Command runtime on Windows.
 * PATH/PATHEXT and Host-bound baseline/ref names are projected separately.
 * Keep this list synchronized with the Host command environment builder.
 */
export const RUNTIME_COMMAND_HBS_RESTRICTED_RUNTIME_MANAGED_ENVIRONMENT_KEYS = Object.freeze([
  'APPDATA',
  'CARGO_HOME',
  'CARGO_MAKEFLAGS',
  'ComSpec',
  'HOME',
  'HOMEDRIVE',
  'HOMEPATH',
  'LOCALAPPDATA',
  'SystemRoot',
  'TEMP',
  'TMP',
  'USERDOMAIN',
  'USERNAME',
  'USERPROFILE',
  'WINDIR',
] as const)

/** Host-only namespace isolation switch for an identity-pinned MSYS image. */
export const RUNTIME_COMMAND_HBS_RESTRICTED_MSYS_RUNTIME_MANAGED_ENVIRONMENT_KEYS = Object.freeze([
  ...RUNTIME_COMMAND_HBS_RESTRICTED_RUNTIME_MANAGED_ENVIRONMENT_KEYS,
  'CYGWIN_TESTING',
] as const)
