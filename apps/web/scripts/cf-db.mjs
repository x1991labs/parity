/**
 * npm run cf:db -w @x1991/parity-web [-- status | stop | rm | reset | psql "<sql>"]
 *
 * The database of the local Workers preview: a disposable PostgreSQL in
 * Docker, reached by the Worker through the HYPERDRIVE binding's
 * `localConnectionString` (wrangler.jsonc).
 *
 *   (default)  start the container (creating it on first use), wait until it
 *              accepts connections, apply supabase/migrations
 *   status     is it running, and which migrations are applied
 *   stop       stop the container, keep its data
 *   rm         remove the container and its data   (same as: docker rm -f parity-cf-pg)
 *   reset      rm, then start again from an empty database
 *   psql       run one SQL statement and print the result
 *
 * Bound to 127.0.0.1 only, on an unusual port (54329), with a throwaway
 * password. Nothing here touches Supabase or any other real database, and
 * .env.local is never read.
 */
import { DB, DB_URL, APP_DIR, capture, portOpen, run, sleep } from './cf-lib.mjs';

const docker = (args) => capture('docker', args);

function state() {
  const status = docker(['inspect', '--format', '{{.State.Status}}', DB.container]);
  return status ?? 'absent';
}

function requireDocker() {
  if (docker(['version', '--format', '{{.Server.Version}}']) === null) {
    console.error('cf:db: Docker is not running. Start Docker Desktop (or any Docker engine) and try again.');
    process.exit(1);
  }
}

async function start() {
  const current = state();
  if (current === 'running') {
    console.log(`cf:db: ${DB.container} is already running`);
  } else if (current === 'absent') {
    if (await portOpen(DB.port, DB.host)) {
      console.error(`cf:db: port ${DB.port} is already in use by something else; stop it first.`);
      process.exit(1);
    }
    console.log(`cf:db: creating ${DB.container} (${DB.image}) on ${DB.host}:${DB.port}`);
    run('docker', [
      'run',
      '--detach',
      '--name',
      DB.container,
      '--label',
      'parity.purpose=cloudflare-preview',
      '--env',
      `POSTGRES_USER=${DB.user}`,
      '--env',
      `POSTGRES_PASSWORD=${DB.password}`,
      '--env',
      `POSTGRES_DB=${DB.database}`,
      '--publish',
      `${DB.host}:${DB.port}:5432`,
      DB.image,
    ], { stdio: ['ignore', 'ignore', 'inherit'] });
  } else {
    console.log(`cf:db: starting ${DB.container} (was ${current})`);
    run('docker', ['start', DB.container], { stdio: ['ignore', 'ignore', 'inherit'] });
  }
  // The image restarts Postgres once during first-time setup: wait for the real server on TCP.
  for (let attempt = 0; attempt < 120; attempt++) {
    if (docker(['exec', DB.container, 'pg_isready', '--host', '127.0.0.1', '--username', DB.user, '--dbname', DB.database]) !== null) {
      if (docker(['exec', DB.container, 'psql', '--host', '127.0.0.1', '--username', DB.user, '--dbname', DB.database, '--tuples-only', '--command', 'select 1']) !== null) return;
    }
    await sleep(500);
  }
  console.error('cf:db: PostgreSQL did not become ready in 60 seconds (docker logs parity-cf-pg)');
  process.exit(1);
}

function migrate(extra = []) {
  run(process.execPath, ['--experimental-strip-types', '--disable-warning=ExperimentalWarning', 'scripts/migrate.ts', ...extra], {
    cwd: APP_DIR,
    env: {
      ...process.env,
      DATABASE_URL: DB_URL,
      PARITY_DB_SSL: 'disable',
      // The migration runner must not pick up .env.local (a real DATABASE_URL may live there).
      PARITY_SKIP_ENV_FILES: '1',
      NODE_ENV: 'development',
    },
  });
}

export function psql(sql) {
  return docker(['exec', DB.container, 'psql', '--host', '127.0.0.1', '--username', DB.user, '--dbname', DB.database, '--no-align', '--tuples-only', '--command', sql]);
}

const command = process.argv[2] ?? 'start';
requireDocker();
switch (command) {
  case 'start':
    await start();
    migrate();
    console.log(`cf:db: ready — ${DB_URL.replace(`:${DB.password}@`, ':***@')}`);
    console.log(`cf:db: stop with \`npm run cf:db -- stop\`, remove with \`docker rm -f ${DB.container}\``);
    break;
  case 'status':
    console.log(`cf:db: ${DB.container} is ${state()}`);
    if (state() === 'running') migrate(['--status']);
    break;
  case 'stop':
    if (state() === 'running') run('docker', ['stop', DB.container], { stdio: ['ignore', 'ignore', 'inherit'] });
    console.log(`cf:db: ${DB.container} is ${state()}`);
    break;
  case 'rm':
    if (state() !== 'absent') run('docker', ['rm', '--force', DB.container], { stdio: ['ignore', 'ignore', 'inherit'] });
    console.log(`cf:db: ${DB.container} removed`);
    break;
  case 'reset':
    if (state() !== 'absent') run('docker', ['rm', '--force', DB.container], { stdio: ['ignore', 'ignore', 'inherit'] });
    await start();
    migrate();
    console.log('cf:db: reset to an empty, migrated database');
    break;
  case 'psql': {
    const out = psql(process.argv[3] ?? 'select 1');
    if (out === null) {
      console.error('cf:db: query failed (is the container running?)');
      process.exit(1);
    }
    console.log(out);
    break;
  }
  default:
    console.error(`cf:db: unknown command "${command}" (start | status | stop | rm | reset | psql)`);
    process.exit(1);
}
