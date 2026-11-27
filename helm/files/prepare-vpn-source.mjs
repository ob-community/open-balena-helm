// Prepares patched copies of open-balena-vpn source files BEFORE the vpn container starts
// (runs as an initContainer using the vpn image itself, so it patches exactly the source that
// will run; open-balena-vpn >= 12 runs its TypeScript source directly). The vpn container mounts
// the results via subPath.
//
// Fix: balena-io/open-balena-vpn#872 (unmerged, fixes #906). HAProxy.register()/drain() write
// their admin-socket command WITHOUT a trailing newline and destroy the socket immediately, so
// haproxy usually never executes it. The worker then stays in maintenance: the in-container
// haproxy has no vpn backend, /ping answers 503 and devices cannot connect. The fix sends a
// newline-terminated command, half-closes the socket and waits for haproxy's reply.
//
// If the fix no longer matches (e.g. upstream merged it), a warning is printed and the original
// file is used unchanged.
//
// Uses only Node.js built-ins.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const appDir = process.env.APP_DIR ?? '/usr/src/app';
const outDir = process.env.OUT_DIR ?? '/patched';
const file = 'src/utils/haproxy.ts';

const edits = [
	{
		name: 'haproxy send() helper',
		find: '\tpublic async register(\n',
		replace: `\t// Added by the openbalena Helm chart (balena-io/open-balena-vpn#872): haproxy's CLI only runs a
	// command once it reads a newline, so terminate it, half-close, and wait for haproxy's reply.
	private async send(command: string): Promise<string> {
		const socket = await this.connect();
		return await new Promise((resolve, reject) => {
			let reply = '';
			socket.setEncoding('utf8');
			socket.on('data', (chunk) => {
				reply += chunk;
			});
			socket.on('error', reject);
			socket.on('close', () => {
				resolve(reply);
			});
			socket.end(\`\${command}\\n\`);
		});
	}

	public async register(
`,
	},
	{
		name: 'register() uses send()',
		find: `\t\tconst socket = await this.connect();
		socket.write(
			\`\${preamble} addr \${host} port \${port};\${preamble} state ready;\`,
			() => {
				socket.destroy();
			},
		);
		return true;`,
		replace: `\t\tawait this.send(\`\${preamble} addr \${host} port \${port};\${preamble} state ready\`);
		return true;`,
	},
	{
		name: 'drain() uses send()',
		find: `\t\tconst socket = await this.connect();
		socket.write(\`\${preamble} state drain;\`, () => {
			socket.destroy();
		});
		return true;`,
		replace: `\t\tawait this.send(\`\${preamble} state drain\`);
		return true;`,
	},
];

const src = join(appDir, file);
if (!existsSync(src)) {
	// Always fatal: the vpn container mounts this path, and the mount would fail anyway.
	console.error(`prepare-vpn-source: ${file} not found in ${appDir}`);
	process.exit(1);
}
const original = readFileSync(src, 'utf8');

// All-or-nothing: a partial application (helper added but callers unchanged, or vice versa)
// would still be valid TypeScript but pointless, so only write the patched file if every edit matches.
let text = original;
let allMatched = true;
for (const edit of edits) {
	const count = text.split(edit.find).length - 1;
	if (count !== 1) {
		console.warn(
			`prepare-vpn-source: ${edit.name} (${file}): expected exactly 1 match, found ${count}`,
		);
		allMatched = false;
		break;
	}
	text = text.replace(edit.find, () => edit.replace);
}
if (allMatched) {
	console.log(`prepare-vpn-source: applied haproxy registration fix (${file})`);
} else {
	console.warn(`prepare-vpn-source: haproxy registration fix NOT applied; using original ${file}`);
	text = original;
}

const dest = join(outDir, file);
mkdirSync(dirname(dest), { recursive: true });
writeFileSync(dest, text);
console.log('prepare-vpn-source: done');
