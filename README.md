# dsh-tool-arg-feedback

Локальный плагин для DeepSeek Harness: возвращает модели причину, по которой её tool-call был отклонён, **до следующего ретрая**.

## Зачем

Когда модель генерирует вызов инструмента с невалидным JSON (например, неэкранированная `"` внутри `summary`), адаптер отклоняет вызов с кодом `INVALID_TOOL_ARGUMENTS` ещё до запуска инструмента. Неудачная попытка сохраняется только как `assistant/attempt` и не попадает в историю модели. Встроенный `dsh-llm-retry` затем повторяет запрос с тем же самым контекстом, поэтому модель не знает, что именно сломалось, и часто повторяет ту же ошибку.

Плагин добавляет в модель-видимую историю synthetic user-notice с описанием ошибки. Агент перед следующей попыткой заново собирает запрос из `session.deriveMessages()`, поэтому notice попадает в контекст.

Настоящий `tool/result` здесь использовать нельзя: валидного assistant tool-call в истории нет, инструмент не запускался, и привязывать результат не к чему. Synthetic notice — ближайший аналог ошибки исполнения инструмента.

## Поведение

- Слушает waterfall `agent/request-error` с `{ prepend: true }`.
- Работает только при `failure.code === 'INVALID_TOOL_ARGUMENTS'` и не при aborted-сигнале.
- Не выполняет ретрай сам: добавляет notice и вызывает `next()`, чтобы штатный `dsh-llm-retry` применил свою политику, backoff и лимит попыток.
- Умеет разобрать сообщение DeepSeek-адаптера вида `Tool call "...": <JSON.parse error>\n\nReceived arguments:\n<raw>`.
- В notice попадают имя инструмента, текст ошибки, позиция и ограниченный фрагмент аргументов вокруг неё. Полные аргументы (в реальном инциденте это 42 207 символов) не дублируются.
- Одинаковое notice не добавляется повторно, пока оно ещё есть на поверхности сессии. Разные ошибки получают отдельные notice.
- Не заменяет старые сообщения, чтобы не менять уже отправленный префикс истории и не мешать prompt-кэшированию.
- Ошибка добавления notice логируется, но никогда не подавляет решение о ретрае.
- Другие коды ошибок не трогает.

Пример текста для модели:

> [Harness feedback] Your previous tool call was rejected before execution because its arguments were not an acceptable JSON object.
>
> Tool: compress
> JSON error: Expected ',' or '}' after property value in JSON at position 19092 (line 1 column 19093)
>
> Received arguments near position 19092:
> ...
>
> The tool did not run, so this call made no changes. Re-issue the call with valid JSON. Escape every ASCII double quote inside a JSON string as `\"` and every literal backslash as `\\`. ...

## Установка

Пакет является локальным DSH bundle: в `package.json` объявлен `dsh.bundle.patch`, а `cordis.patch.yml` вставляет plugin entry `tool-arg-feedback`. Импортов из внутренностей DSH нет — используются только публичное событие `agent/request-error` и публичный API сессии.

Плагин лежит вне npx-кэша: `C:\Users\pro100noob\dsh-next-plugins\dsh-tool-arg-feedback`. Профиль подключает его как `link:`-зависимость и добавляет `dsh-tool-arg-feedback` в `dsh.profile.bundles` (через Plugin Manager по абсолютному пути либо вручную). Обновление DSH обновляет npx-кэш, но не перезаписывает этот каталог и профиль.

Совместимость с будущими версиями не абсолютная: если DSH изменит контракт `agent/request-error` или формат `failure.message`, понадобится адаптация. Пакет объявляет `engines.dsh` для текущей ветки 0.3.

## Ограничения

- Это не JSON-repair: модель должна перегенерировать вызов. Notice лишь сообщает, что нужно исправить.
- При исчерпании `maxRetries` автоматического ретрая не будет; notice останется в истории до следующего ручного продолжения.
- Если другой провайдер не добавляет `INVALID_TOOL_ARGUMENTS` в retryable-коды, notice всё равно появится, но ретрай решит политика провайдера.
- Для очень больших аргументов показывается только окно вокруг позиции ошибки; полный JSON в контекст не возвращается.

## Проверка

```powershell
node --test
node --check lib/index.js
```

Лицензия: MIT (см. `LICENSE`).
