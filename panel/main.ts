import { connectHost } from '@openchamber/sdk';
import {
  applyHostReady,
  mountBadge,
  mountButton,
  mountProgress,
  mountSeparator,
  mountText,
  mountTextField,
} from '@openchamber/sdk/ui';

const host = connectHost();
const root = document.querySelector<HTMLElement>('#root');
if (!root) throw new Error('no #root');

type ServiceResult = { status: number; body: string };

async function call(path: string, body?: unknown): Promise<Record<string, unknown>> {
  const result = (await host.serviceRequest(
    body === undefined
      ? { method: 'GET', path }
      : { method: 'POST', path, body: JSON.stringify(body) },
  )) as ServiceResult;
  try {
    return JSON.parse(result.body) as Record<string, unknown>;
  } catch {
    return { raw: result.body, httpStatus: result.status };
  }
}

let mounted = false;
host.onReady((context) => {
  applyHostReady(context, document.documentElement);
  if (mounted) return;
  mounted = true;

  mountText(root, {
    text: '## Русский интерфейс OpenChamber\n\nРасширение подменяет локаль **English** русской, пока включено; украинский интерфейс не трогается. В настройках OpenChamber выберите язык **English** — интерфейс будет русским. После применения перезагрузите окно приложения полностью (Quit в трее → запуск).',
  });

  const actionsRow = document.createElement('div');
  actionsRow.className = 'oc-row';
  root.append(actionsRow);
  const badge = mountBadge(actionsRow, { label: 'проверка…', tone: 'neutral' });
  const applyButton = mountButton(actionsRow, { label: 'Применить русский', onClick: () => void act('/apply') });
  const restoreButton = mountButton(actionsRow, { label: 'Вернуть английский', variant: 'outline', onClick: () => void act('/restore') });
  const refreshButton = mountButton(actionsRow, { label: 'Обновить статус', variant: 'ghost', onClick: () => void refresh() });

  const progress = mountProgress(root, { value: 0, label: 'Покрытие словаря' });
  mountSeparator(root, { label: 'Путь к файлам приложения' });
  let assetDirValue = '';
  mountTextField(root, {
    value: '',
    onChange: (value) => { assetDirValue = value; },
    label: 'Папка assets (обычно не нужен, находится сама)',
    placeholder: String.raw`C:\…\resources\web-dist\assets`,
    mono: true,
  });
  const saveRow = document.createElement('div');
  saveRow.className = 'oc-row';
  root.append(saveRow);
  mountButton(saveRow, {
    label: 'Сохранить путь',
    variant: 'outline',
    onClick: () => {
      void (async () => {
        show(await call('/set-path', { assetDir: assetDirValue.trim() }));
        await refresh();
      })();
    },
  });

  mountSeparator(root, { label: 'Технические детали' });
  const out = document.createElement('pre');
  out.className = 'oc-status';
  out.textContent = '…';
  root.append(out);
  const show = (value: unknown) => {
    out.textContent = JSON.stringify(value, null, 2);
  };

  async function act(pathName: string) {
    applyButton.update({ disabled: true });
    restoreButton.update({ disabled: true });
    try {
      show(await call(pathName, {}));
    } catch (error) {
      show({ error: String(error) });
    } finally {
      applyButton.update({ disabled: false });
      restoreButton.update({ disabled: false });
      await refresh();
    }
  }

  async function refresh() {
    refreshButton.update({ loading: true });
    try {
      const status = await call('/status');
      show(status);
      const patched = status.patched === true;
      badge.update({ label: patched ? 'русский включён (слот English)' : 'английский (оригинал)', tone: patched ? 'success' : 'neutral' });
      const coverage = status.coverage as Record<string, number> | null;
      if (coverage && coverage.distinctKeys > 0) {
        progress.update({
          value: Math.round(((coverage.ruKeys + coverage.enKeys) / coverage.distinctKeys) * 100),
          label: `Перевод: ${coverage.ruKeys} рус., ${coverage.enKeys} англ., ${coverage.left ?? coverage.ukLeft ?? 0} не в словаре`,
        });
      }
    } catch (error) {
      show({ error: String(error) });
      badge.update({ label: 'сервис недоступен', tone: 'error' });
    } finally {
      refreshButton.update({ loading: false });
    }
  }

  void refresh();
});
