# Решения по pi-modulator для Hermes

## 2026-12-23 — порт аддона pi-modulator в Python-плагин Hermes

Решили: ядро @pathguided/pi-modulator (src/engine.mjs, JSON-профили, парсер
спецификаций) не переписывать, а запускать как есть в долгоживущем Node-процессе
на сессию (`bridge.mjs`), а адаптер написать на Python-хуках Hermes
(`$HERMES_HOME/plugins/pi-modulator/`). Почему: движок уже Pi-free, профили
обновляются авторами с пиннингом по SHA-256 — переписывание на Python увело бы
правила от апстрима; спавн Node на каждый вызов инструмента дал бы +100 мс на шаг
и потерю состояния сессии (счётчики доз, cooldown, номер хода).
Отвергли: shell hooks в config.yaml (не умеют мета-инструменты, команду и
`transform_tool_result` с заменой результата); свои правила на Python с нуля.

Ограничения первого порта: роль `ambient` (9 правил), роли `build`/`review` и
мета-инструменты отложены; `assistant_prefill` и `native_tool_contract` Pi-профиля
заменены запасными путями движка (`tool_result_nudge`); потолок уровня
размышления плагин не опускает. Срабатывания видны в
`plugin-data/pi-modulator/events.jsonl`.

## 2026-12-23 — самодостаточная сборка для публикации

Решили: движок, профили и схемы апстрима положить в `engine/` без изменений
(Apache-2.0, NOTICE апстрима сохранён) и сделать встроенный движок путём по
умолчанию; `engine_path`/`PI_MODULATOR_ENGINE` оставлены только как переопределение.
Почему: каталог плагинов Hermes ставит плагин из git по точному SHA, и локального
клона `C:/Users/diman/pi-modulator` у пользователя не будет. Запись каталога
(`catalog-entry.yaml`) — черновик PR в `hermes-agent/plugin-catalog`: поля repo и
maintainer заменяются после публикации репозитория, sha пинит коммит с кодом.
`hermes plugins validate` проходит чисто, в том числе `--catalog-entry`.

## 2026-12-23 — переименование плагина в deepseek-modulator

Решили: пока плагин не в каталоге, переименовать его из `pi-modulator` в
`deepseek-modulator`. Почему: «pi» в имени апстрима означает Pi Coding Agent,
а в Hermes от Pi ничего нет — в списке плагинов каталога имя читалось бы как
«плагин для Pi». Переименованы: `plugin.yaml` (name), запись каталога
(`plugin-catalog/deepseek-modulator.yaml`), каталог установки
`$HERMES_HOME/plugins/deepseek-modulator`, журнал `plugin-data/deepseek-modulator`,
секция системного промпта и переменные окружения `MODULATOR_ENGINE` /
`MODULATOR_SHADOW` / `MODULATOR_OFF`. Команда `/modulator`, имена мета-инструментов
и формулировки движка не менялись — они принадлежат апстриму; атрибуция
`@pathguided/pi-modulator` в README, NOTICE и `engine/` сохранена.

## 2026-12-23 — репозиторий переименован в deepseek-modulator

Репозиторий на GitHub переименован из `hermes-pi-modulator` в `deepseek-modulator`
вслед за плагином; `repo` и `docs_url` в записи каталога и ссылка установки в README
обновлены на канонический адрес.
