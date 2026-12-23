"""deepseek-modulator — рантайм-правила для DeepSeek в сессиях Hermes.

Порт @pathguided/pi-modulator (github.com/PathGuided/pi-modulator): его ядро
(src/engine.mjs, JSON-профили, парсер спецификаций) уже не зависит от Pi, сюда
перенесён только адаптер. Python-плагин держит на сессию один долгоживущий
процесс Node (bridge.mjs), гоняет события Hermes -> движок -> ответы и раскладывает
результат по хукам Hermes:

  pre_llm_call         -> startTurn + факт-лист окружения на первом ходу
  pre_tool_call        -> toolCall (блокировка опасного обхода, правка аргументов)
  transform_tool_result-> toolResult (замечания дописываются к результату)
  pre_verify           -> beforeSettle (гейт завершения для ролей build/review)
  post_llm_call        -> endTurn (серии одиночных вызовов)
  on_session_end       -> остановка процесса моста

Режим по умолчанию — ambient (правила вида «замечание к результату инструмента»).
Роли build/review в этом порте не включены: им нужны мета-инструменты
modulator_artifact / modulator_complete_build / modulator_complete_review.

Всё fail-open: любая ошибка моста — ход агента идёт дальше без правок.
MODULATOR_SHADOW=1 пишет «сработало бы» в журнал без инъекций.
"""

from __future__ import annotations

import atexit
import json
import logging
import os
import shutil
import subprocess
import threading
import time
from pathlib import Path
from typing import Any, Optional

logger = logging.getLogger("plugins.deepseek-modulator")

PLUGIN_DIR = Path(__file__).resolve().parent
BRIDGE_JS = PLUGIN_DIR / "bridge.mjs"
# Пусто = встроенный движок (каталог engine/ рядом с плагином); путь или
# MODULATOR_ENGINE — сторонний клон @pathguided/pi-modulator.
DEFAULT_ENGINE = os.environ.get("MODULATOR_ENGINE") or ""

# Настройки заполняет register(ctx); значения по умолчанию можно переопределить
# в config.yaml (plugins.entries.deepseek-modulator.settings.*).
_SETTINGS: dict[str, Any] = {
    "engine_path": DEFAULT_ENGINE,
    "profile": "deepseek-official-v2",
    "role": "ambient",
    "shadow": False,
    "provider": "",
}

_BRIDGES: dict[str, "_Bridge"] = {}
_BRIDGES_LOCK = threading.RLock()
# Контекст плагина из register(ctx): через него берём cwd сессии публичным API.
_CTX: Any = None
# Вызовы инструментов текущего хода — нужны endTurn движка (серии одиночных вызовов).
_TURN_CALLS: dict[str, list[dict[str, Any]]] = {}
_QUIET_TOOLS = {"modulator_artifact", "modulator_complete_build", "modulator_complete_review"}
_ENV_TRUTHY = {"1", "true", "yes", "on"}


def _env_flag(name: str) -> bool:
    """Проверить, включён ли булев флаг окружения."""
    return os.environ.get(name, "").strip().lower() in _ENV_TRUTHY


def _home_path(*parts: str) -> Path:
    """Вернуть путь внутри HERMES_HOME (для журнала и stderr моста)."""
    try:
        from hermes_constants import get_hermes_home
        base = Path(get_hermes_home())
    except Exception:
        base = Path(os.environ.get("LOCALAPPDATA", ".")) / "hermes"
    return base.joinpath(*parts)


def _session_cwd(fallback: str = "") -> str:
    """Определить рабочую папку текущей сессии (нужна движку для git и путей)."""
    ctx = _CTX
    if ctx is not None:
        try:
            cwd = ctx.session_cwd()
            if cwd:
                return str(cwd)
        except Exception:
            pass
    return fallback or os.getcwd()


def _model_config() -> tuple[str, str]:
    """Вернуть (provider, model) из config.yaml — запасной источник, если хук не передал модель."""
    try:
        from hermes_cli.config import load_config_readonly
        cfg = load_config_readonly() or {}
        model = cfg.get("model") or {}
        return str(model.get("provider") or ""), str(model.get("default") or "")
    except Exception:
        return "", ""


def _provider_default() -> str:
    """Имя провайдера модели из config.yaml или из настроек плагина."""
    if _SETTINGS.get("provider"):
        return str(_SETTINGS["provider"])
    return _model_config()[0]


