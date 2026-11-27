// Prepares patched copies of open-balena-api source files BEFORE the api container
// starts (runs as an initContainer using the api image itself, so it always patches
// the exact source that will run). The main container mounts the results via subPath.
//
// Replaces the old postStart hook, which downloaded patches from GitHub and sed-edited
// init.ts concurrently with the API starting up.
//
// 1. init.ts: inject `databaseOptions` (primary + optional read replica, optional SSL)
//    into the setup() call. REQUIRED: exits non-zero if the anchor is not found,
//    because starting without it would silently use the wrong DB connection settings.
// 2. Code fixes not (yet) in upstream open-balena-api. Each is an exact find/replace.
//    If a fix no longer matches (e.g. upstream changed or fixed the code), a warning is
//    printed and the original file is used, so an API upgrade never fails on a stale fix.
//
// Uses only Node.js built-ins.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const appDir = process.env.APP_DIR ?? '/usr/src/app';
const outDir = process.env.OUT_DIR ?? '/patched';
const env = (name, fallback) => process.env[name] ?? fallback;

// --- database options -------------------------------------------------------
const sslEnabled = env('DB_SSL_ENABLED', 'false') === 'true';
const ssl = sslEnabled
	? { rejectUnauthorized: env('DB_SSL_REJECT_UNAUTHORIZED', 'true') === 'true' }
	: undefined;
const conn = (host, port) => ({
	user: env('DB_USER'),
	password: env('DB_PASSWORD'),
	host,
	port: parseInt(port, 10),
	database: env('DB_NAME'),
	...(ssl && { ssl }),
});
const params = { primary: conn(env('DB_HOST'), env('DB_PORT', '5432')) };
if (env('DB_REPLICA_ENABLED', 'false') === 'true') {
	params.replica = conn(env('DB_REPLICA_HOST'), env('DB_REPLICA_PORT', '5432'));
}
for (const [name, c] of Object.entries(params)) {
	for (const key of ['user', 'password', 'host', 'database']) {
		if (!c[key]) {
			console.error(`prepare-api-source: missing ${key} for ${name} database connection`);
			process.exit(1);
		}
	}
}
const databaseOptions = { engine: 'postgres', params };

// --- edits -------------------------------------------------------------------
const edits = [
	{
		name: 'database options',
		file: 'init.ts',
		required: true,
		find: '\t\t\tonInitHooks,\n',
		replace: `\t\t\tonInitHooks,\n\t\t\tdatabaseOptions: ${JSON.stringify(databaseOptions)},\n`,
	},
	{
		// balena-io/open-balena-api commit bb9254f4 (unmerged): accept a release
		// `contract` sent as a JSON string, as the open-balena-builder does.
		name: 'release contract as string',
		file: 'src/features/ci-cd/hooks/release-versioning.ts',
		find: '\t\tcustom.is_final ??= true;\n\t},\n',
		replace: `\t\tcustom.is_final ??= true;
		// Handle case where contracts provided as stringified object
		if (typeof request.values.contract === 'string') {
			try {
				request.values.contract = JSON.parse(request.values.contract);
			} catch (err) {
				throw new BadRequestError(
					'Invalid contract format. Must be a valid JSON object.',
				);
			}
		}
	},
`,
	},
	{
		// Based on balena-io/open-balena-api commit f5161acf (unmerged), re-targeted:
		// publish a copy of the streaming log buffer, because the caller clears the
		// buffer (buffer.length = 0) while the async backends may still be reading it.
		// The original patch no longer applied to v35 (publishBackend signature changed).
		name: 'device log buffer copy',
		file: 'src/features/device-logs/lib/store.ts',
		find: 'const publishPromise = publishBackend(ctx, buffer);',
		replace: 'const publishPromise = publishBackend(ctx, [...buffer]);',
	},
	{
		// balena-io/open-balena-api commit 242ca68f (unmerged): advertise our delta
		// server to devices through /os/v1/config so os-config keeps deltaEndpoint in sync.
		name: 'os-config deltaEndpoint (import)',
		file: 'src/features/os-config/index.ts',
		find: '\tLOGS_HOST,\n} from',
		replace: '\tLOGS_HOST,\n\tDELTA_HOST,\n} from',
	},
	{
		name: 'os-config deltaEndpoint (override)',
		file: 'src/features/os-config/index.ts',
		find: '\toverrides: {\n',
		replace: `\toverrides: {
		...(DELTA_HOST != null &&
			DELTA_HOST !== 'delta.balena-cloud.com' && {
				deltaEndpoint: \`https://\${DELTA_HOST}\`,
			}),
`,
	},
];

// --- apply -------------------------------------------------------------------
const contents = new Map();
const load = (file) => {
	if (!contents.has(file)) {
		const src = join(appDir, file);
		if (!existsSync(src)) {
			return undefined;
		}
		contents.set(file, readFileSync(src, 'utf8'));
	}
	return contents.get(file);
};

let failed = false;
for (const edit of edits) {
	const text = load(edit.file);
	const label = `${edit.name} (${edit.file})`;
	if (text == null) {
		// Always fatal: the api container mounts this path, and the mount would fail anyway.
		console.error(`prepare-api-source: ${label}: file not found in ${appDir}`);
		failed = true;
		continue;
	}
	const count = text.split(edit.find).length - 1;
	if (count !== 1) {
		console[edit.required ? 'error' : 'warn'](
			`prepare-api-source: ${label}: expected exactly 1 match, found ${count}; ${edit.required ? 'cannot continue' : 'skipping'}`,
		);
		failed ||= !!edit.required;
		continue;
	}
	contents.set(edit.file, text.replace(edit.find, () => edit.replace));
	console.log(`prepare-api-source: applied ${label}`);
}
if (failed) {
	process.exit(1);
}

// Write every file that the main container mounts, even if unmodified, so a
// subPath mount never points at a missing file.
for (const file of new Set(edits.map((e) => e.file))) {
	const dest = join(outDir, file);
	mkdirSync(dirname(dest), { recursive: true });
	writeFileSync(dest, contents.get(file));
}
console.log('prepare-api-source: done');
