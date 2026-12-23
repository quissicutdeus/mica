import { vitePreprocess } from '@sveltejs/vite-plugin-svelte';

/**
 * Matches micaOS's own `web/svelte.config.js`: `vitePreprocess()`, and three
 * deprecations left quiet by name because the SDK's own components still use them.
 *
 * Nothing broader than those three. micaOS removed one that had been suppressing every
 * `a11y` warning, and the cost of putting it back is that you stop being told about a
 * click handler with no keyboard equivalent or a missing label — in a UI whose users are
 * driving with one hand.
 */
export default {
  preprocess: vitePreprocess(),
  compilerOptions: {
    warningFilter: (warning) =>
      !['action_deprecated', 'class_directive_deprecated', 'const_tag_deprecated'].includes(
        warning.code
      )
  }
};
