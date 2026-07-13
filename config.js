const fs = require('fs');
const path = require('path');

const CONFIG_FILE = path.join(__dirname, '.agent-config.json');

const DEFAULT_CONFIG = {
  apiKey: '',
  apiBase: 'https://api.deepseek.com',
  model: 'deepseek-chat',
  projectDir: process.cwd(),
  maxIterations: 20
};

function load() {
  try {
    if (fs.existsSync(CONFIG_FILE)) {
      const saved = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf-8'));
      return { ...DEFAULT_CONFIG, ...saved };
    }
  } catch (e) {}
  return { ...DEFAULT_CONFIG };
}

function save(config) {
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2));
}

function get() {
  return load();
}

function update(patch) {
  const config = { ...load(), ...patch };
  save(config);
  return config;
}

module.exports = { get, update, load, save };
