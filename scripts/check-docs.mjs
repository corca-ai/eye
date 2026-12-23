import ts from 'typescript-docs';
import { access, readFile, readdir } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';

// Project docs use inline links, including CommonMark angle brackets for spaces.
export function* localLinks(markdown) {
  const prose = markdown.replace(/^```[^\n]*\n[\s\S]*?^```[ \t]*$/gm, '').replace(/`[^`\n]*`/g, '');
  for (const [, raw] of prose.matchAll(/\]\((<[^>\n]+>|[^)\n]+)\)/g)) {
    const target = raw.startsWith('<') ? raw.slice(1, -1) : raw;
    if (!target.includes('://')) yield decodeURIComponent(target);
  }
}

// Resolve both ModuleExport and Class.member against this checkout's declarations.
function resolvesSymbol(program, path, anchor) {
  const checker = program.getTypeChecker();
  const source = program.getSourceFile(path);
  const module = source && checker.getSymbolAtLocation(source);
  if (!module) return false;
  const [name, member, ...rest] = anchor.split('.');
  let symbol = checker.getExportsOfModule(module).find(s => s.name === name);
  if (!symbol || rest.length) return false;
  if (member === undefined) return true;
  if (symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
  const property = checker.getDeclaredTypeOfSymbol(symbol).getProperty(member);
  const hidden = ts.ModifierFlags.Private | ts.ModifierFlags.Protected;
  return property?.declarations?.some(node => !(ts.getCombinedModifierFlags(node) & hidden)) ?? false;
}

async function readDocuments(root) {
  const docs = new Map();
  const ignored = new Set(['.git', '.venv', '.wrangler', 'node_modules', 'dist', 'coverage', 'report']);
  const topics = join(root, 'docs');
  async function visit(dir) {
    for (const file of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, file.name);
      if (file.isDirectory()) {
        if (!ignored.has(file.name)) await visit(path);
      } else if (file.name.endsWith('.md')) {
        const markdown = await readFile(path, 'utf8');
        if (path.startsWith(topics + sep)) {
          if (dir !== topics) throw new Error(`Keep topic pages directly under docs/: ${path}`);
          const [summary, section] = markdown.split(/\r?\n\r?\n/);
          if (!summary.trim() || summary.startsWith('#') || !section?.startsWith('## ')) {
            throw new Error(`Start with a summary paragraph followed by a level-two heading: ${path}`);
          }
        }
        docs.set(path, markdown);
      }
    }
  }
  await visit(root);
  return docs;
}

export async function checkDocs(root, program, apiPages) {
  const docs = await readDocuments(root);
  const entry = resolve(root, 'README.md');
  const visited = new Set([entry]);
  async function checkPage(path) {
    for (const link of localLinks(docs.get(path))) {
      const [file, anchor] = link.split('#');
      const target = file ? resolve(dirname(path), file) : path;
      const error = new Error(`${path}: unresolved link ${link}`);
      if (target.endsWith('.md')) {
        if (!docs.has(target)) throw error;
        visited.add(target);
        if (anchor) {
          const headings = [...docs.get(target).matchAll(/^#{1,6} (.+)$/gm)];
          if (!headings.some(([, title]) => title.toLowerCase().replace(/[^\p{L}\p{N} _-]/gu, '').replaceAll(' ', '-') === anchor)) throw error;
        }
      } else {
        await access(target);
        if (anchor && target.endsWith('.ts') && !resolvesSymbol(program, target, anchor)) throw error;
      }
    }
  }
  for (const path of visited) {
    await checkPage(path);
    if (path === entry && !visited.has(resolve(root, 'AGENTS.md'))) {
      throw new Error('README.md must link to AGENTS.md');
    }
  }
  for (const path of docs.keys()) {
    if (!visited.has(path)) throw new Error(`Unreachable document: ${path}`);
  }
  // Generated pages may link to the project but cannot make an orphan reachable.
  for (const [name, markdown] of apiPages) docs.set(resolve(root, 'report/api', name), markdown);
  for (const [name] of apiPages) await checkPage(resolve(root, 'report/api', name));
  console.log(`Checked links in ${docs.size} documents.`);
}