def _ledger_line(record: dict[str, Any]) -> None:
    """Дописать строку журнала правил в plugin-data/deepseek-modulator/events.jsonl."""
    try:
        path = _home_path("plugin-data", "deepseek-modulator", "events.jsonl")
        path.parent.mkdir(parents=True, exist_ok=True)
        with path.open("a", encoding="utf-8") as fh:
            fh.write(json.dumps(record, ensure_ascii=False) + "\n")
    except Exception:
        logger.debug("deepseek-modulator: ledger write failed", exc_info=True)


def _log_events(session_id: str, kind: str, events: Any) -> None:
    """Записать события движка в лог и журнал plugin-data."""
    for ev in events or []:
        if not isinstance(ev, dict):
            continue
        try:
            logger.info("deepseek-modulator %s session=%s rule=%s action=%s", kind, session_id,
                        ev.get("ruleId"), ev.get("action"))
            _ledger_line({"ts": time.strftime("%Y-%m-%dT%H:%M:%S"), "session_id": session_id,
                          "kind": kind, **ev})
        except Exception:
            logger.debug("deepseek-modulator: event log failed", exc_info=True)


class _BridgeError(RuntimeError):
    """Ошибка моста: процесс не стартовал, закрылся или не ответил вовремя."""


class _Bridge:
    """Долгоживущий Node-процесс с одной сессией движка @pathguided/pi-modulator.

    Обмен построчный JSON по stdio; запросы сериализуются замком. Если процесс
    не ответил за отведённое время, мост убивается и помечается мёртвым — плагин
    дальше молчит (fail-open).
    """

    def __init__(self, session_id: str, model: str, timeout: float = 2.0):
        """Запустить bridge.mjs и выполнить configure для сессии."""
        self.session_id = session_id
        self.model = model
        self.default_timeout = timeout
        self.dead = False
        self._io_lock = threading.Lock()
        self._counter = 0
        self._status: dict[str, Any] = {}
        self._start()

    def _start(self) -> None:
        """Поднять процесс Node и прочитать его строку готовности."""
        node = shutil.which("node") or "node"
        env = dict(os.environ)
        env["MODULATOR_ENGINE"] = str(_SETTINGS.get("engine_path") or DEFAULT_ENGINE)
        stderr_path = _home_path("plugin-data", "deepseek-modulator", "bridge.stderr.log")
        stderr_path.parent.mkdir(parents=True, exist_ok=True)
        self._stderr = open(stderr_path, "a", encoding="utf-8", errors="replace")
        self.proc = subprocess.Popen(
            [node, str(BRIDGE_JS)],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=self._stderr,
            text=True, encoding="utf-8", bufsize=1, env=env, cwd=str(PLUGIN_DIR),
        )
        line = self.proc.stdout.readline()
        if not line.strip():
            raise _BridgeError("bridge exited before ready")
        try:
            ready = json.loads(line)
        except ValueError as exc:
            raise _BridgeError(f"bridge ready line is not JSON: {line[:80]!r}") from exc
        if not ready.get("ready"):
            raise _BridgeError(f"bridge did not report ready: {ready}")

    @property
    def status(self) -> dict[str, Any]:
        """Последний известный ответ configure/status (роль, профиль, статус)."""
        return dict(self._status)

    def request(self, action: str, timeout: Optional[float] = None, **params: Any) -> dict[str, Any]:
        """Отправить действие движку и вернуть ответ (dict) или {'ok': False, 'error': ...}."""
        if self.dead or self.proc.poll() is not None:
            self.dead = True
            return {"ok": False, "error": "bridge is dead"}
        box: dict[str, Any] = {}

        def work() -> None:
            try:
                with self._io_lock:
                    if self.dead:
                        return
                    self._counter += 1
                    rid = self._counter
                    payload = {"id": rid, "action": action, **params}
                    self.proc.stdin.write(json.dumps(payload, ensure_ascii=False) + "\n")
                    self.proc.stdin.flush()
                    while True:
                        line = self.proc.stdout.readline()
                        if not line:
                            raise _BridgeError("bridge closed stdout")
                        try:
                            msg = json.loads(line)
                        except ValueError:
                            continue
                        if msg.get("id") == rid:
                            box["resp"] = msg
                            return
            except Exception as exc:  # noqa: BLE001 — мост не должен ронять ход агента
                box["error"] = str(exc)

        thread = threading.Thread(target=work, daemon=True)
        thread.start()
        thread.join(timeout if timeout is not None else self.default_timeout)
        if thread.is_alive():
            logger.warning("deepseek-modulator: bridge timeout on %s; disabling session bridge", action)
            self.close()
            return {"ok": False, "error": "timeout"}
        if "error" in box:
            logger.warning("deepseek-modulator: bridge error on %s: %s", action, box["error"])
            self.close()
            return {"ok": False, "error": box["error"]}
        resp = box.get("resp") or {"ok": False, "error": "no response"}
        if action in ("configure", "status") and resp.get("ok"):
            self._status = resp
        return resp

    def close(self) -> None:
        """Остановить процесс моста (идемпотентно)."""
        self.dead = True
        proc = getattr(self, "proc", None)
        if proc is not None and proc.poll() is None:
            try:
                proc.stdin.close()
            except Exception:
                pass
            try:
                proc.terminate()
                proc.wait(timeout=2)
            except Exception:
                try:
                    proc.kill()
                except Exception:
                    pass
        try:
            self._stderr.close()
        except Exception:
            pass


