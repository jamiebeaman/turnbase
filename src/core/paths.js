'use strict';

const os = require('node:os');
const path = require('node:path');

/**
 * Resolves where Turnbase keeps its data and config, in three tiers:
 *
 *   1. TURNBASE_DATA_DIR  - a single folder for everything (data + config),
 *                           for anyone who'd rather have one portable
 *                           directory than follow the XDG split.
 *   2. XDG_DATA_HOME / XDG_CONFIG_HOME - respected if set, per the XDG Base
 *                           Directory spec.
 *   3. ~/.local/share/turnbase and ~/.config/turnbase - the XDG defaults.
 *
 * This is what keeps the repo itself free of any user's business data:
 * nothing under this project's checkout is ever a real data path unless
 * someone deliberately points TURNBASE_DATA_DIR at it.
 *
 * `env` is injectable so tests can resolve paths without touching a real
 * home directory.
 */
function resolvePaths(env = process.env) {
  const home = os.homedir();

  let dataDir;
  let configDir;

  if (env.TURNBASE_DATA_DIR) {
    dataDir = path.resolve(env.TURNBASE_DATA_DIR);
    configDir = dataDir;
  } else {
    const xdgData = env.XDG_DATA_HOME
      ? path.resolve(env.XDG_DATA_HOME)
      : path.join(home, '.local', 'share');
    const xdgConfig = env.XDG_CONFIG_HOME
      ? path.resolve(env.XDG_CONFIG_HOME)
      : path.join(home, '.config');

    dataDir = path.join(xdgData, 'turnbase');
    configDir = path.join(xdgConfig, 'turnbase');
  }

  return {
    dataDir,
    configDir,
    dbPath: path.join(dataDir, 'turnbase.db'),
    loreDir: path.join(dataDir, 'lore'),
    outDir: path.join(dataDir, 'out'),
    // Not read until Phase 4 (config.js), but resolved here so every
    // consumer agrees on where it lives.
    businessConfigPath: path.join(configDir, 'business.config.js'),
  };
}

/**
 * Resolves the directory holding the profile registry (profiles.json) and
 * every profile's own data folder (profiles/<name>/ — see
 * src/core/profiles.js). Deliberately ignores TURNBASE_DATA_DIR: that
 * variable is the explicit "skip profiles, use exactly this one folder"
 * escape hatch handled above, so profile resolution only ever follows the
 * XDG_DATA_HOME tier — the same default resolvePaths' dataDir falls back
 * to when TURNBASE_DATA_DIR isn't set.
 */
function resolveProfileRoot(env = process.env) {
  const home = os.homedir();
  const xdgData = env.XDG_DATA_HOME ? path.resolve(env.XDG_DATA_HOME) : path.join(home, '.local', 'share');
  return path.join(xdgData, 'turnbase');
}

module.exports = { resolvePaths, resolveProfileRoot };
