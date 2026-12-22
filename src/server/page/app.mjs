// The page. It shows only what the server sends, always as plain text: every value goes in
// through textContent. The functions before "The page itself" need no browser and have tests.

const LABEL_WORDS = { enforced: 'enforced', watched: 'watched', unavailable: 'not available here' };
const MAX_BODY_BYTES = 64 * 1024;
const FILES_AT_ONCE = 2000;
const NAMES_IN_RESULT = 1000;

const LIMITS = [
  { name: 'memoryMb', control: 'memory', title: 'Memory', unit: 'MB' },
  { name: 'cpuPercent', control: 'cpu', title: 'Processor', unit: '%', hint: '100 % is one full processor core.' },
  { name: 'maxProcesses', control: 'processes', title: 'Processes', unit: 'at once', hint: 'A process is one running program.' },
  { name: 'timeSeconds', control: 'time', title: 'Time', unit: 'seconds' },
  { name: 'diskMb', control: 'disk', title: 'New data on disk', unit: 'MB' },
];

const ENDING_WORDS = {
  exited: 'The program ended by itself.',
  'install-failed': 'The install command failed, so the main command did not run.',
  stopped: 'You stopped the run.',
  time: 'The run was stopped because it reached the time limit.',
  memory: 'The run was stopped because it reached the memory limit.',
  processes: 'The run was stopped because it reached the limit for processes.',
  disk: 'The run was stopped because it reached the disk limit.',
  'runner-lost': 'The part of the app that watches the run ended unexpectedly.',
  interrupted: 'The app was closed during the run.',
};

const STATE_WORDS = {
  preparing: 'Copying the project',
  installing: 'Installing',
  running: 'Running',
  stopping: 'Stopping',
  sealing: 'Collecting the changes',
  stuck: 'The run could not be stopped',
  discarding: 'Deleting the copy',
};

const KIND_WORDS = { added: 'new', changed: 'changed', deleted: 'deleted', unchanged: 'not changed' };

/** The words for a control. An unknown label is never shown as protection. */
export const labelWords = (label) => LABEL_WORDS[label] ?? LABEL_WORDS.unavailable;

/** Which list of the review a file belongs to. */
export function groupOf(change) {
  if (!change.keepable) return 'fixed';
  return change.risks.length > 0 ? 'risky' : 'plain';
}

/** Only an ordinary file of a run that ended by itself starts ticked. */
export const startsTicked = (change, ending) => ending === 'exited' && groupOf(change) === 'plain';

/** Three or more neighbours become one [from, to] pair, so that a large choice stays a small request. */
export function toRanges(numbers) {
  const ranges = [];
  for (const n of [...numbers].sort((a, b) => a - b)) {
    if (ranges.at(-1)?.[1] === n - 1) ranges.at(-1)[1] = n;
    else ranges.push([n, n]);
  }
  return ranges.flatMap(([from, to]) => (to - from < 2 ? Array.from({ length: to - from + 1 }, (_, i) => from + i) : [[from, to]]));
}

export const tooManyToSend = (body) => new TextEncoder().encode(JSON.stringify(body)).length > MAX_BODY_BYTES;

export function size(bytes) {
  if (bytes < 1000) return `${bytes} bytes`;
  if (bytes < 1e6) return `${(bytes / 1000).toFixed(1)} KB`;
  return `${(bytes / 1e6).toFixed(1)} MB`;
}

/**
 * Keeps the first `head` and the last `tail` characters of a long output.
 * @returns {(item: { length: number }) => { remove: object[], dropped: number }} what to take off
 *   the page after adding an item, and how much was taken off in all
 */
export function createOutputWindow({ head = 1e6, tail = 4e6 } = {}) {
  let first = 0;
  let last = 0;
  let dropped = 0;
  const items = [];
  return (item) => {
    const remove = [];
    if (items.length === 0 && first + item.length <= head) {
      first += item.length;
      return { remove, dropped };
    }
    items.push(item);
    last += item.length;
    while (last > tail && items.length > 1) {
      const oldest = items.shift();
      last -= oldest.length;
      dropped += oldest.length;
      remove.push(oldest);
    }
    return { remove, dropped };
  };
}

// ---------------------------------------------------------------------------
// The page itself

if (globalThis.document) openPage();