def _close_all() -> None:
    """Остановить все мосты при выходе процесса."""
    with _BRIDGES_LOCK:
        for bridge in list(_BRIDGES.values()):
            bridge.close()
        _BRIDGES.clear()


atexit.register(_close_all)


def _make_bridge(session_id: str, model: str) -> Optional[_Bridge]:
    """Создать мост для сессии и сконфигурировать движок текущими настройками."""
    shadow = bool(_SETTINGS.get("shadow")) or _env_flag("MODULATOR_SHADOW")
    try:
        bridge = _Bridge(session_id, model or "")
    except Exception as exc:  # noqa: BLE001
        logger.warning("deepseek-modulator: bridge start failed: %s", exc)
        return None
    provider = _provider_default()
    model_id = model or _model_config()[1]
    resp = bridge.request(
        "configure", timeout=10.0,
        cwd=_session_cwd(), role=str(_SETTINGS.get("role") or "ambient"),
        profileSource=str(_SETTINGS.get("profile") or "deepseek-official-v2"),
        profileSha=_SETTINGS.get("profile_sha") or None,
        specPath=_SETTINGS.get("spec") or None,
        provider=provider, modelId=model_id, shadow=shadow,
    )
    if not resp.get("ok"):
        logger.warning("deepseek-modulator: configure failed: %s", resp.get("error"))
        bridge.close()
        return None
    logger.info("deepseek-modulator: session=%s status=%s role=%s profile=%s sha=%s",
                session_id, resp.get("status"), resp.get("role"), resp.get("profileId"),
                (resp.get("sha256") or "")[:12])
    bridge._status = resp  # noqa: SLF001 — статус хранится тут же, отдельного API нет
    return bridge


def _bridge(session_id: Optional[str], model: str = "") -> Optional[_Bridge]:
    """Вернуть (создав при необходимости) мост сессии; None, если он недоступен."""
    if _env_flag("MODULATOR_OFF"):
        return None
    key = str(session_id or "default")
    with _BRIDGES_LOCK:
        bridge = _BRIDGES.get(key)
        if bridge is not None and not bridge.dead:
            return bridge
        bridge = _make_bridge(key, model)
        if bridge is not None:
            _BRIDGES[key] = bridge
        else:
            _BRIDGES.pop(key, None)
        return bridge


def _drop_bridge(session_id: Optional[str]) -> None:
    """Закрыть и убрать мост сессии (конец сессии или смена роли/профиля)."""
    key = str(session_id or "default")
    with _BRIDGES_LOCK:
        bridge = _BRIDGES.pop(key, None)
        if bridge is not None:
            bridge.close()
    _TURN_CALLS.pop(key, None)


def _on_session_start(session_id: str = "", model: str = "", **_: Any) -> None:
    """Прогреть мост на старте сессии (вне пути инструментов)."""
    try:
        _bridge(session_id, model)
    except Exception:  # noqa: BLE001
        logger.debug("deepseek-modulator: on_session_start failed", exc_info=True)
    return None


def _on_session_end(session_id: str = "", **_: Any) -> None:
    """Закрыть мост, когда сессия завершилась."""
    try:
        _drop_bridge(session_id)
    except Exception:  # noqa: BLE001
        logger.debug("deepseek-modulator: on_session_end failed", exc_info=True)
    return None


