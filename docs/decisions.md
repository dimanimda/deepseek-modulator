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
