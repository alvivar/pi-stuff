#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { access, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { listManifests, readManifest, readSystemPrompt, rewriteManifest } from '../src/manifest.mjs';
import { logPath, manifestPath, pipePath, validateAgentName } from '../src/paths.mjs';
import { acquisitionLock, PIPE_REQUEST_TIMEOUT_MS, request } from '../src/pipe.mjs';

// The terminal's program resume token must not pass to runners or other child processes.
delete process.env.OSC7577_TOKEN;

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const runner = path.join(root, 'src', 'runner.mjs');
const command = process.argv[2];
const args = process.argv.slice(3);
const USAGE = {
  spawn: 'pi-dock spawn --name <name> [--fork <path|id>] [--model <provider/id>] [--thinking <level>] [--system-prompt <file>] [--tools <a,b> | --no-tools] [--x key[=value]]...',
  send: 'pi-dock send <name> [--wait] (--file <path> | [--] <text>...)',
  wait: 'pi-dock wait <name> <id>',
  start: 'pi-dock start <name>',
  stop: 'pi-dock stop <name>...',
  ls: 'pi-dock ls',
  logs: 'pi-dock logs <name> [--tail <n>] [--raw] [--follow]',
  show: 'pi-dock show <name>',
  set: 'pi-dock set <name> (--model <provider/id> | --thinking <level> | --system-prompt <file> | --tools <a,b> | --no-tools | --x key[=value])...',
  compact: 'pi-dock compact <name> [--] [instructions...]',
  models: 'pi-dock models [filter]',
  skill: 'pi-dock skill',
  '--help': 'pi-dock [--help]',
};
// Shutdown aborts the current run (in-flight request, running tools) before exiting; that normally takes well under a second.
const STOP_EXIT_TIMEOUT_MS = 5000;
const VALID_THINKING_LEVELS = new Set(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);

function fail(message) {
  console.error(message);
  process.exit(1);
}

function failUsage(reason) {
  fail(reason ? `${reason}\nusage: ${USAGE[command]}` : `usage: ${USAGE[command]}`);
}

function parseCommand(argv, options, maxPositionals) {
  let parsed;
  try {
    parsed = parseArgs({ args: argv, options, allowPositionals: true });
  } catch (error) {
    failUsage(error.message.split(/\.\s/)[0]);
  }
  if (parsed.positionals.length > maxPositionals) {
    failUsage(`Unexpected argument '${parsed.positionals[maxPositionals]}'`);
  }
  // An explicit empty value is likely an unset variable in a script, never "use the default".
  for (const option of ['fork', 'model', 'thinking', 'system-prompt', 'tools', 'file']) {
    if (parsed.values[option] === '') {
      failUsage(`Option '--${option}' must not be empty`);
    }
  }

  return parsed;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function manifestExists(name) {
  try {
    await access(manifestPath(name));
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') {
      return false;
    }
    throw error;
  }
}

async function requireManifest(name) {
  try {
    return await readManifest(name);
  } catch (error) {
    if (error.code === 'ENOENT') {
      fail(`no such agent: ${name}`);
    }
    throw error;
  }
}

function isTimeout(error) {
  return error.code === 'ETIMEDOUT';
}

function failNotResponding(name) {
  fail(`agent ${name} is not responding`);
}

function pipeAbsent(error) {
  return error.code === 'ENOENT' || error.code === 'ECONNREFUSED';
}

function processAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === 'ESRCH') {
      return false;
    }
    throw error;
  }
}

// An invalid name is a mistake in what the user typed, so it fails with the usage line.
function validateName(name) {
  try {
    return validateAgentName(name);
  } catch (error) {
    failUsage(error.message);
  }
}

function validateThinking(level) {
  if (level !== undefined && !VALID_THINKING_LEVELS.has(level)) {
    failUsage(`invalid thinking level: ${level}`);
  }
}

const CONFIG_OPTIONS = {
  model: { type: 'string' },
  thinking: { type: 'string' },
  'system-prompt': { type: 'string' },
  tools: { type: 'string' },
  'no-tools': { type: 'boolean' },
  x: { type: 'string', multiple: true },
};

