// JSON-lines мост между Python-плагином Hermes и движком @pathguided/pi-modulator.
//
// Один процесс = одна сессия Hermes. Движок (src/engine.mjs) Pi-free: он ждёт имена
// инструментов Pi (edit/write/read/bash) и их аргументы, поэтому здесь же лежит
// перевод имён и форм аргументов Hermes -> Pi и обратно (для директивы modify).
//
// Запрос:  {"id": 1, "action": "<имя>", ...параметры}\n
// Ответ:   {"id": 1, "ok": true, ...поля}\n   либо {"id": 1, "ok": false, "error": "..."}\n

import { createInterface } from 'node:readline';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// Движок по умолчанию — встроенный (каталог engine/ рядом с этим файлом);
// PI_MODULATOR_ENGINE перекрывает путь на сторонний клон.
const HERE = dirname(fileURLToPath(import.meta.url));
const engineRoot = process.env.PI_MODULATOR_ENGINE || join(HERE, 'engine');

// Движок грузим один раз на процесс: профиль и правила читаются из кеша модуля.
const [{ createModulatorSession }, { loadProfile, matchesModel }, { parseSpecMarkdown }] = await Promise.all([
  import(pathToFileURL(join(engineRoot, 'src', 'engine.mjs')).href),
  import(pathToFileURL(join(engineRoot, 'src', 'profile-loader.mjs')).href),
  import(pathToFileURL(join(engineRoot, 'src', 'spec-parser.mjs')).href),
]);

/** Состояние одной сессии: конфигурация + живой движок. */
const st = {
  cwd: process.cwd(),
  role: 'ambient',
  profileSource: 'deepseek-official-v2',
  profileSha: null,
  specPath: null,
  languageRuntime: null,
  difficulty: null,
  shadow: false,
  provider: '',
  modelId: '',
  home: homedir(),
  cacheDir: null,
  scratchDir: null,
  // производное
  loadedProfile: null,
  loadedSha: null,
  loadedSource: null,
  spec: null,
  session: null,
  status: 'uninitialized',
  error: null,
  profileId: null,
};

/**
 * Перевести вызов инструмента Hermes в форму, которую понимает движок Pi.
 * Возвращает { name, input } — имя инструмента Pi и его аргументы.
 */
function toPiTool(toolName, args) {
  const a = args && typeof args === 'object' ? args : {};
  switch (toolName) {
    case 'write_file':
      return { name: 'write', input: { path: a.path, content: a.content } };
    case 'patch':
      // У Hermes patch бывает в двух формах: старая (old_string/new_string) и V4A (patch).
      // Якорные правила движка имеют смысл только для старой формы.
      if (typeof a.old_string === 'string' && typeof a.new_string === 'string') {
        return {
          name: 'edit',
          input: {
            path: a.path,
            edits: [{ oldText: a.old_string, newText: a.new_string }],
            replace_all: Boolean(a.replace_all),
          },
        };
      }
      return { name: 'patch', input: a };
    case 'read_file':
      return {
        name: 'read',
        input: {
          path: a.path,
          ...(a.offset !== undefined ? { offset: a.offset } : {}),
          ...(a.limit !== undefined ? { limit: a.limit } : {}),
        },
      };
    case 'terminal':
      return { name: 'bash', input: { command: a.command } };
    case 'search_files':
      return { name: 'grep', input: { pattern: a.pattern, path: a.path } };
    default:
      return { name: toolName, input: a };
  }
}

/**
 * Обратный перевод: что из изменённого движком входа нужно вернуть Hermes как modify.
 * Возвращает частичный args для инструмента Hermes или null, если менять нечего.
 */
function fromPiModification(toolName, piName, piInput) {
  if (piName === 'read' && toolName === 'read_file') {
    const partial = {};
    if (piInput.offset !== undefined) partial.offset = piInput.offset;
    if (piInput.limit !== undefined) partial.limit = piInput.limit;
    return Object.keys(partial).length ? partial : null;
  }
  return null;
}

/** Собрать (или пересобрать) профиль, спецификацию и сессию движка по текущему st. */
async function rebuild() {
  st.session = null;
  st.spec = null;
  st.error = null;

  if (st.role === 'off' || st.profileSource === 'off') {
    st.session = createModulatorSession({ cwd: st.cwd, role: 'off', profile: null, spec: null, shadowMode: st.shadow, home: st.home });
    st.status = 'off';
    return;
  }

  // Профиль перечитываем только при смене источника или пина SHA.
  if (!st.loadedProfile || st.loadedSource !== st.profileSource || st.loadedSha !== st.profileSha) {
    const res = await loadProfile({
      source: st.profileSource,
      expectedSha256: st.profileSha || null,
      cacheDir: st.cacheDir || undefined,
    });
    st.loadedProfile = res.profile;
    st.loadedSha = res.sha256;
    st.loadedSource = st.profileSource;
    st.profileId = res.profile?.profile_id ?? null;
  }

  // Активация по модели — как в Pi-адаптере: не совпал provider/model, движок молчит.
  let effectiveRole = st.role;
  if (st.provider || st.modelId) {
    const matched = matchesModel(st.loadedProfile, st.provider, st.modelId);
    if (!matched) {
      effectiveRole = 'off';
      st.status = 'model-mismatch';
    } else {
      st.status = 'active';
    }
  } else {
    st.status = 'active';
  }

  if (st.specPath) {
    const text = await readFile(st.specPath, 'utf8');
    st.spec = parseSpecMarkdown(text, st.specPath);
  }

  st.session = createModulatorSession({
    cwd: st.cwd,
    scratchDir: st.scratchDir || undefined,
    role: effectiveRole,
    profile: st.loadedProfile,
    spec: st.spec,
    languageRuntime: st.languageRuntime,
    difficulty: st.difficulty,
    shadowMode: st.shadow,
    home: st.home,
  });
}

