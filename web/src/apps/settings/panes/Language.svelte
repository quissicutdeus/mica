<!--
SPDX-FileCopyrightText: 2026 quissicutdeus

SPDX-License-Identifier: AGPL-3.0-or-later
-->

<script lang="ts">
  /**
   * Which language the phone speaks (MICA-61).
   *
   * The list is whatever any registered catalog provides — `availableLocales()` — so a
   * language appears here the moment one app ships it, and "Automatic" is the setting
   * cleared: the server's `mica_locale` default, then the player's own browser
   * language, then English. Names are the language's own, from `Intl.DisplayNames`, so a
   * player who cannot read the current language can still find theirs.
   */
  import { SegmentedControl, SettingsSection, useLocale } from '@mica/sdk';
  import {
    NUMBER_FORMAT_CHOICES,
    chooseNumberFormat,
    localeSetting,
    numberFormatSetting
  } from '../locale';

  const { locale, setLocale, t, availableLocales } = useLocale();

  const nameOf = (tag: string): string => {
    try {
      return new Intl.DisplayNames([tag], { type: 'language' }).of(tag) ?? tag;
    } catch {
      return tag;
    }
  };

  // Re-read whenever a catalog registers (`$t` re-derives on every registration), so a
  // language the server added on disk appears without reopening the pane (MICA-235).
  const choices = $derived.by(() => {
    void $t;
    return availableLocales();
  });

  /**
   * How numbers and money are written (MICA-445), apart from the language: a German speaker
   * on an English-language server, or the reverse. The two fixed choices are labelled by
   * example, which reads the same in every language; only "Automatic" is translated.
   */
  const NUMBER_FORMAT_LABELS = $derived({
    '': $t('settings.language.numberFormatAutomatic'),
    en: '1,234.5',
    de: '1.234,5'
  });
  const NUMBER_FORMAT_OPTIONS = $derived(
    NUMBER_FORMAT_CHOICES.map((id) => ({ id, label: NUMBER_FORMAT_LABELS[id] }))
  );
</script>

<div class="space-y-6 p-4">
  <SettingsSection title={$t('settings.language.section')} footer={$t('settings.language.footer')}>
    <div class="divide-outline-variant text-body-medium divide-y">
      <button
        type="button"
        class="hover:bg-surface-container-hover active:bg-surface-container-pressed duration-short ease-standard flex w-full cursor-pointer items-center justify-between p-4 text-left transition-colors"
        aria-pressed={$localeSetting === ''}
        onclick={() => setLocale('')}
      >
        <div class="flex min-w-0 flex-col">
          <span class="text-on-surface">{$t('settings.language.automatic')}</span>
          <span class="text-on-surface-variant text-body-small">
            {$t('settings.language.automaticHint', { locale: nameOf($locale) })}
          </span>
        </div>
        {#if $localeSetting === ''}
          <span class="text-primary text-body-small">✓</span>
        {/if}
      </button>
      {#each choices as tag (tag)}
        <button
          type="button"
          class="hover:bg-surface-container-hover active:bg-surface-container-pressed duration-short ease-standard flex w-full cursor-pointer items-center justify-between p-4 text-left transition-colors"
          aria-pressed={$localeSetting === tag}
          onclick={() => setLocale(tag)}
        >
          <span class="text-on-surface">{nameOf(tag)}</span>
          {#if $localeSetting === tag}
            <span class="text-primary text-body-small">✓</span>
          {/if}
        </button>
      {/each}
    </div>
  </SettingsSection>

  <SettingsSection
    title={$t('settings.language.numberFormat')}
    footer={$t('settings.language.numberFormatFooter')}
  >
    <div class="flex flex-col gap-3 p-4" data-testid="number-format-picker">
      <SegmentedControl
        options={NUMBER_FORMAT_OPTIONS}
        selected={$numberFormatSetting}
        aria-label={$t('settings.language.numberFormatLabel')}
        onchange={(id: string) => chooseNumberFormat(id)}
      />
    </div>
  </SettingsSection>
</div>
