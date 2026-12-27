const { spawnSync } = require('child_process');
const path = require('path');

function pythonCandidates() {
  return process.platform === 'win32' ? ['python', 'py'] : ['python3', 'python'];
}

function run(command, args) {
  return spawnSync(command, args, {
    cwd: __dirname,
    encoding: 'utf8',
    windowsHide: true
  });
}

function findPython() {
  for (const command of pythonCandidates()) {
    const probe = run(command, ['-c', 'import sys; print(sys.executable)']);
    if (probe.status === 0) return command;
  }
  return null;
}

function hasOracleDb(python) {
  return run(python, ['-c', 'import oracledb']).status === 0;
}

function installOracleDb(python) {
  const requirements = path.join(__dirname, 'requirements-promotions.txt');
  let result = run(python, ['-m', 'pip', 'install', '-r', requirements]);
  if (result.status !== 0) {
    result = run(python, ['-m', 'pip', 'install', '--user', '-r', requirements]);
  }
  return result;
}

function ensurePythonOracleDriver() {
  const python = findPython();
  if (!python) {
    console.warn('[data-analysis] Python is not installed; sales analysis cannot run');
    return false;
  }
  if (hasOracleDb(python)) return true;
  console.log('[data-analysis] Installing Python package oracledb');
  const result = installOracleDb(python);
  if (result.status !== 0 || !hasOracleDb(python)) {
    console.error('[data-analysis] Could not install oracledb:', String(result.stderr || result.stdout || '').trim());
    return false;
  }
  return true;
}

if (require.main === module) {
  ensurePythonOracleDriver();
}

module.exports = { ensurePythonOracleDriver, findPython };
