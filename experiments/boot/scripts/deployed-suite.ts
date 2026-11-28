// tests/c probes and libc-test's thread suite on a deployed Free machine, one machine each
import { readFileSync } from 'node:fs';
const B = process.env.WORKER_URL;
if (!B) throw new Error('set WORKER_URL to the deployed worker, e.g. https://<name>.<subdomain>.workers.dev');
const taskCount = Number(process.env.TASKS ?? 96);
const passes = (n) => (o) => (o.match(/^PASS /gm) ?? []).length === n && !/^FAIL /m.test(o);
// tests/c/run.ts's mmleakCheck: rounds 300 to 1,000 against the control's bounds
const mmleakOk = (o) => {
	const rows = [...o.matchAll(/SAMPLE (\d+) memfree (-?\d+) percpu (-?\d+) buddy (-?\d+) mm (-?\d+) vma (-?\d+)/g)].map((m) =>
		m.slice(1).map(Number)
	);
	if (rows.length < 10) return false;
	const [first, last] = [rows[2], rows.at(-1)];
	const drift = (i) => last[i] - first[i];
	return -drift(1) <= 128 && drift(2) <= 64 && -drift(3) <= 128 && drift(4) <= 162 && drift(5) <= 162;
};
const flatLines = readFileSync(new URL('../../../tests/c/katybug/x86-flat.expected', import.meta.url), 'utf8').split('\n').filter(Boolean);
const probes = [
	['isolation', 'isolation', (o) => o.includes('TRUST kernel-address write accepted') && passes(169)(o)],
	['vf', 'vf', (o) => o.includes('second exited 7') && o.includes('third exited 9')],
	['sig', 'sig', (o) => o.includes('handler slept') && o.includes('after pause')],
	['thr', 'thr', (o) => o.includes('threads count 40000')],
	['spin', 'spin', passes(3)],
	['stack', 'stack', passes(5)],
	['time', 'time', passes(5)],
	[
		'katybug',
		'/bin/hello-x86; /bin/hello-a64; /bin/guest-x86 > /tmp/kx; echo "x86 rc $?"; /bin/guest-a64 > /tmp/ka; ' +
			'echo "a64 rc $?"; cmp /tmp/kx /tmp/ka && echo same; /bin/signals-x86 > /tmp/sx; echo "signals rc $?"; ' +
			'/bin/signals-a64 > /tmp/sa; cmp /tmp/sx /tmp/sa && echo "signals same"; grep "load after repair" /tmp/sx',
		(o) => ['hello', 'x86 rc 119', 'a64 rc 119', 'same', 'signals rc 143', 'signals same', 'load after repair 42'].every((l) => o.includes(l))
	],
	[
		'userland',
		'ifconfig lo 127.0.0.1 up; coreutils --coreutils-prog=factor 1234567 600851475143; ' +
			'coreutils --coreutils-prog=timeout 0.2 coreutils --coreutils-prog=sleep 5; echo "timeout rc $?"; ' +
			"bash -c 'x=$(echo sub); echo $x; (exit 7); echo \"subshell $?\"'; " +
			"sqlite3 :memory: 'with recursive c(x) as (select 1 union all select x+1 from c where x<10000) select count(*), sum(x), max(x), sum(x*x) % 1000003 from c;'; " +
			"echo filed > /tmp/f; curl -s file:///tmp/f; " +
			"{ printf 'HTTP/1.0 200 OK\\r\\n\\r\\nserved\\n' | nc -l -p 18083 > /dev/null; } & sleep 1; curl -s http://127.0.0.1:18083/; wait",
		(o) =>
			['1234567: 127 9721', '600851475143: 71 839 1471 6857', 'timeout rc 124', 'sub', 'subshell 7', '10000|50005000|10000|334854', 'filed', 'served'].every((l) =>
				o.includes(l)
			)
	],
	[
		'fork',
		'ifconfig lo 127.0.0.1 up; fork',
		(o) => o.includes('exec from a fork child') && passes(26)(o)
	],
	[
		'shell',
		"printf 'a\\nb\\nc\\n' > /tmp/rx; { read a; read b; echo \"group $a $b\"; } < /tmp/rx; while read l; do echo \"loop $l\"; done < /tmp/rx",
		(o) => ['group a b', 'loop a', 'loop b', 'loop c'].every((l) => o.includes(l))
	],
	[
		'dl',
		'dl',
		(o) =>
			['zlib 1.3.1', 'crc32 273b7535', 'compressed 639 bytes (rc 0), adler32 99df58be', 'round trip same (rc 0)'].every((l) => o.includes(l)) &&
			passes(8)(o)
	],
	['posix', 'ifconfig lo 127.0.0.1 up; mkdir -p /lua-tests; posix', passes(31)],
	['maps', 'maps', passes(12)],
	[
		'abi',
		'abi; /bin/abi-old child; echo "shell rc $?"',
		(o) =>
			[
				'exec /bin/abi-old: it is built for stack ABI 0 (0: built before the word), this kernel runs 1; rebuild it',
				"sh: can't execute '/bin/abi-old': Protocol error",
				'shell rc 2'
			].every((l) => o.includes(l)) && passes(5)(o)
	],
	['affinity', 'affinity; echo "affinity rc $?"', (o) => o.includes('affinity rc 0') && passes(5)(o)],
	[
		'tasks',
		'mkdir -p /tasks; mkfifo /tasks/go; i=0; ' +
			`{ while [ $i -lt ${taskCount} ]; do cat /tasks/go > /dev/null & i=$((i+1)); done; } 2> /tasks/err; ` +
			'count() { n=0; for d in /proc/[0-9]*; do read c < $d/comm; [ "$c" = cat ] && n=$((n+1)); done; }; ' +
			`k=0; count; while [ $n -lt ${taskCount} ] && [ $k -lt 50 ]; do sleep 0.1; count; k=$((k+1)); done; ` +
			`[ $n -eq ${taskCount} ] && echo "PASS ${taskCount} tasks alive" || echo "FAIL $n tasks alive"; ` +
			'[ -s /tasks/err ] && echo "FAIL vfork: $(head -n 1 /tasks/err)" || echo "PASS no vfork failure"; ' +
			'grep MemFree /proc/meminfo; echo x > /tasks/go; wait; ' +
			'[ $? -eq 0 ] && echo "PASS wait returned" || echo "FAIL wait"',
		passes(3)
	],
	[
		'taskcap',
		'mkdir -p /cap; mkfifo /cap/go; max=$(cat /proc/sys/kernel/threads-max); ' +
			'read -r _ _ _ t _ < /proc/loadavg; base=${t#*/}; want=$((max+40)); [ $want -gt 200 ] && want=200; ' +
			'count() { n=0; for d in /proc/[0-9]*; do { read c < $d/comm; } 2> /dev/null; [ "$c" = cat ] && n=$((n+1)); done; }; ' +
			'memfree() { while read -r k v _; do [ "$k" = MemFree: ] && mf=$v && break; done < /proc/meminfo; }; ' +
			'[ $max -lt 200 ] && echo "PASS threads-max $max is set from free memory" || echo "FAIL threads-max $max"; ' +
			'i=0; { while [ $i -lt $want ]; do cat /cap/go > /dev/null & i=$((i+1)); done; } 2> /cap/err; ' +
			'count; first=$n; memfree; k=0; while [ $k -lt 20000 ]; do k=$((k+1)); done; count; ' +
			'echo "CAP max $max base $base started $first then $n free $mf kB"; ' +
			'[ $first -ge $((max-base-3)) ] && [ $first -le $((max-base)) ] && echo "PASS $first tasks fill the cap" || echo "FAIL $first tasks at a cap of $((max-base))"; ' +
			'[ $n -eq $first ] && echo "PASS the $n running tasks stay alive" || echo "FAIL $n tasks left of $first"; ' +
			'echo x > /cap/go; wait; [ $? -eq 0 ] && echo "PASS wait returned" || echo "FAIL wait"; ' +
			'grep -q "Resource temporarily unavailable" /cap/err && echo "PASS vfork failed with EAGAIN" || echo "FAIL vfork: $(head -n 1 /cap/err)"; ' +
			'dmesg | grep -q "invoked oom-killer" && echo "FAIL the OOM killer ran" || echo "PASS no OOM killer"',
		passes(6)
	],
	[
		'serve',
		'mkdir -p /www/cgi-bin; echo served-$((6*7)) > /www/n.txt; ' +
			"printf '#!/bin/sh\\necho Content-Type: text/plain\\necho\\necho cgi-served-%s\\n' $((6*7)) > /www/cgi-bin/hi.cgi; " +
			'chmod +x /www/cgi-bin/hi.cgi; httpd -p 8081 -h /www; sleep 1; ' +
			'wget -q -O - http://127.0.0.1:8081/n.txt; wget -q -O - http://127.0.0.1:8081/cgi-bin/hi.cgi; ' +
			'wget -q -O /dev/null http://127.0.0.1:8081/missing || echo "missing rc $?"',
		(o) => ['served-42', 'cgi-served-42', 'missing rc 1'].every((l) => o.includes(l))
	],
	[
		'timers',
		'mkdir -p /tm; { while :; do :; done; } & b=$!; ' +
			'for i in 1 2 3 4 5 6 7 8; do ' +
			'( read a _ < /proc/uptime; sleep 1; read e _ < /proc/uptime; echo "SLEEP $i $a $e" ) > /tm/s$i & done; ' +
			'sleep 0.5; echo "BUSY $(cat /proc/$b/stat)"; ' +
			'for f in /proc/[0-9]*/stat; do { read -r l < $f; } 2> /dev/null; case $l in *"(sleep)"*) echo "SLEEPING $l";; esac; done; ' +
			'sleep 1.5; kill $b; wait; cat /tm/s*',
		(o) => {
			// the lateness bound of tests/c/run.ts is not applied: the Free clock moves only at written syncs
			const busy = o.match(/^BUSY (.*)$/m);
			const cpu = (line) => line.slice(line.lastIndexOf(')') + 2).split(' ')[36];
			const asleep = [...o.matchAll(/^SLEEPING (.*)$/gm)].map((m) => cpu(m[1]));
			return !!busy && (o.match(/^SLEEP \d+ /gm) ?? []).length === 8 && asleep.length > 0 && asleep.every((c) => c === cpu(busy[1]));
		}
	],
	[
		'softirq',
		'n=0; f=0; for d in /proc/[0-9]*; do { read -r c < $d/comm; } 2> /dev/null; ' +
			'case $c in ksoftirqd/*) n=$((n+1)); chrt -p ${d#/proc/} | grep -q SCHED_FIFO && f=$((f+1));; esac; done; ' +
			'[ $n -gt 0 ] && [ $f -eq $n ] && echo "PASS all $n ksoftirqd threads are SCHED_FIFO" || echo "FAIL $f of $n ksoftirqd threads are SCHED_FIFO"',
		passes(1)
	],
	['zerodata', 'zerodata', (o) => o.includes('40 cycles, 0 failed to run, 0 unreadable') && passes(7)(o)],
	['mmleak', 'mmleak', (o) => o.includes('SAMPLE 1000 ') && passes(2)(o) && mmleakOk(o)],
	['flat', '/bin/flat-x86', (o) => flatLines.every((l) => o.includes(l))]
];
// fork needs resumable frames; PROT_NONE mappings take real memory without an MMU
const blocked = new Set(['ipc_sem', 'pthread_atfork-errno-clobber', 'pthread_exit-dtor', 'pthread_create-oom']);
// the amd64 userland needs more guest pages than the default
const pages = { userland: 2400, taskcap: 800, mmleak: 800, ...(process.env.PAGES ? { tasks: Number(process.env.PAGES) } : {}) };
const libcTests = (process.env.LIBC_TESTS ?? '').split(' ').filter(Boolean);
// ONLY="posix dl" runs just those
const only = (process.env.ONLY ?? '').split(' ').filter(Boolean);
// TRACE_PROBE=1 logs each request of a probe and, past the suite's own polls, keeps polling as a diagnostic
const trace = process.env.TRACE_PROBE === '1';
const cases = [
	...probes.filter(([label]) => !only.length || only.includes(label)),
	...libcTests.map((t) => [t, `mkdir -p /dev/shm; ${t}; echo "RC $?"`, (o) => /^RC 0\r?$/m.test(o)])
];
let failed = 0;
let resets = 0;
let replaced = 0;
for (const [label, cmd, check] of cases) {
	let name = '';
	const get = async (path) =>
		(await fetch(`${B}${path}${path.includes('?') ? '&' : '?'}do=${name}`)).json().catch(() => ({}));
	// the platform can take a machine away without an exception: a boot landing in an isolate that
	// still holds an evicted machine's memory is reset, and a booted object can be replaced between
	// two requests. These probes take no checkpoint, so either loss is counted and the case rerun
	let out = '';
	for (let attempt = 0; attempt < 3; attempt++) {
		name = `suite-${label}-${Date.now()}`;
		await get('/burn?iters=3e8');
		// the amd64 userland needs room: every katybug image is one contiguous block without an MMU
		const boot = await get(`/boot?pages=${pages[label] ?? 1200}&cpus=${label === 'timers' ? 2 : 3}&wall=20000`);
		if (!boot.instance) {
			resets++;
			continue;
		}
		let lost = false;
		let calls = 0;
		let last: Record<string, any> = {};
		const step = async (path) => {
			const t0 = performance.now();
			const r = await get(path);
			if (r.instance !== boot.instance) lost = true;
			last = r;
			const o = r.out ?? '';
			if (trace)
				console.log(
					`trace ${label} call ${calls} ${path.split('?')[0]} client ${Math.round(performance.now() - t0)} ms outcome ${r.outcome} wallMs ${r.wallMs} instance ${r.instance === boot.instance ? 'match' : 'differs'} output ${o.length}`
				);
			calls++;
			return o;
		};
		out = await step(`/exec?cmd=${encodeURIComponent(`${cmd}; echo END-$((1+1))`)}&wall=6000`);
		for (let i = 0; i < 12 && !lost && !out.includes('END-2'); i++) out += await step('/run?until=END-2&wall=5000');
		if (trace && !lost && !out.includes('END-2')) {
			let arrived = -1;
			for (let i = 0; i < 60 && !lost && arrived < 0; i++) {
				out += await step('/run?until=END-2&wall=5000');
				if (out.includes('END-2')) arrived = i;
			}
			console.log(
				`diagnostic ${label}: END-2 ${arrived < 0 ? 'never arrived in 60 extension polls' : `arrived at extension poll ${arrived}`}; lost ${lost}; last stats ${JSON.stringify(last.stats ?? null).slice(0, 400)}`
			);
		}
		await get('/abort');
		if (!lost) break;
		replaced++;
		out = '';
	}
	const ok = check(out);
	const note = blocked.has(label) ? ' (known: needs fork or an MMU)' : '';
	if (!ok && !note) failed++;
	const held = label === 'tasks' ? (out.match(/MemFree:\s+\d+ kB/)?.[0] ?? '') : '';
	console.log(ok ? 'PASS' : 'FAIL', label.padEnd(34), ok ? held : note || JSON.stringify(out.slice(-240)));
}
console.log(`machines lost to the platform: ${resets} boots reset, ${replaced} replaced after boot`);
process.exit(failed ? 1 : 0);