// The tool list --tools or --no-tools selects, or undefined for neither. Exact names only: the
// SDK would read `*` as a pattern and `+name`/`-name` as changes to the default tools.
function parseTools(values) {
  if (values.tools !== undefined && values['no-tools']) {
    failUsage("Options '--tools' and '--no-tools' cannot be combined");
  }
  if (values['no-tools']) {
    return [];
  }
  if (values.tools === undefined) {
    return undefined;
  }
  const names = values.tools.split(',').map((toolName) => toolName.trim());
  for (const toolName of names) {
    if (toolName === '') {
      failUsage(`Option '--tools' has an empty tool name: '${values.tools}'`);
    }
    if (toolName.includes('*') || toolName.startsWith('+') || toolName.startsWith('-')) {
      failUsage(`Option '--tools' takes exact tool names, not patterns or +/- changes: '${toolName}'`);
    }
  }
  return names;
}

// The --system-prompt file, resolved against this command's cwd, and its content.
async function readSystemPromptOption(values) {
  if (values['system-prompt'] === undefined) {
    return undefined;
  }
  const file = path.resolve(values['system-prompt']);
  return { file, content: await readSystemPrompt(file) };
}

// The session file --fork names, read as `pi --fork` reads it: a path if it has a separator or
// ends in .jsonl, relative to this command's cwd; otherwise an exact session id, looked up in
// Pi's default session directory, this cwd's project first (it reads only headers), then every
// project. Unlike Pi, no id prefix: it could fork another conversation unnoticed.
async function resolveForkSource(value) {
  if (value.includes('/') || value.includes('\\') || value.endsWith('.jsonl')) {
    const file = path.resolve(value);
    // A check for clear errors only: the runner reads the file when it forks.
    try {
      await access(file);
    } catch (error) {
      fail(`cannot access fork source ${value}: ${error.message}`);
    }
    return file;
  }
  const { SessionManager } = await import('@earendil-works/pi-coding-agent');
  const file = SessionManager.findById(process.cwd(), value)
    ?? (await SessionManager.listAll()).find((session) => session.id === value)?.path;
  if (file === undefined) {
    fail(`no session found with id: ${value}`);
  }
  return file;
}

function describeSystemPrompt(manifest) {
  return manifest.systemPrompt === undefined ? '-' : `${Buffer.byteLength(manifest.systemPrompt)} bytes`;
}

function describeTools(manifest) {
  if (manifest.tools === undefined) {
    return '-';
  }
  return manifest.tools.length === 0 ? 'none' : JSON.stringify(manifest.tools);
}

function launchRunner(name, options = {}) {
  const argv = [runner, '--name', name];

  if (options.cwd) {
    argv.push('--cwd', options.cwd);
  }
  if (options.fork) {
    argv.push('--fork', options.fork);
  }
  if (options.model) {
    argv.push('--model', options.model);
  }
  if (options.thinking) {
    argv.push('--thinking', options.thinking);
  }
  if (options.systemPromptFile) {
    argv.push('--system-prompt', options.systemPromptFile);
  }
  if (options.tools?.length === 0) {
    argv.push('--no-tools');
  }
  for (const tool of options.tools ?? []) {
    argv.push('--tool', tool);
  }
  if (options.create) {
    argv.push('--create');
  }
  for (const flag of options.flags ?? []) {
    argv.push('--x', flag);
  }

  const child = spawn(process.execPath, argv, {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  });
  child.unref();
  return child;
}

