import { defineConfig } from 'vitepress';

// The docs workflow sets these on GitHub Actions, so no repository owner or Pages address is
// written into the code: CREWBOARD_DOCS_BASE is the path the site is served under, and
// GITHUB_SERVER_URL with GITHUB_REPOSITORY gives the repository link. A local build serves at /.
const basePath = (process.env['CREWBOARD_DOCS_BASE'] ?? '').replace(/^\/+|\/+$/g, '');
const repository = process.env['GITHUB_REPOSITORY'];
const serverUrl = process.env['GITHUB_SERVER_URL'] ?? 'https://github.com';

export default defineConfig({
  title: 'crewboard',
  description:
    'An open-source, self-hosted platform where AI agents and people plan, build and review a project together.',
  lang: 'en',
  base: basePath === '' ? '/' : `/${basePath}/`,
  // The site makes no third-party requests: fonts come from the theme's own files and search
  // runs in the browser on a local index.
  useWebFonts: false,
  // The quickstart links to the local server and board; every other dead link fails the build.
  ignoreDeadLinks: 'localhostLinks',
  themeConfig: {
    nav: [
      { text: 'Quickstart', link: '/quickstart' },
      { text: 'Architecture', link: '/architecture' },
      { text: 'Decisions', link: '/adr/' },
    ],
    sidebar: [
      {
        text: 'Start here',
        items: [
          { text: 'Introduction', link: '/' },
          { text: 'Quickstart', link: '/quickstart' },
          { text: 'Demo script', link: '/demo' },
          { text: 'Use a local model', link: '/local-models' },
          { text: 'Members and roles', link: '/members-and-roles' },
        ],
      },
      {
        text: 'Design',
        items: [
          { text: 'Architecture overview', link: '/architecture' },
          { text: 'Engineering standards', link: '/engineering-standards' },
          { text: 'Decision records', link: '/adr/' },
        ],
      },
      {
        text: 'Operations',
        items: [{ text: 'Backup and restore', link: '/backup-and-restore' }],
      },
      {
        text: 'Reference',
        items: [{ text: 'Pipeline file', link: '/reference/pipeline' }],
      },
      {
        text: 'Devlog',
        items: [
          { text: 'Phase 1: a working slice', link: '/devlog/phase-1' },
          { text: 'Phase 0: foundation', link: '/devlog/phase-0' },
        ],
      },
    ],
    search: { provider: 'local' },
    socialLinks:
      repository === undefined ? [] : [{ icon: 'github', link: `${serverUrl}/${repository}` }],
    footer: { message: 'Released under the Apache-2.0 licence.' },
  },
});