function openPage() {
  const $ = (id) => document.getElementById(id);
  const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
  const number = (value) => value.toLocaleString('en');
  const show = (id, visible) => { $(id).hidden = !visible; };

  /** Makes an element. Strings become text, never markup. */
  function el(tag, properties = {}, ...children) {
    const element = document.createElement(tag);
    for (const [name, value] of Object.entries(properties)) {
      if (name in element) element[name] = value;
      else element.setAttribute(name, value);
    }
    element.append(...children.filter((child) => child !== undefined));
    return element;
  }

  let state; // the last answer of /api/state
  let view;
  let dismissed; // a finished run the user has moved on from
  let following; // the run whose events are being read
  let review; // what the review page has loaded

  // --- Talking to the server -------------------------------------------------

  class ApiError extends Error {
    constructor(status, error) {
      super(error?.message ?? 'The app did not answer as expected.');
      Object.assign(this, { status, ...error });
    }
  }

  async function request(method, address, body, signal) {
    let response;
    try {
      response = await fetch(address, {
        method,
        signal,
        headers: { Authorization: `Bearer ${sessionStorage.getItem('token')}`, ...(body && { 'Content-Type': 'application/json' }) },
        body: body && JSON.stringify(body),
      });
    } catch (error) {
      throw new ApiError(0, { code: 'offline', message: 'The app does not answer. Is it still running in the terminal?', cause: error });
    }
    if (response.ok) return response;
    const { error } = await response.json().catch(() => ({}));
    if (error?.code === 'signed-out') signOut();
    throw new ApiError(response.status, error);
  }
  const get = async (address) => (await request('GET', address)).json();
  const post = async (address, body = {}) => (await request('POST', address, body)).json();

  // --- Views -----------------------------------------------------------------

  const STEPS = { setup: 'setup', run: 'run', review: 'review' };

  function go(next, title) {
    const changed = view !== next;
    view = next;
    for (const section of document.querySelectorAll('main > section')) section.hidden = section.id !== `view-${next}`;
    show('steps', next in STEPS);
    for (const step of document.querySelectorAll('#steps li')) {
      if (step.dataset.step === STEPS[next]) step.setAttribute('aria-current', 'step');
      else step.removeAttribute('aria-current');
    }
    const heading = document.querySelector(`#view-${next} h1`);
    if (title) heading.textContent = title;
    document.title = `${heading.textContent} – Local sandbox`;
    if (changed) {
      scrollTo(0, 0);
      heading.focus();
    } else if (title && $('announce').textContent !== title) $('announce').textContent = title;
  }

  function signOut() {
    sessionStorage.removeItem('token');
    following?.abort();
    following = undefined;
    go('signin');
    $('code').focus();
  }

  async function refresh() {
    state = await get('/api/state');
    render();
  }

  function render() {
    const { capabilities, run } = state;
    fillCapabilities();
    if (run && run.id !== dismissed) {
      if (['preparing', 'installing', 'running', 'stopping', 'sealing', 'stuck', 'discarding'].includes(run.state)) {
        renderRun(run);
        return;
      }
      if (run.state === 'review') {
        renderReview(run);
        return;
      }
      if (run.state === 'keeping') {
        renderInterruptedKeep();
        return;
      }
      if (run.state === 'failed') {
        renderResult('The run did not start', run.problem ?? 'There is nothing to review.', [], 'Set up another run');
        return;
      }
    }
    go(capabilities.canRun ? 'setup' : 'blocked');
  }

  function renderResult(title, text, files, button, action = () => { dismissed = state.run?.id; refresh().catch(offline); }) {
    $('result-text').textContent = text;
    $('result-files').replaceChildren(...files.slice(0, NAMES_IN_RESULT).map((path) => el('li', {}, el('span', { className: 'path' }, path))),
      ...(files.length > NAMES_IN_RESULT ? [el('li', {}, `and ${number(files.length - NAMES_IN_RESULT)} more`)] : []));
    $('result-error').textContent = '';
    $('again').textContent = button;
    $('again').onclick = action;
    go('result', title);
  }

  // --- What this computer can do -----------------------------------------------

  function strength(id) {
    const { label, note } = state.capabilities.controls[id] ?? { label: 'unavailable' };
    return [el('b', {}, labelWords(label)), note ?? ''];
  }

  function setupStep({ title, commands, undo, warning }) {
    const lines = (list) => list.join('\n');
    const copy = el('button', { type: 'button' }, 'Copy the commands');
    copy.onclick = async () => {
      await navigator.clipboard.writeText(lines(commands));
      copy.textContent = 'Copied';
    };
    return el('div', { className: 'notice step' },
      el('h3', {}, title),
      el('p', {}, 'This needs an administrator. Run these commands in a terminal, then press “Check again”.'),
      el('pre', {}, lines(commands)),
      warning ? el('p', { className: 'notice caution' }, warning) : undefined,
      el('p', { className: 'line' }, copy, checkButton()),
      el('p', { className: 'hint', 'data-check-result': '', role: 'status' }),
      undo.length > 0 ? el('details', {}, el('summary', {}, 'How to undo this'), el('pre', {}, lines(undo))) : undefined);
  }

  const checkButton = () => el('button', { type: 'button', 'data-check': '' }, 'Check again');

  function fillCapabilities() {
    const { capabilities, ranges, defaults } = state;
    if (!capabilities.canRun) {
      $('refusals').replaceChildren(...capabilities.refusals.map(({ message, fix }) => el('li', {},
        el('p', {}, el('strong', {}, message)),
        fix ? el('p', {}, `How to fix it: ${fix}`) : el('p', {}, 'The app does not know a fix for this.'))));
    }
    $('blocked-setup').replaceChildren(...(capabilities.canRun ? [] : capabilities.setup.map(setupStep)));
    $('setup-steps').replaceChildren(...(capabilities.canRun ? capabilities.setup.map(setupStep) : []));

    if (!$('memoryMb')) $('limits').append(...LIMITS.map((limit) => limitRow(limit, ranges[limit.name], defaults[limit.name])));
    for (const row of document.querySelectorAll('.control')) {
      const id = row.dataset.control;
      row.dataset.label = capabilities.controls[id]?.label ?? 'unavailable';
      row.querySelector('.strength').replaceChildren(...strength(id));
    }
    for (const { name } of LIMITS) {
      const missing = $(name).closest('.control').dataset.label === 'unavailable';
      $(name).disabled = missing;
      show(`${name}-gap`, missing);
      if (!missing) $(`${name}-accept`).checked = false;
    }
    const noNetwork = capabilities.controls.networkOn?.label !== 'enforced' && capabilities.controls.networkOn?.label !== 'watched';
    const [off, on] = document.getElementsByName('network');
    on.disabled = noNetwork;
    if (noNetwork) off.checked = true;
    $('install').disabled = noNetwork;
    show('no-npm', !capabilities.npmAvailable);
    $('tools').replaceChildren(...capabilities.tools.map(({ path, reason }) => el('li', {}, el('span', { className: 'path' }, path), ` – ${reason}`)));
    show('notes-block', capabilities.notes.length > 0);
    $('notes').replaceChildren(...capabilities.notes.map((note) => el('li', {}, note)));
  }

  function limitRow({ name, control, title, unit, hint = '' }, { min, max }, value) {
    return el('div', { className: 'control', 'data-control': control },
      el('div', { className: 'field' },
        el('label', { htmlFor: name }, title),
        el('div', { className: 'number' },
          el('input', { id: name, type: 'number', inputMode: 'numeric', min, max, step: 1, value: Math.min(value, max), 'aria-describedby': `${name}-unit ${name}-hint ${name}-strength ${name}-error` }),
          el('span', { id: `${name}-unit` }, unit)),
        el('p', { id: `${name}-error`, className: 'error' }),
        el('p', { id: `${name}-hint`, className: 'hint' }, `From ${number(min)} to ${number(max)}. ${hint}`),
        el('label', { id: `${name}-gap`, hidden: true }, el('input', { id: `${name}-accept`, type: 'checkbox' }), 'Run without this limit')),
      el('p', { className: 'strength', id: `${name}-strength` }));
  }

  document.addEventListener('click', async ({ target }) => {
    if (!target.matches?.('[data-check]')) return;
    const result = target.closest('section, .step').querySelector('[data-check-result]');
    target.disabled = true;
    result.textContent = 'Testing the sandbox. This can take a minute.';
    try {
      await post('/api/capabilities/check');
      await refresh();
      $('announce').textContent = state.capabilities.canRun ? 'The test has finished.' : 'The test has finished. This computer still cannot run the sandbox.';
      if (target.isConnected) result.textContent = 'The test has finished. This page shows the new result.';
      else document.querySelector(`#view-${view} [data-check]`)?.focus(); // the button was drawn again
    } catch (error) {
      result.textContent = error.message;
    }
    target.disabled = false;
  });

  // --- Setting up a run ----------------------------------------------------------

  const readable = [];
  const FIELD_INPUTS = { 'source.path': 'source-path', 'source.url': 'source-url', command: 'command', install: 'install', readable: 'readable', destination: 'destination', path: 'source-path' };

  function clearErrors(form) {
    for (const input of form.querySelectorAll('[aria-invalid]')) input.removeAttribute('aria-invalid');
    for (const error of form.querySelectorAll('.error')) error.textContent = '';
  }

  /** Shows an error beside its field when there is one, and otherwise in `fallback`. */
  function showError(error, fallback) {
    const id = FIELD_INPUTS[error.field] ?? error.field?.replace(/^limits\./, '');
    const input = id && $(id);
    if (!input || !$(`${id}-error`) || input.closest('[hidden]')) {
      fallback.textContent = error.message;
      return;
    }
    $(`${id}-error`).textContent = error.message;
    input.setAttribute('aria-invalid', 'true');
    input.focus();
  }

  function renderReadable() {
    $('readable-list').replaceChildren(...readable.map((path) => {
      const remove = el('button', { type: 'button', className: 'link' }, 'Remove', el('span', { className: 'unseen' }, ` ${path}`));
      remove.onclick = () => {
        readable.splice(readable.indexOf(path), 1);
        renderReadable();
        $('readable').focus();
      };
      return el('li', { className: 'line' }, el('span', { className: 'path' }, path), remove);
    }));
  }

  function addReadable() {
    const path = $('readable').value.trim();
    if (path && !readable.includes(path)) readable.push(path);
    $('readable').value = '';
    renderReadable();
  }
  $('readable-add').onclick = () => { addReadable(); $('readable').focus(); };
  $('readable').onkeydown = (event) => {
    if (event.key !== 'Enter') return;
    event.preventDefault(); // Enter adds the folder instead of starting the run
    addReadable();
  };

  const sourceKind = () => document.querySelector('[name="source"]:checked').value;
  for (const radio of document.getElementsByName('source')) {
    radio.onchange = () => {
      show('source-folder', sourceKind() === 'folder');
      show('source-github', sourceKind() === 'github');
    };
  }

  $('setup-form').onsubmit = async (event) => {
    event.preventDefault();
    clearErrors(event.target);
    addReadable();
    const install = $('install').value.trim();
    const source = sourceKind() === 'folder' ? { kind: 'folder', path: $('source-path').value } : { kind: 'github', url: $('source-url').value.trim() };
    $('start').disabled = true;
    try {
      const { id } = await post('/api/runs', {
        source,
        command: $('command').value,
        ...(install && !$('install').disabled && { install }),
        network: document.querySelector('[name="network"]:checked').value === 'on',
        readable,
        limits: Object.fromEntries(LIMITS.map(({ name }) => [name, $(name).value === '' ? null : Number($(name).value)])),
        acknowledged: LIMITS.filter(({ name }) => $(`${name}-accept`).checked).map(({ control }) => control),
      });
      dismissed = undefined;
      review = undefined;
      resetOutput(id);
      await refresh();
    } catch (error) {
      showError(error, $('form-error'));
      const gap = LIMITS.find(({ control }) => error.gaps?.includes(control));
      if (gap) $(`${gap.name}-accept`).focus();
    }
    $('start').disabled = false;
  };

  // --- Folder picker -----------------------------------------------------------------

  let pickFor;
  let pickPath;

  async function openFolder(path) {
    $('picker-error').textContent = '';
    try {
      const folder = await post('/api/folders', path ? { path } : {});
      pickPath = folder.path;
      $('picker-path').textContent = folder.path;
      const entry = (text, target) => {
        const button = el('button', { type: 'button', className: 'link' }, text);
        button.onclick = () => openFolder(target);
        return el('li', {}, button);
      };
      $('picker-folders').replaceChildren(
        ...(folder.parent ? [entry('Up one level', folder.parent)] : []),
        ...folder.folders.map(({ name, path: target }) => (target ? entry(name, target)
          : el('li', { className: 'hint' }, `${name} – this name contains characters the sandbox cannot handle safely`))),
        ...(folder.folders.length === 0 ? [el('li', { className: 'hint' }, 'There are no folders in here.')] : []),
        ...(folder.complete ? [] : [el('li', { className: 'hint' }, 'There are more folders than this list can show. Type the path instead.')]));
      $('picker-folders').scrollTop = 0;
      $('picker-title').focus();
      return true;
    } catch (error) {
      $('picker-error').textContent = error.message;
      return false;
    }
  }

  for (const button of document.querySelectorAll('[data-browse]')) {
    button.onclick = async () => {
      pickFor = $(button.dataset.browse);
      pickPath = undefined;
      $('picker-path').textContent = '';
      $('picker-folders').replaceChildren();
      $('picker').showModal();
      const typed = pickFor.value.trim();
      if (!typed || !await openFolder(typed)) await openFolder();
    };
  }
  $('picker-choose').onclick = () => {
    if (!pickPath) return;
    pickFor.value = pickPath;
    $('picker').close();
    if (pickFor.id === 'readable') addReadable();
  };
  $('picker-cancel').onclick = () => $('picker').close();

  // --- Watching a run --------------------------------------------------------------------

  let output; // { id, after, add(), usage }

  function resetOutput(id) {
    const fits = createOutputWindow();
    const box = $('output');
    box.replaceChildren();
    const gap = el('div', { className: 'about' });
    let current;
    let pending = [];
    let timer;

    const block = (className, text) => {
      const node = el('div', { className });
      if (className === 'stderr') node.append(el('span', { className: 'unseen' }, 'Error output: '));
      node.append(text);
      return node;
    };
    const place = (node, length) => {
      box.append(node);
      const { remove, dropped } = fits({ node, length });
      if (remove.length > 0) {
        if (!gap.isConnected) remove[0].node.before(gap);
        for (const item of remove) item.node.remove();
        gap.textContent = `About ${size(dropped)} from the middle of the output is not shown here.`;
      }
    };
    const flush = () => {
      timer = undefined;
      const atEnd = box.scrollHeight - box.scrollTop - box.clientHeight < 40;
      const pieces = [];
      for (const piece of pending) {
        const last = pieces.at(-1);
        if (last?.className === piece.className && last.text.length < 20000) last.text += piece.text;
        else pieces.push({ ...piece });
      }
      pending = [];
      for (const { className, text } of pieces) {
        // A line that arrives in parts stays one line. A finished block is not added to.
        const unfinished = current?.className === className && !current.text.endsWith('\n');
        if (unfinished) {
          current.node.append(text);
          current.text = text;
        } else {
          current = { className, text, node: block(className, text) };
          place(current.node, text.length);
        }
      }
      if (atEnd) box.scrollTop = box.scrollHeight;
    };
    output = {
      id,
      after: 0,
      usage: {},
      add(className, text) {
        pending.push({ className, text });
        timer ??= setTimeout(flush, 50);
      },
    };
  }

  function handleEvent(event) {
    output.after = event.n;
    if (event.type === 'output') {
      if (event.phase === 'install' && !output.installing) output.add('about', 'Install command\n');
      if (event.phase === 'run' && output.installing) output.add('about', 'Main command\n');
      output.installing = event.phase === 'install';
      output.add(event.stream, event.text);
    } else if (event.type === 'dropped') {
      output.add('about', `About ${size(event.bytes)} of output was left out here.\n`);
    } else if (event.type === 'usage') {
      Object.assign(output.usage, event);
      renderUsage();
    }
  }

  async function follow(id) {
    if (following) return;
    if (output?.id !== id) resetOutput(id);
    const stop = new AbortController();
    following = stop;
    while (!stop.signal.aborted) {
      let ended = false;
      try {
        const response = await request('GET', `/api/runs/${id}/events?after=${output.after}`, undefined, stop.signal);
        show('connection', false);
        let rest = '';
        const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          const lines = (rest + value).split('\n');
          rest = lines.pop();
          let changed = false;
          for (const line of lines) {
            const event = JSON.parse(line);
            handleEvent(event);
            changed ||= event.type === 'state';
          }
          if (changed) await refresh();
        }
        ended = true;
      } catch (error) {
        if (stop.signal.aborted) return;
        if (error.status === 404) ended = true;
        else {
          offline(error);
          await sleep(1000);
        }
      }
      if (ended) {
        following = undefined;
        await refresh().catch(offline);
        return;
      }
    }
  }

  function offline(error) {
    if (view === 'signin') return;
    $('connection').textContent = error.code === 'offline'
      ? 'The app does not answer. Look at the terminal where you started it. This page keeps trying during a run.'
      : `Something went wrong. ${error.message}`;
    show('connection', true);
  }

  function renderUsage() {
    if (view !== 'run' || !state.run) return;
    const { run } = state;
    const { limits } = run.request;
    const { usage } = output;
    const seconds = Math.max(0, Math.round((Date.now() - run.startedAt) / 1000));
    const item = (title, used, limit, unit) => el('div', {}, el('dt', {}, title),
      el('dd', {}, el('b', {}, used === undefined ? '–' : number(Math.round(used))), limit === undefined ? ` ${unit}` : ` of ${number(limit)} ${unit}`));
    $('usage').replaceChildren(
      item('Time since the start', seconds, undefined, 'seconds'),
      item('Memory', usage.memoryMb, limits?.memoryMb, 'MB'),
      item('Processes', usage.processes, limits?.maxProcesses, ''),
      item('New data on disk', usage.diskMb, limits?.diskMb, 'MB'));
  }
  setInterval(renderUsage, 1000);

  const sourceText = ({ source }) => source.path ?? source.url;

  function renderRun(run) {
    if (output?.id !== run.id) resetOutput(run.id);
    if (!$('view-run').contains($('output'))) $('view-run').append($('output')); // the review borrows it
    $('run-source').textContent = sourceText(run.request);
    $('run-command').textContent = run.request.command;
    $('run-network').textContent = run.state === 'installing' ? 'On, for the install command' : run.request.network ? 'On' : 'Off';
    $('run-problem').textContent = `${run.problem ?? ''} Parts of the program may still be running. Try to stop it again. If that does not help, restart the computer.`;
    show('run-problem', run.state === 'stuck');
    $('stop').textContent = { stuck: 'Try to stop again', stopping: 'Stopping' }[run.state] ?? 'Stop';
    show('stop', !['sealing', 'discarding'].includes(run.state));
    go('run', STATE_WORDS[run.state]);
    renderUsage();
    if (run.state === 'discarding') setTimeout(() => refresh().catch(offline), 1000);
    else follow(run.id);
  }

  $('stop').onclick = async () => {
    $('run-error').textContent = '';
    try {
      await post(`/api/runs/${state.run.id}/stop`);
      await refresh();
    } catch (error) {
      $('run-error').textContent = error.message;
    }
  };

  // --- Reviewing the changes ------------------------------------------------------------------

  function renderReview(run) {
    go('review');
    if (review?.id === run.id) return;
    review = { id: run.id, sealId: run.sealId, ending: run.ending, github: run.request.source.kind === 'github', next: 0, shown: 0, ticked: new Set(), lists: { risky: 0, plain: 0, fixed: 0 } };
    for (const id of ['risky', 'plain', 'fixed']) {
      $(`${id}-files`).replaceChildren();
      show(`${id}-block`, false);
    }
    const exit = run.ending === 'exited' && Number.isInteger(run.exitCode) && run.exitCode !== 0
      ? ` It reported a problem (exit code ${run.exitCode}).` : '';
    $('review-ending').textContent = (ENDING_WORDS[run.ending] ?? 'The run has ended.') + exit;
    $('review-cut').textContent = 'The run was cut off, so files may be incomplete. Nothing is ticked.';
    show('review-cut', run.ending !== 'exited' && Boolean(run.sealId));
    // Without a seal there is nothing that could be kept.
    $('review-problem').textContent = `${run.problem ?? (run.sealId ? '' : 'The changes could not be collected.')}${run.sealId ? '' : ' You can only discard this run.'}`;
    show('review-problem', Boolean(run.problem) || !run.sealId);
    show('review-intro', Boolean(run.sealId));
    show('keep', Boolean(run.sealId));
    show('keep-count', Boolean(run.sealId));
    show('destination-block', review.github && Boolean(run.sealId));
    show('no-changes', false);
    show('more-block', false);
    clearErrors($('keep-form'));
    $('review-output').replaceChildren($('output'));

    const left = [...run.heldBack.map((path) => ({ path, reason: 'Git history, or probably a secret.' })), ...run.skipped];
    show('left-out', left.length > 0);
    $('left-out').querySelector('summary').textContent = `Left out of the copy (${number(left.length)})`;
    $('left-out').querySelector('ul').replaceChildren(...left.map(({ path, reason }) => el('li', {}, el('span', { className: 'path' }, path), ` – ${reason}`)));
    if (!output || output.id !== run.id || output.after === 0) follow(run.id).catch(offline);
    countTicked();
    if (run.sealId) loadChanges();
  }

  async function loadChanges() {
    const current = review;
    const changes = [];
    const end = Math.max(FILES_AT_ONCE, current.shown * 2); // a few presses reach the end of any project
    $('more').disabled = true;
    try {
      while (current.next !== null && current.shown + changes.length < end) {
        const page = await get(`/api/runs/${current.id}/changes?cursor=${current.next}`);
        if (review !== current) return;
        if (page.sealId !== current.sealId) {
          reloadReview();
          return;
        }
        changes.push(...page.changes);
        current.next = page.next;
      }
    } catch (error) {
      $('keep-error').textContent = error.message;
    }
    addChanges(changes); // together, because every addition lays out the whole page again
    $('more').disabled = false;
    show('no-changes', current.shown === 0 && current.next === null);
    show('more-block', current.next !== null);
    const all = Object.values(state.run?.counts ?? {}).reduce((sum, count) => sum + count, 0);
    $('more-text').textContent = `This page shows ${number(current.shown)}${all ? ` of ${number(all)}` : ''} files. Files that are not shown are not kept, and some of them may be able to run later.`;
    countTicked();
  }

  $('more').onclick = loadChanges;

  function reloadReview() {
    review = undefined;
    refresh().catch(offline);
  }

  function addChanges(changes) {
    const rows = { risky: [], plain: [], fixed: [] };
    for (const change of changes) {
      const group = groupOf(change);
      if (startsTicked(change, review.ending)) review.ticked.add(change.n);
      rows[group].push(fileRow(change, group));
    }
    review.shown += changes.length;
    const titles = { risky: 'Files to look at first', plain: 'Other files', fixed: 'Files that cannot be kept' };
    for (const [group, items] of Object.entries(rows)) {
      review.lists[group] += items.length;
      const rowsTogether = document.createDocumentFragment();
      for (const item of items) rowsTogether.append(item); // too many to pass as arguments
      $(`${group}-files`).append(rowsTogether);
      show(`${group}-block`, review.lists[group] > 0);
      $(`${group}-title`).textContent = `${titles[group]} (${number(review.lists[group])})`;
    }
  }

  function fileRow(change, group) {
    const name = el('span', { className: 'path' }, change.path);
    const about = el('div', { className: 'about-file', id: `about-${change.n}` },
      `${KIND_WORDS[change.kind]}${change.kind === 'deleted' ? '' : `, ${size(change.size)}`}`,
      change.reason ? `. ${change.reason}` : undefined,
      change.risks.length > 0 ? el('ul', {}, ...change.risks.map((risk) => el('li', {}, risk))) : undefined);
    let first = name;
    if (group !== 'fixed') {
      const box = el('input', { type: 'checkbox', checked: review.ticked.has(change.n), 'aria-describedby': about.id });
      box.dataset.n = change.n;
      first = el('label', {}, box, name);
    }
    const more = el('button', { type: 'button', className: 'link', 'aria-expanded': 'false' }, 'Show content', el('span', { className: 'unseen' }, ` of ${change.path}`));
    const row = el('div', { className: 'file' }, first, more, about);
    let diff;
    more.onclick = async () => {
      if (!diff) {
        diff = el('div', { className: 'diff', hidden: true });
        row.append(diff);
        try {
          diff.append(...diffRows(await get(`/api/runs/${review.id}/changes/${change.n}`)));
        } catch (error) {
          diff.append(el('p', { className: 'error' }, error.message));
        }
      }
      diff.hidden = !diff.hidden;
      more.setAttribute('aria-expanded', String(!diff.hidden));
      more.firstChild.textContent = diff.hidden ? 'Show content' : 'Hide content';
    };
    return el('li', {}, row);
  }

  function diffRows({ diff }) {
    const about = {
      binary: 'Not shown in full: this is not a text file.',
      'too-large': 'Not shown in full: the change is too large.',
      link: 'This is a link to another place. Links are never kept.',
      text: diff.complete ? '' : 'Not shown in full: part of this file is too long, or contains hidden terminal codes. There may be more in it than you see here.',
    }[diff.kind];
    const signs = { added: ['+', 'Added: '], removed: ['−', 'Removed: '], same: ['', ''] };
    const rows = diff.lines.map(({ type, text }) => el('div', { className: type },
      el('span', { className: 'sign' }, el('span', { 'aria-hidden': 'true' }, signs[type][0]), el('span', { className: 'unseen' }, signs[type][1])),
      el('span', {}, text)));
    return [
      about ? el('p', { className: 'hint' }, about) : undefined,
      rows.length > 0 ? el('div', { tabIndex: 0, role: 'region', 'aria-label': 'Content' }, ...rows) : undefined,
    ].filter(Boolean);
  }

  function countTicked() {
    const count = review.ticked.size;
    $('keep-count').textContent = count === 0 ? 'No files are ticked.' : `${number(count)} ${count === 1 ? 'file is' : 'files are'} ticked.`;
  }

  $('keep-form').onchange = ({ target }) => {
    if (!target.dataset.n) return;
    review.ticked[target.checked ? 'add' : 'delete'](Number(target.dataset.n));
    countTicked();
  };

  function tickPlain(checked) {
    for (const box of $('plain-files').querySelectorAll('input[data-n]')) {
      box.checked = checked;
      review.ticked[checked ? 'add' : 'delete'](Number(box.dataset.n));
    }
    countTicked();
  }
  $('tick-all').onclick = () => tickPlain(true);
  $('tick-none').onclick = () => tickPlain(false);

  $('keep-form').onsubmit = async (event) => {
    event.preventDefault();
    if ($('keep').hidden) return;
    clearErrors(event.target);
    const body = { sealId: review.sealId, changes: toRanges(review.ticked) };
    if (review.github) body.destination = $('destination').value.trim();
    if (body.changes.length === 0) {
      $('keep-error').textContent = 'Tick at least one file, or discard everything.';
      return;
    }
    if (tooManyToSend(body)) {
      $('keep-error').textContent = 'These are too many files to keep at once. Untick some of them. About 10,000 files fit.';
      return;
    }
    await keep(body, $('keep'), $('keep-error'));
  };

  async function keep(body, button, errorBox) {
    button.disabled = true;
    try {
      const { written } = await post(`/api/runs/${state.run.id}/keep`, body);
      dismissed = state.run.id;
      renderResult('The files are in your folder', `${number(written.length)} ${written.length === 1 ? 'file was' : 'files were'} written. The copy in the sandbox is no longer needed.`, written, 'Set up another run');
    } catch (error) {
      if (error.code === 'wrong-seal') {
        reloadReview();
        return;
      }
      showError(error, errorBox);
      if (error.conflicts?.length > 0) {
        errorBox.append(el('ul', {}, ...error.conflicts.map(({ path, reason }) => el('li', {}, el('span', { className: 'path' }, path), ` – ${reason}`))));
      }
    } finally {
      button.disabled = false;
    }
  }

  function renderInterruptedKeep() {
    renderResult('Keeping files was interrupted', 'Some of the files you chose may not be in your folder yet. The app can finish the rest. It skips files that are already there.', [], 'Finish',
      () => keep({ sealId: state.run.sealId, changes: [] }, $('again'), $('result-error')));
  }

  $('discard').onclick = () => $('confirm').showModal();
  $('confirm-cancel').onclick = () => $('confirm').close();
  $('confirm-discard').onclick = async () => {
    $('confirm').close();
    try {
      await post(`/api/runs/${state.run.id}/discard`);
      renderResult('Everything was discarded', 'The copy is deleted. Your own folder is as it was.', [], 'Set up another run');
    } catch (error) {
      $('keep-error').textContent = error.message;
    }
  };

  // --- Signing in ------------------------------------------------------------------------------

  $('signin-form').onsubmit = async (event) => {
    event.preventDefault();
    clearErrors(event.target);
    const button = event.target.querySelector('button');
    button.disabled = true;
    for (let tries = 0; ; tries += 1) {
      try {
        const { token } = await post('/api/session', { code: $('code').value });
        sessionStorage.setItem('token', token);
        $('code').value = '';
        await refresh();
      } catch (error) {
        // Someone else may have guessed in the same second.
        if (error.status === 429 && tries < 5) {
          await sleep(1100);
          continue;
        }
        $('code-error').textContent = error.message;
        $('code').focus();
      }
      break;
    }
    button.disabled = false;
  };

  if (sessionStorage.getItem('token')) refresh().catch((error) => { if (view !== 'signin') { signOut(); $('code-error').textContent = error.message; } });
  else signOut();
}