// Waits for the agent to publish its manifest and answer status. The runner launched for it
// exits 0 when another runner owns the agent, which then answers; any other exit is a failed
// startup, so the wait ends there instead of at the timeout.
async function handshake(name, child, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  let lastStatusError;
  while (Date.now() < deadline) {
    const manifest = await readManifest(name).catch((error) => {
      if (error.code === 'ENOENT') {
        return null;
      }
      throw error;
    });
    if (manifest) {
      try {
        const status = await request(manifest.pipe, { cmd: 'status' }, 250);
        if (status.ok) {
          return { manifest, status };
        }
        lastStatusError = JSON.stringify(status);
      } catch (error) {
        if (!pipeAbsent(error)) {
          lastStatusError = error.message;
        }
      }
    }
    if (child.exitCode > 0 || child.signalCode !== null) {
      break;
    }
    await sleep(250);
  }

  reportHandshakeFailure(name, lastStatusError);
  process.exit(1);
}

function lastLogLine(name) {
  const file = logPath(name);
  if (!existsSync(file)) {
    return null;
  }

  const lines = readFileSync(file, 'utf8').trimEnd().split('\n');
  return lines.at(-1) ?? null;
}

function reportHandshakeFailure(name, lastStatusError) {
  console.error(`handshake failed for ${name}`);
  if (lastStatusError !== undefined) {
    console.error(`status: ${lastStatusError}`);
  }
  console.error(`manifest: ${manifestPath(name)} ${existsSync(manifestPath(name)) ? 'exists' : 'missing'}`);
  console.error(`log: ${logPath(name)} ${existsSync(logPath(name)) ? 'exists' : 'missing'}`);
  const line = lastLogLine(name);
  if (line) {
    console.error(`last log: ${line}`);
  }
  const lock = acquisitionLock(pipePath(name));
  if (process.platform !== 'win32' && existsSync(lock)) {
    console.error(`lock: ${lock} exists: a runner is acquiring the socket, or one was killed while it did or could not remove it; remove it only after every runner of ${name} has exited`);
  }
}

// Keep catalog diagnostics separate from the failure: they are context, not necessarily its cause.
function modelError(modelRuntime, message) {
  const error = new Error(message);
  error.catalogDetail = modelRuntime.getError();
  return error;
}

function failWithCatalogDetail(message, detail) {
  fail(detail ? `${message}\nModel catalog: ${detail}` : message);
}

async function verifyModelAuth(modelRuntime, model) {
  const available = await modelRuntime.getAvailable();
  const configured = available.some((candidate) => candidate.provider === model.provider && candidate.id === model.id);
  if (!configured || !(await modelRuntime.getAuth(model))) {
    throw modelError(modelRuntime, `no usable credentials for ${model.provider}/${model.id}`);
  }
}

function modelRef({ provider, id }) {
  return `${provider}/${id}`;
}

// A model matches if its ref contains the filter, which finds a pasted ref even when the provider
// id has a slash. A filter with a slash also matches the provider and id parts separately.
async function matchingModels(modelRuntime, filter) {
  const query = filter.toLowerCase();
  const slash = query.indexOf('/');
  const matches = (model) => modelRef(model).toLowerCase().includes(query)
    || (slash !== -1
      && model.provider.toLowerCase().includes(query.slice(0, slash))
      && model.id.toLowerCase().includes(query.slice(slash + 1)));
  return (await modelRuntime.getAvailable())
    .filter(matches)
    .sort((a, b) => (modelRef(a) < modelRef(b) ? -1 : 1));
}