def _on_pre_llm_call(session_id: str = "", model: str = "", is_first_turn: bool = False, **_: Any):
    """Начало хода: счётчик хода движка и факт-лист окружения на первом ходу."""
    try:
        bridge = _bridge(session_id, model)
        if bridge is None:
            return None
        key = str(session_id or "default")
        _TURN_CALLS[key] = []
        bridge.request("startTurn")
        if is_first_turn:
            resp = bridge.request("turn1")
            text = resp.get("text") if resp.get("ok") else None
            if text:
                return {"context": text}
        return None
    except Exception:  # noqa: BLE001
        logger.debug("deepseek-modulator: pre_llm_call failed", exc_info=True)
        return None


def _on_pre_tool_call(tool_name: str = "", args: Any = None, session_id: str = "", model: str = "", **_: Any):
    """До вызова инструмента: блокировка опасного обхода и правка аргументов."""
    try:
        if tool_name in _QUIET_TOOLS:
            return None
        bridge = _bridge(session_id)
        if bridge is None:
            return None
        key = str(session_id or "default")
        _TURN_CALLS.setdefault(key, []).append({"name": tool_name, "input": args if isinstance(args, dict) else {}})
        resp = bridge.request("toolCall", toolName=tool_name, args=args if isinstance(args, dict) else {})
        if not resp.get("ok"):
            return None
        _log_events(session_id, "pre_tool_call", resp.get("events"))
        if resp.get("block"):
            reason = str(resp["block"].get("reason") or "blocked by deepseek-modulator")
            return {"action": "block", "message": reason}
        if resp.get("modifiedArgs"):
            return {"action": "modify", "args": dict(resp["modifiedArgs"])}
        return None
    except Exception:  # noqa: BLE001
        logger.debug("deepseek-modulator: pre_tool_call failed", exc_info=True)
        return None


def _on_transform_tool_result(tool_name: str = "", args: Any = None, result: Any = None,
                              session_id: str = "", status: Optional[str] = None, **_: Any):
    """После вызова инструмента: дописать замечания движка к результату (None — молчим)."""
    try:
        if tool_name in _QUIET_TOOLS or not isinstance(result, str):
            return None
        bridge = _bridge(session_id)
        if bridge is None:
            return None
        resp = bridge.request(
            "toolResult", toolName=tool_name, args=args if isinstance(args, dict) else {},
            content=result, isError=(status == "error"),
        )
        if not resp.get("ok"):
            return None
        _log_events(session_id, "transform_tool_result", resp.get("events"))
        notes = [str(n) for n in (resp.get("notes") or []) if n]
        if not notes:
            return None
        return result + "\n\n" + "\n\n".join(notes)
    except Exception:  # noqa: BLE001
        logger.debug("deepseek-modulator: transform_tool_result failed", exc_info=True)
        return None


def _on_post_llm_call(session_id: str = "", **_: Any):
    """Конец хода: отдать движку список вызовов инструментов этого хода."""
    try:
        bridge = _bridge(session_id)
        if bridge is None:
            return None
        key = str(session_id or "default")
        calls = _TURN_CALLS.pop(key, [])
        bridge.request("endTurn", toolCalls=calls)
        return None
    except Exception:  # noqa: BLE001
        logger.debug("deepseek-modulator: post_llm_call failed", exc_info=True)
        return None


def _on_pre_verify(session_id: str = "", **_: Any):
    """Гейт завершения (build/review): удержать агента, пока результат не сдан."""
    try:
        bridge = _bridge(session_id)
        if bridge is None:
            return None
        role = (bridge.status or {}).get("role")
        if role not in ("build", "review"):
            return None
        resp = bridge.request("beforeSettle")
        if not resp.get("ok"):
            return None
        _log_events(session_id, "pre_verify", resp.get("events"))
        nudge = resp.get("nudge")
        if nudge:
            return {"action": "continue", "message": str(nudge)}
        return None
    except Exception:  # noqa: BLE001
        logger.debug("deepseek-modulator: pre_verify failed", exc_info=True)
        return None


def _prompt_section(info: Any) -> str:
    """Секция системного промпта движка (в ambient пусто, в build — контракт задачи)."""
    try:
        session_id = str((info or {}).get("session_id") or "")
        bridge = _BRIDGES.get(session_id)
        if bridge is None or bridge.dead:
            return ""
        resp = bridge.request("systemSections")
        if not resp.get("ok"):
            return ""
        sections = resp.get("sections") or {}
        return "\n\n".join(str(v) for v in sections.values() if v)
    except Exception:  # noqa: BLE001
        return ""


