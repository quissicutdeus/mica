<!--
SPDX-FileCopyrightText: 2026 quissicutdeus

SPDX-License-Identifier: AGPL-3.0-or-later
-->

<script lang="ts">
  import { onAppForeground } from '../../lifecycle';
  import { useAppAction } from '../../useAppAction';
  import { usePhoneNotification } from '../../usePhoneNotification';
  import { useService } from '../../useService';
  import { probeService } from './probeService';
  import type { AppProps } from '../../../manifest';

  let { onback }: AppProps = $props();

  const notes = useService(probeService);
  const { run, notify } = useAppAction('probe');
  const { sendNotification } = usePhoneNotification('probe');
  let count = $state<number | undefined>(undefined);

  onAppForeground('probe', () => {
    void notes.call('list', {}).then((rows) => (count = rows.length));
  });

  const add = () =>
    run(
      async () => {
        await notes.call('add', { text: 'hi' });
        count = (await notes.call('list', {})).length;
        sendNotification({ title: 'Probe', message: 'added' });
      },
      { success: 'Saved' }
    );
</script>

<p data-count>{count === undefined ? 'loading' : `${count} notes`}</p>
<button data-add onclick={add}>add</button>
<button data-back onclick={() => onback()}>back</button>
<button data-notify onclick={() => notify({ type: 'error', message: 'direct' })}>notify</button>