async function preflightSpawn(cwd, modelSpec, forkFile) {
  const {
    createAgentSession,
    DefaultResourceLoader,
    getAgentDir,
    ModelRuntime,
    parseSessionEntries,
    SessionManager,
    SettingsManager,
  } = await import('@earendil-works/pi-coding-agent');
  const modelRuntime = await ModelRuntime.create();

  if (modelSpec !== undefined) {
    // The whole ref, not a split at the first slash: provider ids may contain one.
    const model = modelRuntime.getModels().find((candidate) => modelRef(candidate) === modelSpec);
    if (!model) {
      const matches = (await matchingModels(modelRuntime, modelSpec)).map(modelRef);
      const hint = matches.length === 0
        ? 'see: pi-dock models'
        : `did you mean: ${matches.slice(0, 5).join(', ')}${matches.length > 5 ? ', …' : ''}; see: pi-dock models ${modelSpec}`;
      throw modelError(modelRuntime, `model ${modelSpec} not found (${hint})`);
    }

    await verifyModelAuth(modelRuntime, model);
    return;
  }

  // A fork's entries, held in memory, so Pi can select its model before falling back to a default.
  const entries = forkFile === undefined ? undefined : parseSessionEntries(await readFile(forkFile, 'utf8'));
  if (modelRuntime.getAvailableSnapshot().length === 0) {
    throw modelError(modelRuntime, 'no model with usable credentials available');
  }

  const agentDir = getAgentDir();
  const settingsManager = SettingsManager.create(cwd, agentDir);
  // Supply an empty loader without calling reload(): only the runner loads project resources.
  const { session } = await createAgentSession({
    cwd,
    settingsManager,
    resourceLoader: new DefaultResourceLoader({ cwd, agentDir, settingsManager }),
    sessionManager: SessionManager.inMemory(cwd, undefined, entries),
    modelRuntime,
  });
  try {
    await verifyModelAuth(modelRuntime, session.model);
  } finally {
    session.dispose();
  }
}

