import { describe, expect, it } from 'vitest';
import {
	definedNames,
	fileGroup,
	funcAt,
	guestInsns,
	ownerIndex,
	ownerOf,
	parseHot,
	parseNm,
	roleOf
} from '../../experiments/aot-oracle/scripts/bashprof.ts';

const sources = new Map<string, string>([
	[
		'subst.c',
		'int\nexpand_word_internal (string, flags)\n     char *string;\n{\n    return 0;\n}\n\n' +
			'extern int strlen ();\n'
	],
	[
		'execute_cmd.c',
		'static int\nexecute_while_command (command)\n     COMMAND *command;\n{\n    foo (x);\n}\n'
	],
	['builtins/test.def', 'int\ntest_builtin (list)\n     WORD_LIST *list;\n{\n}\n'],
	['general.c', 'char *\nsh_makepath (p)\n{\n}\n'],
	['variables.c', 'SHELL_VAR *\nshared_name (x)\n{\n}\n'],
	['list.c', 'SHELL_VAR *\nshared_name (x)\n{\n}\n']
]);
const idx = ownerIndex(sources);

describe('bashprof', () => {
	it('finds the functions a source defines and skips declarations and calls', () => {
		const names = definedNames(sources.get('subst.c') ?? '');
		expect([...names]).toEqual(['expand_word_internal']);
		expect([...definedNames(sources.get('execute_cmd.c') ?? '')]).toEqual([
			'execute_while_command'
		]);
		expect([...definedNames('bar (\n   y)\n  z;\n')]).toEqual([]);
		const wrapped =
			'#if defined (EXPR_TEST)\nvoid *\nxmalloc (n)\n     int n;\n{\n}\n#endif\n' +
			'foo (a,\n   b)\n   int a;\n{\n}\n';
		expect([...definedNames(wrapped)]).toEqual(['foo']);
	});

	it('groups a symbol by the file that defines it', () => {
		expect(ownerOf('expand_word_internal', idx).group).toBe('expansion');
		expect(ownerOf('execute_while_command', idx).group).toBe('execution');
		expect(ownerOf('test_builtin', idx).group).toBe('execution');
		expect(ownerOf('sh_makepath', idx).group).toBe('other');
	});

	it('marks a name two files with different groups define as other, and names the files', () => {
		const o = ownerOf('shared_name', idx);
		expect(o.group).toBe('other');
		expect(o.file).toContain('ambiguous: variables.c list.c');
		expect(fileGroup('builtins/set.def')).toBe('builtins');
		expect(fileGroup('builtins/test.def')).toBe('execution');
	});

	it('strips compiler suffixes before the lookup and sends unknown names to libc or syscalls', () => {
		expect(ownerOf('expand_word_internal.cold', idx).group).toBe('expansion');
		expect(ownerOf('memcpy', idx).group).toBe('libc');
		expect(ownerOf('__syscall_cp', idx).group).toBe('syscalls');
	});

	it('sorts functions into the work the script asks for and the bookkeeping around it', () => {
		const role = (name: string, file: string) => roleOf(name, { group: fileGroup(file), file });
		expect(role('expr_readtok', 'expr.c')).toBe('arithmetic');
		expect(role('test_binop', 'test.c')).toBe('comparison');
		expect(role('bind_variable', 'variables.c')).toBe('assignment');
		expect(role('find_variable', 'variables.c')).toBe('lookup');
		expect(role('expand_word_internal', 'subst.c')).toBe('interpreting');
		expect(roleOf('malloc', { group: 'libc', file: undefined })).toBe('libc');
	});

	it('reads nm lines with an address and drops undefined ones', () => {
		const syms = parseNm('0000000000401000 T main\n                 U write\n');
		expect(syms).toEqual([{ addr: 0x401000, type: 'T', name: 'main' }]);
	});

	it('counts guest instructions as distinct op pcs and finds the function holding a pc', () => {
		const blocks = parseHot('block 401000 0 0 4 10\n0 0 0 0 0 0\npcs 0 0 2 2\n');
		expect(blocks).toHaveLength(1);
		expect(guestInsns(blocks[0])).toBe(2);
		const syms = parseNm('0000000000401000 T a\n0000000000401100 t b\n0000000000401200 T c\n');
		expect(funcAt(syms, 0x401150)?.name).toBe('b');
		expect(funcAt(syms, 0x400fff)).toBeUndefined();
	});
});