/** Что делают хуки: один словарь «действие -> функция». */
const actions = {
  async ping() {
    return { pong: true, engineRoot, node: process.version, pid: process.pid };
  },

  async configure(params = {}) {
    for (const key of ['cwd', 'role', 'profileSource', 'profileSha', 'specPath', 'languageRuntime',
      'difficulty', 'shadow', 'provider', 'modelId', 'home', 'cacheDir', 'scratchDir']) {
      if (params[key] !== undefined) st[key] = params[key];
    }
    await rebuild();
    return {
      status: st.status,
      role: st.role,
      profileId: st.profileId,
      sha256: st.loadedSha,
      engineRoot,
    };
  },

  async status() {
    return {
      status: st.status,
      role: st.role,
      profileId: st.profileId,
      sha256: st.loadedSha,
      model: `${st.provider}/${st.modelId}`,
      shadow: st.shadow,
      summary: st.session ? st.session.summary() : null,
    };
  },

  async summary() {
    return { summary: st.session ? st.session.summary() : null };
  },

  async systemSections() {
    const sections = st.session ? st.session.systemSections() : {};
    return { sections };
  },

  async turn1() {
    const text = st.session ? st.session.turn1Message() : null;
    return { text: text || null };
  },

  async startTurn() {
    if (st.session) st.session.startTurn();
    return {};
  },

  async toolCall({ toolName = '', args = {} } = {}) {
    if (!st.session) return { events: [] };
    const { name, input } = toPiTool(toolName, args);
    const res = st.session.toolCall(name, input) || {};
    const out = { events: res.events || [] };
    if (res.block && res.block.reason) out.block = { reason: res.block.reason };
    // Если движок дописал аргументы (расширение мелких чтений и т.п.) — вернуть их Hermes.
    if (res.input && res.input !== input) {
      const partial = fromPiModification(toolName, name, res.input);
      if (partial) out.modifiedArgs = partial;
    }
    return out;
  },

  async toolResult({ toolName = '', args = {}, content = '', isError = false } = {}) {
    if (!st.session) return { notes: [], events: [] };
    const { name, input } = toPiTool(toolName, args);
    const res = st.session.toolResult({
      toolName: name,
      input,
      content: typeof content === 'string' ? content : JSON.stringify(content ?? ''),
      isError: Boolean(isError),
    }) || {};
    return { notes: res.notes || [], events: res.events || [] };
  },

  async endTurn({ toolCalls = [] } = {}) {
    if (!st.session) return {};
    const mapped = (Array.isArray(toolCalls) ? toolCalls : []).map(call => {
      const { name, input } = toPiTool(call?.name ?? '', call?.input ?? {});
      return { name, input };
    });
    st.session.endTurn(mapped);
    return {};
  },

  async beforeSettle() {
    const res = st.session ? st.session.beforeSettle() : {};
    return { nudge: res.nudge || null, events: res.events || [] };
  },

  async recordArtifact({ kind, payload } = {}) {
    const res = st.session ? st.session.recordArtifact({ kind, payload }) : { ok: false };
    return res;
  },

  async evaluateBuildCompletion(params = {}) {
    const res = st.session ? st.session.evaluateBuildCompletion(params) : { ok: true };
    return res;
  },

  async evaluateReviewCompletion(params = {}) {
    const res = st.session ? st.session.evaluateReviewCompletion(params) : { ok: true };
    return res;
  },
};

/** Выполнить одну строку-запрос и отдать строку-ответ. */
async function handleLine(line) {
  let req;
  try {
    req = JSON.parse(line);
  } catch (err) {
    return JSON.stringify({ id: null, ok: false, error: `bad JSON: ${err.message}` });
  }
  const fn = actions[req.action];
  if (!fn) {
    return JSON.stringify({ id: req.id ?? null, ok: false, error: `unknown action: ${req.action}` });
  }
  try {
    const out = await fn(req);
    return JSON.stringify({ id: req.id ?? null, ok: true, ...out });
  } catch (err) {
    return JSON.stringify({ id: req.id ?? null, ok: false, error: String(err?.message || err) });
  }
}

// Готовность сообщаем сразу, чтобы Python не гадал, успел ли Node инициализироваться.
process.stdout.write(JSON.stringify({ ready: true, node: process.version, engineRoot }) + '\n');

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
let chain = Promise.resolve();
rl.on('line', (line) => {
  if (!line.trim()) return;
  // Запросы сериализуем: состояние движка не потокобезопасно.
  chain = chain.then(async () => {
    const out = await handleLine(line);
    process.stdout.write(out + '\n');
  });
});
rl.on('close', () => {
  chain.then(() => process.exit(0));
});
