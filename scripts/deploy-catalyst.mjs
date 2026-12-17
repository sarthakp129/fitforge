import { execSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, cpSync } from 'node:fs';
import { resolve } from 'node:path';

const root = process.cwd();
const buildDir = resolve(root, '.catalyst-build');

function loadDotEnv(filePath) {
  const vars = {};
  if (!existsSync(filePath)) return vars;
  for (const rawLine of readFileSync(filePath, 'utf8').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    vars[key] = val;
  }
  return vars;
}

const dotEnv = loadDotEnv(resolve(root, '.env'));
const envVal = (k) => process.env[k] || dotEnv[k] || '';

console.log('[deploy-catalyst] Building frontend...');
execSync('npm --prefix frontend run build', { stdio: 'inherit', cwd: root });

console.log('[deploy-catalyst] Staging .catalyst-build...');
rmSync(buildDir, { recursive: true, force: true });
mkdirSync(resolve(buildDir, 'backend'), { recursive: true });
mkdirSync(resolve(buildDir, 'frontend'), { recursive: true });

cpSync(resolve(root, 'package.json'), resolve(buildDir, 'package.json'));
cpSync(resolve(root, 'backend/src'), resolve(buildDir, 'backend/src'), { recursive: true });
cpSync(resolve(root, 'backend/scripts'), resolve(buildDir, 'backend/scripts'), { recursive: true });
cpSync(resolve(root, 'frontend/dist'), resolve(buildDir, 'frontend/dist'), { recursive: true });

execSync('npm --prefix .catalyst-build install --omit=dev', { stdio: 'inherit', cwd: root });

const envVariables = {
  NODE_ENV: envVal('NODE_ENV') || 'production',
  TRUST_PROXY_HOPS: envVal('TRUST_PROXY_HOPS') || '1',
  DEMO_ACCOUNT: envVal('DEMO_ACCOUNT') || 'true',
};

for (const key of ['GOOGLE_CLIENT_ID', 'JWT_SECRET', 'GEMINI_API_KEY', 'AI_PROVIDER', 'GROQ_API_KEY', 'CORS_ORIGINS', 'ADMIN_EMAILS']) {
  const v = envVal(key);
  if (v) envVariables[key] = v;
}

const appConfig = {
  command: 'node --no-warnings backend/src/index.js',
  build_path: './',
  stack: 'node24',
  memory: 256,
  catalyst_auth: false,
  env_variables: envVariables,
  scripts: {},
};

writeFileSync(resolve(buildDir, 'app-config.json'), JSON.stringify(appConfig, null, 2) + '\n');
console.log('[deploy-catalyst] Wrote .catalyst-build/app-config.json with keys:', Object.keys(envVariables).join(', '));

console.log('[deploy-catalyst] Deploying to Catalyst AppSail...');
execSync('catalyst deploy --only appsail:fitforge --dc in -ni', { stdio: 'inherit', cwd: root });
