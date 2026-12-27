// Which languages a project is written in, by its files' extensions and sizes (ADR 0055). The names
// are this table's own, so nothing of the repository's is repeated.

const extensions: Readonly<Record<string, readonly string[]>> = {
  Astro: ['astro'],
  C: ['c'],
  'C and C++ headers': ['h', 'hh', 'hpp', 'hxx'],
  'C#': ['cs'],
  'C++': ['cc', 'cpp', 'cxx'],
  Clojure: ['clj', 'cljs', 'cljc'],
  CSS: ['css', 'less', 'sass', 'scss'],
  Dart: ['dart'],
  Elixir: ['ex', 'exs'],
  Erlang: ['erl', 'hrl'],
  'F#': ['fs', 'fsx'],
  Go: ['go'],
  GraphQL: ['gql', 'graphql'],
  Groovy: ['gradle', 'groovy'],
  Haskell: ['hs'],
  HTML: ['htm', 'html'],
  Java: ['java'],
  JavaScript: ['cjs', 'js', 'jsx', 'mjs'],
  Julia: ['jl'],
  Kotlin: ['kt', 'kts'],
  Lua: ['lua'],
  Nix: ['nix'],
  'Objective-C': ['m', 'mm'],
  OCaml: ['ml', 'mli'],
  Perl: ['pl', 'pm'],
  PHP: ['php'],
  PowerShell: ['ps1', 'psm1'],
  'Protocol Buffers': ['proto'],
  Python: ['py', 'pyi'],
  R: ['r'],
  Ruby: ['rake', 'rb'],
  Rust: ['rs'],
  Scala: ['sbt', 'scala'],
  Shell: ['bash', 'sh', 'zsh'],
  SQL: ['sql'],
  Svelte: ['svelte'],
  Swift: ['swift'],
  Terraform: ['tf'],
  TypeScript: ['cts', 'mts', 'ts', 'tsx'],
  Vue: ['vue'],
  Zig: ['zig'],
};

const languageOf: ReadonlyMap<string, string> = new Map(
  Object.entries(extensions).flatMap(([language, listed]) =>
    listed.map((extension) => [extension, language]),
  ),
);

/** Folders that hold other people's code, or code that a tool made. */
const vendored = new Set([
  ...['.venv', '.yarn', 'bower_components', 'dist', 'node_modules', 'pods', 'site-packages'],
  ...['third-party', 'third_party', 'vendor', 'vendored', 'venv'],
]);

/** The most languages that are named. */
export const maxLanguages = 8;

export interface LanguageShare {
  readonly name: string;
  /** Of the bytes of all counted files, rounded: from 1 to 100. */
  readonly percent: number;
}

export interface LanguageMeter {
  add(path: string, bytes: number): void;
  /** The largest first; languages under half a percent are left out. */
  shares(): readonly LanguageShare[];
}

/** The language a file counts for; undefined for data, prose, lockfiles, and code from elsewhere. */
function languageOfFile(path: string): string | undefined {
  const names = path.toLowerCase().split('/');
  const name = names.pop() ?? '';
  const dot = name.lastIndexOf('.');
  if (dot === -1 || /\.min\.(js|css)$/.test(name) || names.some((folder) => vendored.has(folder))) {
    return undefined;
  }
  // No lockfile's format is in the table.
  return languageOf.get(name.slice(dot + 1));
}

export function languageMeter(): LanguageMeter {
  const bytesOf = new Map<string, number>();
  return {
    add: (path, bytes) => {
      const language = languageOfFile(path);
      if (language !== undefined) {
        bytesOf.set(language, (bytesOf.get(language) ?? 0) + bytes);
      }
    },
    shares: () => {
      const total = [...bytesOf.values()].reduce((sum, bytes) => sum + bytes, 0);
      return [...bytesOf]
        .sort(([a, aBytes], [b, bBytes]) => bBytes - aBytes || (a < b ? -1 : 1))
        .map(([name, bytes]) => ({ name, percent: Math.round((bytes / total) * 100) }))
        .filter(({ percent }) => percent >= 1)
        .slice(0, maxLanguages);
    },
  };
}
