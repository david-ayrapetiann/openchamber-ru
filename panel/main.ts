import { connectHost } from '@openchamber/sdk';

const host = connectHost();
const root = document.querySelector('#root');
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
host.onReady(() => {
  if (mounted) return;
  mounted = true;

  root.innerHTML = `
    <h2 style="margin:0 0 4px">Русский интерфейс OpenChamber</h2>
    <p class="muted">Расширение подменяет локаль «Українська» русской, пока включено.
    В настройках OpenChamber выберите язык <b>Українська</b> — интерфейс будет русским.
    Отключите расширение — всё вернётся обратно. После применения перезагрузите окно OpenChamber (Ctrl+R).</p>
    <div class="row"><span class="badge" id="state">проверка…</span><span class="muted" id="coverage"></span></div>
    <div class="row">
      <button id="apply">Применить русский</button>
      <button id="restore" class="secondary">Вернуть украинский</button>
      <button id="refresh" class="secondary">Обновить статус</button>
    </div>
    <label class="muted">Путь к папке assets (обычно не нужен, находится сам):</label>
    <div class="row">
      <input type="text" id="assetDir" placeholder="C:\\…\\resources\\web-dist\\assets" />
      <button id="savePath" class="secondary">Сохранить путь</button>
    </div>
    <pre id="out">…</pre>
  `;

  const out = root.querySelector('#out') as HTMLElement;
  const stateEl = root.querySelector('#state') as HTMLElement;
  const coverageEl = root.querySelector('#coverage') as HTMLElement;
  const refreshBtn = root.querySelector('#refresh') as HTMLButtonElement;
  const applyBtn = root.querySelector('#apply') as HTMLButtonElement;
  const restoreBtn = root.querySelector('#restore') as HTMLButtonElement;
  const pathInput = root.querySelector('#assetDir') as HTMLInputElement;
  const savePathBtn = root.querySelector('#savePath') as HTMLButtonElement;

  const show = (value: unknown) => {
    out.textContent = JSON.stringify(value, null, 2);
  };

  const refresh = async () => {
    refreshBtn.disabled = true;
    try {
      const status = await call('/status');
      show(status);
      const patched = status.patched === true;
      stateEl.textContent = patched ? 'русский включён' : 'украинский (оригинал)';
      const coverage = status.coverage as Record<string, number> | null;
      coverageEl.textContent = coverage
        ? `ключи: ${coverage.ruKeys} рус., ${coverage.enKeys} англ., ${coverage.ukLeft} укр.`
        : '';
    } catch (error) {
      show({ error: String(error) });
      stateEl.textContent = 'сервис недоступен';
    } finally {
      refreshBtn.disabled = false;
    }
  };

  const act = async (pathName: string) => {
    applyBtn.disabled = true;
    restoreBtn.disabled = true;
    try {
      show(await call(pathName, {}));
    } catch (error) {
      show({ error: String(error) });
    } finally {
      applyBtn.disabled = false;
      restoreBtn.disabled = false;
      await refresh();
    }
  };

  applyBtn.addEventListener('click', () => void act('/apply'));
  restoreBtn.addEventListener('click', () => void act('/restore'));
  refreshBtn.addEventListener('click', () => void refresh());
  savePathBtn.addEventListener('click', () => {
    void (async () => {
      show(await call('/set-path', { assetDir: pathInput.value.trim() }));
      await refresh();
    })();
  });

  void refresh();
});