function lastCompleteLogEvent(name) {
  const file = logPath(name);

  if (!existsSync(file)) {
    return null;
  }

  const body = readFileSync(file);
  const lastNewline = body.lastIndexOf(0x0A);
  if (lastNewline === -1) {
    return null;
  }

  const lines = body.subarray(0, lastNewline).toString('utf8').split('\n');
  const line = lines.at(-1);
  if (!line) {
    return null;
  }

  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

function stateFromLog(name) {
  const event = lastCompleteLogEvent(name);
  return event?.event === 'stopped' ? 'stopped' : 'failed';
}

function formatAge(startedAt) {
  const seconds = Math.max(0, Math.floor((Date.now() - Date.parse(startedAt)) / 1000));
  for (const [unit, size] of [['d', 86400], ['h', 3600], ['m', 60]]) {
    if (seconds >= size) {
      return `${Math.floor(seconds / size)}${unit}`;
    }
  }

  return `${seconds}s`;
}

// Only consult the log when no runner is listening. Any other failure, a timeout included,
// leaves unknown whether it is alive. Our runner refuses status only once it is shutting down.
async function agentState(manifest) {
  let status;
  try {
    status = await request(manifest.pipe, { cmd: 'status' }, 200);
  } catch (error) {
    return pipeAbsent(error) ? stateFromLog(manifest.name) : 'not-responding';
  }
  return status.ok ? status.state : 'stopping';
}

function renderEvent(line) {
  let parsed;
  try {
    parsed = JSON.parse(line);
  } catch {
    return line;
  }

  const { ts, event, text, ...fields } = parsed;
  const header = [ts, event, ...Object.entries(fields).map(([key, value]) => `${key}=${typeof value === 'string' ? value : JSON.stringify(value)}`)].join(' ').replace(/\n/g, '\n  ');
  return text === undefined ? header : `${header}\n${text.replace(/^/gm, '  ')}`;
}

async function spawnCommand(argv) {
  const { values } = parseCommand(argv, { name: { type: 'string' }, fork: { type: 'string' }, ...CONFIG_OPTIONS }, 0);
  if (values.name === undefined) {
    failUsage();
  }
  const name = validateName(values.name);

  validateThinking(values.thinking);
  const tools = parseTools(values);
  // A check for clear errors only: the runner reads the file again, and stores what it read.
  const systemPrompt = await readSystemPromptOption(values);

  if (await manifestExists(name)) {
    fail(`agent already exists: ${name}`);
  }

  const forkFile = values.fork === undefined ? undefined : await resolveForkSource(values.fork);
  const cwd = process.cwd();
  try {
    await preflightSpawn(cwd, values.model, forkFile);
  } catch (error) {
    failWithCatalogDetail(`preflight failed: ${error.message}; no agent was created`, error.catalogDetail);
  }

  const child = launchRunner(name, {
    cwd,
    fork: forkFile,
    model: values.model,
    thinking: values.thinking,
    flags: values.x,
    systemPromptFile: systemPrompt?.file,
    tools,
    create: true,
  });
  const result = await handshake(name, child);
  if (result.status.pid !== child.pid) {
    fail(`agent already exists: ${name}`);
  }

  console.log(`${name} ${result.status.state} ${result.status.model}`);
}

async function wake(manifest) {
  const child = launchRunner(manifest.name);
  return handshake(manifest.name, child);
}

// Names the command the user ran, not the request it sent.
function failRequest(name, error) {
  if (isTimeout(error)) {
    failNotResponding(name);
  }
  fail(`agent ${name} ${command} request failed: ${error.message}`);
}

async function deliver(manifest, msg, timeoutMs) {
  let reply;
  try {
    reply = await request(manifest.pipe, msg, timeoutMs);
  } catch (error) {
    if (!pipeAbsent(error)) {
      failRequest(manifest.name, error);
    }
  }

  if (reply === undefined || reply.error === 'terminal') {
    const { manifest: woken } = await wake(manifest);
    reply = await request(woken.pipe, msg, timeoutMs).catch((error) => failRequest(manifest.name, error));
  }

  return reply;
}

// The --file contents. An empty file is only known once read, so it fails without the usage line.
function readPromptFile(file) {
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch (error) {
    fail(`cannot read prompt file ${file}: ${error.message}`);
  }
  if (text.length === 0) {
    fail('empty prompt');
  }
  return text;
}

async function sendCommand(argv) {
  const { values, positionals: [name, ...words] } = parseCommand(argv, {
    wait: { type: 'boolean' },
    file: { type: 'string' },
  }, Infinity);
  if (name === undefined || (values.file === undefined) === (words.length === 0)) {
    failUsage();
  }

  validateName(name);
  const text = values.file === undefined ? words.join(' ') : readPromptFile(values.file);
  if (text.length === 0) {
    failUsage('empty prompt');
  }

  const manifest = await requireManifest(name);
  const reply = await deliver(manifest, { cmd: 'prompt', text }, PIPE_REQUEST_TIMEOUT_MS);
  if (!reply.ok) {
    fail(`agent ${name} refused send: ${JSON.stringify(reply)}`);
  }
  if (!values.wait) {
    console.log(reply.id);
    return;
  }

  console.error(reply.id);
  await waitForPrompt(manifest, reply.id);
}

async function waitForPrompt(manifest, id) {
  const { name } = manifest;
  const lost = { error: `agent ${name} stopped or crashed before prompt ${id} finished` };
  let end = 0;
  let seen = false;
  let text = '';
  // Reads new log lines; returns { text } once prompt <id> is done, { error } once it can no longer finish.
  const readOutcome = () => {
    let lines;
    ({ lines, end } = readCompleteLines(name, end));
    for (const event of lines.map((line) => JSON.parse(line))) {
      if (seen && event.event === 'spawned') {
        return lost;
      }
      if (event.id !== id && !event.ids?.includes(id)) {
        continue;
      }

      seen = true;
      if (event.event === 'turn') {
        text = '';
      } else if (event.event === 'text') {
        text = event.text;
      } else if (event.event === 'done') {
        return { text };
      } else if (event.event === 'run_failed') {
        return { error: `prompt ${id} failed: ${event.reason}` };
      } else if (event.event === 'dropped') {
        return { error: `prompt ${id} was dropped before it ran` };
      } else if (event.event === 'stopped') {
        return { error: `agent ${name} stopped during prompt ${id}` };
      } else if (event.event === 'failed') {
        return { error: `agent ${name} failed during prompt ${id}: ${event.reason}` };
      }
    }

    return seen ? undefined : { error: `unknown prompt id: ${id}` };
  };

  let outcome = readOutcome();
  while (outcome === undefined) {
    try {
      await request(manifest.pipe, { cmd: 'status' }, PIPE_REQUEST_TIMEOUT_MS);
    } catch (error) {
      if (isTimeout(error)) {
        failNotResponding(name);
      }
      outcome = readOutcome();
      if (outcome === undefined) {
        fail(pipeAbsent(error) ? lost.error : `agent ${name} wait request failed: ${error.message}`);
      }
      break;
    }
    await sleep(500);
    outcome = readOutcome();
  }

  if (outcome.error) {
    fail(outcome.error);
  }
  if (outcome.text) {
    console.log(outcome.text);
  }
}

async function waitCommand(argv) {
  const { positionals: [name, id] } = parseCommand(argv, {}, 2);
  if (id === undefined) {
    failUsage();
  }

  validateName(name);
  await waitForPrompt(await requireManifest(name), id);
}

async function startCommand(argv) {
  const { positionals: [name] } = parseCommand(argv, {}, 1);
  if (name === undefined) {
    failUsage();
  }

  validateName(name);
  const status = await deliver(await requireManifest(name), { cmd: 'status' }, PIPE_REQUEST_TIMEOUT_MS);
  if (!status.ok) {
    fail(`agent ${name} refused start: ${JSON.stringify(status)}`);
  }
  console.log(`${name} ${status.state} ${status.model}`);
}

// Same token formatting as `pi --list-models`.
function formatTokenCount(count) {
  if (count >= 1_000_000) {
    const millions = count / 1_000_000;
    return millions % 1 === 0 ? `${millions}M` : `${millions.toFixed(1)}M`;
  }
  if (count >= 1_000) {
    const thousands = count / 1_000;
    return thousands % 1 === 0 ? `${thousands}K` : `${thousands.toFixed(1)}K`;
  }
  return count.toString();
}

async function modelsCommand(argv) {
  const { positionals: [filter = ''] } = parseCommand(argv, {}, 1);
  const { ModelRuntime } = await import('@earendil-works/pi-coding-agent');
  const modelRuntime = await ModelRuntime.create();
  const models = await matchingModels(modelRuntime, filter);
  if (models.length === 0) {
    failWithCatalogDetail(filter ? `no available models match ${filter}` : 'no available models', modelRuntime.getError());
  }

  const rows = [
    ['model', 'context', 'max-out', 'thinking', 'images'],
    ...models.map((model) => [
      modelRef(model),
      formatTokenCount(model.contextWindow),
      formatTokenCount(model.maxTokens),
      model.reasoning ? 'yes' : 'no',
      model.input.includes('image') ? 'yes' : 'no',
    ]),
  ];
  printTable(rows);
}

function printTable(rows) {
  const widths = rows[0].map((_, column) => Math.max(...rows.map((row) => row[column].length)));
  for (const row of rows) {
    console.log(row.map((cell, column) => cell.padEnd(widths[column])).join('  ').trimEnd());
  }
}

async function lsCommand(argv) {
  parseCommand(argv, {}, 0);
  const rows = [['name', 'state', 'model', 'age']];
  for (const manifest of await listManifests()) {
    rows.push([manifest.name, await agentState(manifest), manifest.model, formatAge(manifest.startedAt)]);
  }
  printTable(rows);
}

async function showCommand(argv) {
  const { positionals: [name] } = parseCommand(argv, {}, 1);
  if (name === undefined) {
    failUsage();
  }

  validateName(name);
  const manifest = await requireManifest(name);
  console.log([
    `name ${manifest.name}`,
    `state ${await agentState(manifest)}`,
    `model ${manifest.model}`,
    `thinking ${manifest.thinking ?? '-'}`,
    `flags ${JSON.stringify(manifest.flags)}`,
    `system-prompt ${describeSystemPrompt(manifest)}`,
    `tools ${describeTools(manifest)}`,
    `cwd ${manifest.cwd}`,
    `session ${manifest.sessionFile}`,
    `created ${manifest.startedAt}`,
  ].join('\n'));
}

function readCompleteLines(name, offset) {
  const body = readFileSync(logPath(name));
  const end = Math.max(offset, body.lastIndexOf(0x0A) + 1);
  return { lines: body.subarray(offset, end).toString('utf8').split('\n').slice(0, -1), end };
}

async function logsCommand(argv) {
  const { values, positionals: [name] } = parseCommand(argv, {
    tail: { type: 'string' },
    raw: { type: 'boolean' },
    follow: { type: 'boolean' },
  }, 1);
  if (name === undefined) {
    failUsage();
  }
  if (values.tail !== undefined && !/^[1-9]\d*$/.test(values.tail)) {
    failUsage(`Option '--tail' must be a positive integer, got '${values.tail}'`);
  }

  validateName(name);
  // The log alone, so a spawn that failed before it wrote the manifest can still be read.
  if (!existsSync(logPath(name))) {
    await requireManifest(name);
    fail(`no log for agent: ${name}`);
  }

  const print = (lines) => {
    for (const line of lines) {
      console.log(values.raw ? line : renderEvent(line));
    }
  };
  let { lines, end } = readCompleteLines(name, 0);
  print(values.tail === undefined ? lines : lines.slice(-Number(values.tail)));
  while (values.follow) {
    await sleep(500);
    ({ lines, end } = readCompleteLines(name, end));
    print(lines);
  }
}

async function confirmPipeAbsent(manifest, name) {
  try {
    await request(manifest.pipe, { cmd: 'status' });
  } catch (error) {
    if (pipeAbsent(error)) {
      return;
    }
    if (error.code === 'ETIMEDOUT') {
      failNotResponding(name);
    }
    fail(`agent ${name} liveness check failed: ${error.message}`);
  }
  // Any reply, even a refusal from a runner shutting down, means something still listens.
  fail(`agent ${name} is running — stop it first`);
}

async function setCommand(argv) {
  const { values, positionals: [name] } = parseCommand(argv, CONFIG_OPTIONS, 1);
  // values holds only the options given, and set needs at least one.
  if (name === undefined || Object.keys(values).length === 0) {
    failUsage();
  }

  validateName(name);
  validateThinking(values.thinking);
  const tools = parseTools(values);
  const systemPrompt = await readSystemPromptOption(values);
  const manifest = await requireManifest(name);
  await confirmPipeAbsent(manifest, name);

  if (values.model !== undefined) {
    try {
      await preflightSpawn(manifest.cwd, values.model);
    } catch (error) {
      failWithCatalogDetail(`preflight failed: ${error.message}; no agent was changed`, error.catalogDetail);
    }
  }

  const updated = {
    name: manifest.name,
    sessionFile: manifest.sessionFile,
    cwd: manifest.cwd,
    model: values.model ?? manifest.model,
    thinking: values.thinking ?? manifest.thinking,
    flags: values.x ?? manifest.flags,
    systemPrompt: systemPrompt?.content ?? manifest.systemPrompt,
    tools: tools ?? manifest.tools,
    pipe: manifest.pipe,
    startedAt: manifest.startedAt,
  };

  await rewriteManifest(name, updated);
  console.log(`${name} model=${updated.model} thinking=${updated.thinking ?? '-'} flags=${JSON.stringify(updated.flags)} system-prompt=${describeSystemPrompt(updated)} tools=${describeTools(updated)}`);
}

async function compactCommand(argv) {
  const { positionals: [name, ...words] } = parseCommand(argv, {}, Infinity);
  if (name === undefined) {
    failUsage();
  }

  const instructions = words.join(' ');
  validateName(name);
  const msg = instructions.length > 0 ? { cmd: 'compact', instructions } : { cmd: 'compact' };
  const reply = await deliver(await requireManifest(name), msg, null);
  if (!reply.ok) {
    if (reply.error === 'busy') {
      fail(`agent ${name} is busy`);
    }
    fail(`agent ${name} compaction failed: ${reply.error}`);
  }

  console.log(`${name} compacted`);
}

// Returns the outcome to print after the name; throws on an operational failure, whose message
// stopCommand prefixes with `agent <name>`.
async function stopAgent({ name, pipe }) {
  let reply;
  try {
    reply = await request(pipe, { cmd: 'stop' }, PIPE_REQUEST_TIMEOUT_MS);
  } catch (error) {
    // Only nobody listening proves the agent is off; any other failure leaves it possibly alive.
    if (pipeAbsent(error)) {
      return `already ${stateFromLog(name)}`;
    }
    if (isTimeout(error)) {
      throw new Error('is not responding');
    }
    throw new Error(`stop request failed: ${error.message}`);
  }
  if (!reply.ok) {
    throw new Error(`refused stop: ${JSON.stringify(reply)}`);
  }

  const deadline = Date.now() + STOP_EXIT_TIMEOUT_MS;
  while (processAlive(reply.pid)) {
    if (Date.now() > deadline) {
      throw new Error(`did not exit within ${STOP_EXIT_TIMEOUT_MS / 1000}s; PID ${reply.pid} is still shutting down`);
    }
    await sleep(50);
  }
  return 'stopped';
}

async function stopCommand(argv) {
  const { positionals: names } = parseCommand(argv, {}, Infinity);
  if (names.length === 0) {
    failUsage();
  }

  // The whole list is checked before anything is stopped, so a typo cannot cause a partial power-off.
  const manifests = [];
  for (const [index, name] of names.entries()) {
    validateName(name);
    if (names.indexOf(name) !== index) {
      failUsage(`duplicate agent name: ${name}`);
    }
    manifests.push(await requireManifest(name));
  }

  let failed = false;
  for (const manifest of manifests) {
    try {
      console.log(`${manifest.name} ${await stopAgent(manifest)}`);
    } catch (error) {
      console.error(`agent ${manifest.name} ${error.message}`);
      failed = true;
    }
  }
  if (failed) {
    process.exit(1);
  }
}

function skillCommand(argv) {
  parseCommand(argv, {}, 0);
  process.stdout.write(readFileSync(path.join(root, 'skills', 'pi-dock', 'SKILL.md')));
}

const HELP = `pi-dock — resident AI agents with durable Pi sessions

Usage:
${Object.values(USAGE).map((line) => `  ${line}`).join('\n')}

Example:
  pi-dock models haiku
  pi-dock spawn --name w1 --model anthropic/claude-haiku-4-5
  pi-dock send w1 --wait "Summarize README.md in three bullets"
  pi-dock logs w1 --tail 5
  pi-dock show w1
  pi-dock stop w1

Essentials:
  Agents are resident. spawn creates an idle agent in the current directory; send queues a prompt
  and prints its id; wait <name> <id>, or send --wait, prints the run's final text. stop powers the
  agent off and keeps its memory; start, send and compact wake it again. ls and show report the
  state (idle, running, compacting, stopping, stopped, failed or not-responding), logs the event
  log. Every command exits 0 on success and 1 on error.

Warnings:
  Agents load <cwd>/.pi config and extensions WITHOUT asking for project trust.
  There are NO limits: an agent runs until stop or a crash, including idle work from extensions.

AI agents: read the output of pi-dock skill before using pi-dock. It is the full operating guide,
also shipped as the pi-dock Pi skill.`;

try {
  if (command === undefined || command === '--help') {
    parseCommand(args, {}, 0);
    console.log(HELP);
  } else if (command === 'spawn') {
    await spawnCommand(args);
  } else if (command === 'send') {
    await sendCommand(args);
  } else if (command === 'wait') {
    await waitCommand(args);
  } else if (command === 'start') {
    await startCommand(args);
  } else if (command === 'ls') {
    await lsCommand(args);
  } else if (command === 'show') {
    await showCommand(args);
  } else if (command === 'logs') {
    await logsCommand(args);
  } else if (command === 'set') {
    await setCommand(args);
  } else if (command === 'models') {
    await modelsCommand(args);
  } else if (command === 'compact') {
    await compactCommand(args);
  } else if (command === 'stop') {
    await stopCommand(args);
  } else if (command === 'skill') {
    skillCommand(args);
  } else {
    fail(`unknown command: ${command}; run pi-dock --help`);
  }
} catch (error) {
  fail(error.message);
}