def _modulator_command(raw_args: str = "", session_id: str = "", **_: Any) -> str:
    """Слэш-команда /modulator: статус, роли ambient/off, загрузка профиля и спецификации."""
    parts = (raw_args or "").strip().split()
    verb = parts[0] if parts else "status"
    rest = parts[1:]
    key = str(session_id or "default")
    if verb == "status":
        with _BRIDGES_LOCK:
            bridge = _BRIDGES.get(key)
        if bridge is None:
            return "modulator: мост сессии не запущен (включится на следующем вызове инструмента)"
        resp = bridge.request("status")
        if not resp.get("ok"):
            return f"modulator: ошибка моста: {resp.get('error')}"
        summary = resp.get("summary") or {}
        acted = ", ".join(f"{k}={v}" for k, v in (summary.get("acted") or {}).items()) or "нет"
        would = ", ".join(f"{k}={v}" for k, v in (summary.get("wouldHaveFired") or {}).items()) or "нет"
        return (f"modulator: status={resp.get('status')} role={resp.get('role')} "
                f"profile={resp.get('profileId')} sha={(resp.get('sha256') or '')[:12]} "
                f"model={resp.get('model')} shadow={resp.get('shadow')}\n"
                f"turn={summary.get('turn')} acted: {acted}\nwouldHaveFired: {would}")
    if verb in ("off", "ambient"):
        _SETTINGS["role"] = verb
    elif verb in ("build", "review"):
        return ("modulator: роли build/review в этом порте не включены — им нужны мета-инструменты "
                "modulator_artifact / modulator_complete_build / modulator_complete_review")
    elif verb == "load":
        if not rest:
            return "Использование: /modulator load <id|путь|https-url> [sha256]"
        _SETTINGS["profile"] = rest[0]
        _SETTINGS["profile_sha"] = rest[1] if len(rest) > 1 else None
    elif verb == "spec":
        _SETTINGS["spec"] = " ".join(rest) if rest else None
    else:
        return "Использование: /modulator [status|off|ambient|load <id|путь|url> [sha256]|spec <путь>]"
    _drop_bridge(key)
    bridge = _bridge(key)
    if bridge is None:
        return "modulator: не удалось пересоздать мост (см. logs)"
    resp = bridge.request("status")
    if not resp.get("ok"):
        return f"modulator: ошибка: {resp.get('error')}"
    return (f"modulator: role={resp.get('role')} status={resp.get('status')} "
            f"profile={resp.get('profileId')} (мост пересоздан; счётчики сессии обнулены)")


def register(ctx) -> None:
    """Точка входа плагина: прочитать настройки, повесить хуки и команду."""
    global _CTX
    _CTX = ctx
    try:
        _SETTINGS["engine_path"] = ctx.get_config("engine_path", DEFAULT_ENGINE)
        _SETTINGS["profile"] = ctx.get_config("profile", "deepseek-official-v2")
        _SETTINGS["role"] = ctx.get_config("role", "ambient")
        _SETTINGS["shadow"] = bool(ctx.get_config("shadow", False))
        _SETTINGS["provider"] = ctx.get_config("provider", "") or ""
        _SETTINGS["profile_sha"] = ctx.get_config("profile_sha", None)
        _SETTINGS["spec"] = ctx.get_config("spec", None)
    except Exception:  # noqa: BLE001 — старые версии Hermes могут не знать get_config
        logger.debug("deepseek-modulator: settings fallback to defaults", exc_info=True)
    ctx.register_hook("on_session_start", _on_session_start)
    ctx.register_hook("on_session_end", _on_session_end)
    ctx.register_hook("pre_llm_call", _on_pre_llm_call)
    ctx.register_hook("pre_tool_call", _on_pre_tool_call)
    ctx.register_hook("transform_tool_result", _on_transform_tool_result)
    ctx.register_hook("post_llm_call", _on_post_llm_call)
    ctx.register_hook("pre_verify", _on_pre_verify)
    ctx.register_system_prompt_section("deepseek-modulator", _prompt_section, max_chars=1600)
    ctx.register_command("modulator", _modulator_command,
                         description="Управление deepseek-modulator: status|off|ambient|load|spec",
                         args_hint="<status|off|ambient|load|spec>")
