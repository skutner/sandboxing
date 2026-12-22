// The page. It shows only what the server sends, always as plain text: every value goes in
// through textContent. The functions before "The page itself" need no browser and have tests.

const LABEL_WORDS = { enforced: 'enforced', watched: 'watched', unavailable: 'not available here' };
const MAX_BODY_BYTES = 64 * 1024;
const FILES_AT_ONCE = 2000;
const NAMES_IN_RESULT = 1000;
const BLOCK_LENGTH = 50000;
/** Seconds between tries to follow a run. After the last one the page stops and says so. */
const RETRY_PAUSES = [1, 2, 4, 8, 16];

const LIMITS = [
  { name: 'memoryMb', control: 'memory', title: 'Memory', without: 'Run without a memory limit', unit: 'MB' },
  { name: 'cpuPercent', control: 'cpu', title: 'Processor', without: 'Run without a processor limit', unit: '%', hint: '100 % is one full processor core.' },
  { name: 'maxProcesses', control: 'processes', title: 'Processes', without: 'Run without a limit on processes', unit: 'at once', hint: 'A process is one running program.' },
  { name: 'timeSeconds', control: 'time', title: 'Time', without: 'Run without a time limit', unit: 'seconds' },
  { name: 'diskMb', control: 'disk', title: 'New data on disk', without: 'Run without a disk limit', unit: 'MB' },
];

const ENDING_WORDS = {
  exited: 'The program ended by itself.',
  'install-failed': 'The install command failed, so the main command did not run.',
  stopped: 'You stopped the run.',
  time: 'The run was stopped because it reached the time limit.',
  memory: 'The run was stopped because it reached the memory limit.',
  processes: 'The run was stopped because it reached the limit for processes.',
  disk: 'The app stopped the run to protect your disk.', // the problem says which limit it was
  'runner-lost': 'The part of the app that watches the run ended unexpectedly. This can happen when a run reaches its memory limit.',
  interrupted: 'The app was closed during the run.',
};

/** States in which the output can still grow. The same list as in contracts.mjs, which a browser cannot load. */
export const ACTIVE = ['preparing', 'installing', 'running', 'stopping', 'sealing', 'stuck'];

const STATE_WORDS = {
  preparing: 'Copying the project',
  installing: 'Installing',
  running: 'Running',
  stopping: 'Stopping',
  sealing: 'Collecting the changes',
  stuck: 'The run could not be stopped',
  discarding: 'Deleting the copy',
};

const FAILURE_TITLES = {
  start: 'The run did not start',
  review: 'The changes cannot be reviewed',
  discard: 'The copy could not be deleted completely',
};

const NOBODY_KNOWS = 'The app does not know which of the chosen files are in your folder. A file there whose name starts with “.sandboxing-” is an unfinished copy. You can delete it.';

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

/** What happens at the limit for processes. Only a watching app can stop the run for it. */
export function processLimitText(label) {
  if (label === 'watched') return 'The run stops at the limit.';
  return label === 'enforced' ? 'At the limit no more can start, but the run goes on.' : '';
}

/** How many changes there are in all, also those that the page has not loaded. */
const countAll = (run) => Object.values(run?.counts ?? {}).reduce((sum, count) => sum + count, 0);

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
 * Keeps the first `head` and the last `tail` characters of a long output. Both calls return the
 * items to take off the page, and how much was taken off in all.
 */
export function createOutputWindow({ head = 1e6, tail = 4e6 } = {}) {
  let first = 0;
  let last = 0;
  let dropped = 0;
  const items = [];
  const trim = () => {
    const remove = [];
    while (last > tail && items.length > 1) {
      const oldest = items.shift();
      last -= oldest.length;
      dropped += oldest.length;
      remove.push(oldest);
    }
    return { remove, dropped };
  };
  return {
    /** @param {{ length: number }} item */
    add(item) {
      if (items.length === 0 && first + item.length <= head) {
        first += item.length;
      } else {
        items.push(item);
        last += item.length;
      }
      return trim();
    },
    /** The newest item became longer. */
    grow(extra) {
      if (items.length === 0) {
        first += extra;
      } else {
        items.at(-1).length += extra;
        last += extra;
      }
      return trim();
    },
  };
}

/** Cuts text into pieces: at most `room` characters first, then `most`. Never inside a character. */
export function cut(text, room, most) {
  const pieces = [];
  for (let start = 0; start < text.length;) {
    let end = Math.min(text.length, start + Math.max(2, pieces.length === 0 ? room : most));
    if (end < text.length && /[\ud800-\udbff]/.test(text[end - 1])) end -= 1;
    pieces.push(text.slice(start, end));
    start = end;
  }
  return pieces;
}

// ---------------------------------------------------------------------------
// The page itself

if (globalThis.document) openPage(globalThis);

/** Runs the page. The tests give it a stand-in for the browser. */
export function openPage({ document, fetch, sessionStorage, navigator, scrollTo, setTimeout, setInterval }) {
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
  let ended; // the run whose result is on the page
  let busy = false; // this tab is keeping or discarding, and shows the outcome itself
  let following; // { id, stop, failures } while the events of a run are being read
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
    stopFollowing();
    go('signin');
    $('code').focus();
  }

  /** Shows what the app says now. `problem` is an error to show there. */
  async function refresh(problem) {
    state = await get('/api/state');
    if (!following?.failures && !output?.gaveUp) show('connection', false);
    render(problem);
  }

  function render(problem) {
    if (busy) return;
    const { capabilities, run } = state;
    fillCapabilities();
    fillBackups();
    if (run && run.id !== dismissed) {
      if (ACTIVE.includes(run.state) || run.state === 'discarding') {
        renderRun(run);
        return;
      }
      if (run.state === 'review') {
        renderReview(run, problem);
        return;
      }
      if (run.state === 'keeping') {
        if (state.keeps.atWork) renderKeepAtWork();
        else renderInterruptedKeep(problem);
        return;
      }
      if (run.state === 'failed') {
        renderResult({ title: FAILURE_TITLES[run.failure] ?? 'There is nothing to review', text: run.problem ?? 'There is nothing to review.' });
        return;
      }
      if (run.state === 'done' && (review?.id === run.id || run.backupFolder || view === 'result')) {
        if (ended !== run.id) renderEnded(run, problem);
        return;
      }
    }
    go(capabilities.canRun ? 'setup' : 'blocked');
  }

  /** `lists` holds { title, items } with items of { path, reason }, and `rest` says what was not ticked. */
  function renderResult({ title, text, rest = '', lists = [], problem, button = 'Set up another run', action = startAgain }) {
    $('result-text').textContent = text;
    $('result-rest').textContent = rest;
    show('result-rest', rest !== '');
    $('result-lists').replaceChildren(...lists.filter(({ items }) => items.length > 0).flatMap(({ title: name, items }) => [
      el('h2', {}, `${name} (${number(items.length)})`),
      el('ul', {},
        ...items.slice(0, NAMES_IN_RESULT).map(({ path, reason }) => el('li', {}, el('span', { className: 'path' }, path), reason ? ` – ${reason}` : undefined)),
        items.length > NAMES_IN_RESULT ? el('li', {}, `and ${number(items.length - NAMES_IN_RESULT)} more`) : undefined),
    ]));
    const place = (id, words, folder) => {
      const there = state?.run?.state === 'done' && Boolean(folder);
      show(id, there);
      $(id).replaceChildren(...(there ? [words, el('span', { className: 'path' }, folder)] : []));
    };
    place('result-backup', 'The originals that the app saved before it changed files stay here for 7 days: ', state?.run?.backupFolder);
    place('result-copy', 'The copy of the project stays here for 7 days, with the files as the run left them: ', state?.run?.copyFolder);
    $('result-error').textContent = problem?.message ?? '';
    $('again').textContent = button;
    $('again').onclick = action;
    show('end-keep', false);
    go('result', title);
  }

  function startAgain() {
    dismissed = state.run?.id;
    refresh().catch(offline);
  }

  const files = (count) => `${number(count)} ${count === 1 ? 'file' : 'files'}`;

  /**
   * What happens to the changes that are not ticked. `words` get the verb and the pronoun. For a
   * GitHub project they are whole files, also files that the run did not change.
   */
  function untickedText(run, count, words) {
    if (count <= 0) return '';
    const one = count === 1;
    const what = run.request.source.kind === 'github' ? files(count) : `${number(count)} ${one ? 'change' : 'changes'}`;
    return `${what} ${words(one)}`;
  }

  /** Files that nobody could look at go with the copy as well. */
  function notReviewedText(run) {
    const count = run?.notReviewed ?? 0;
    if (count === 0) return '';
    return count === 1 ? '1 file could not be reviewed. It is deleted with the copy too.' : `${number(count)} files could not be reviewed. They are deleted with the copy too.`;
  }

  function renderKept({ written, deleted, conflicts }) {
    ended = state.run?.id;
    if (state.run?.journal === 'damaged') { // another tab closed it
      renderEnded(state.run);
      return;
    }
    const gone = new Set(deleted);
    const rest = [untickedText(state.run, countAll(state.run) - written.length - conflicts.length, (one) => (conflicts.length > 0
      ? `${one ? 'was' : 'were'} not ticked, so ${one ? 'it was' : 'they were'} not kept.` // then the copy stays
      : `${one ? 'was' : 'were'} not ticked. ${one ? 'It is' : 'They are'} deleted with the copy.`)), conflicts.length > 0 ? '' : notReviewedText(state.run)].filter(Boolean).join(' ');
    const named = (paths) => paths.map((path) => ({ path }));
    const kept = named(written.filter((path) => !gone.has(path)));
    if (written.length === 0) {
      renderResult({
        title: 'The changes could not be completed',
        text: 'The app was interrupted after it had begun to change your folder. It could not complete the files below, and left them as they are.',
        rest,
        lists: [{ title: 'Not kept', items: conflicts }],
      });
      return;
    }
    const parts = deleted ? [kept.length > 0 && `${files(kept.length)} written`, gone.size > 0 && `${files(gone.size)} deleted`].filter(Boolean) : [`${files(written.length)} written or deleted`];
    renderResult({
      title: conflicts.length > 0 ? 'Only some of the changes are in your folder' : 'The changes are in your folder',
      text: `${parts.join(' and ')} in your folder.${conflicts.length > 0 ? ` ${files(conflicts.length)} could not be kept. Those are listed first.` : ''}`,
      rest,
      lists: [
        { title: 'Not kept', items: conflicts },
        { title: deleted ? 'Written to your folder' : 'Written to or deleted from your folder', items: kept },
        { title: 'Deleted from your folder', items: named(written.filter((path) => gone.has(path))) },
      ],
    });
  }

  /** A run that another tab, or an earlier visit, brought to its end. */
  function renderEnded(run, problem) {
    ended = run.id;
    const kept = state.keeps.done || run.backupFolder;
    renderResult({
      title: 'This run is finished',
      text: run.journal === 'damaged' ? `It was closed without finishing. ${NOBODY_KNOWS}`
        : run.destinationGone ? `It was closed because the folder was gone: ${run.destinationGone}. Chosen files that were not in it yet were not kept.`
          : kept ? 'Files from it were kept before, perhaps in another tab. They stay in your folder.'
            : 'It was discarded before, perhaps in another tab. Nothing from it was kept.',
      problem,
    });
  }

  function renderKeepAtWork() {
    renderResult({ title: 'Keeping the files', text: 'The app is writing the chosen files to your folder. Another tab may have started this.', button: 'Look again', action: () => refresh().catch(offline) });
    lookAgainSoon();
  }

  /** Where the originals of replaced and deleted files are, on the page where a run is set up. */
  function fillBackups() {
    const time = (at) => new Date(at).toLocaleString('en', { dateStyle: 'long', timeStyle: 'short' });
    const path = (text) => el('span', { className: 'path' }, text);
    const item = ({ folder, project, deletedAt }) => el('li', {},
      el('p', {}, 'Project: ', path(project)), el('p', {}, 'Originals: ', path(folder)), el('p', { className: 'hint' }, `The app deletes them on ${time(deletedAt)}.`));
    const list = (items) => el('ul', { className: 'problems' }, ...items.map(item));
    const [latest, older] = [state.backups.slice(0, 3), state.backups.slice(3)];
    for (const box of document.querySelectorAll('[data-backups]')) {
      box.hidden = latest.length === 0;
      box.replaceChildren(...(latest.length === 0 ? [] : [
        el('h2', {}, 'Originals that the app saved'),
        el('p', {}, 'The app saves the old files before it keeps changes. To get one back, copy it from the folder below, but compare it with yours first, which can be newer. Each file is in a numbered folder of its own.'),
        list(latest),
        ...(older.length > 0 ? [el('details', {}, el('summary', {}, `Show ${number(older.length)} more`), list(older))] : []),
      ]));
    }
  }

  let looking = false;
  function lookAgainSoon() {
    if (looking) return;
    looking = true;
    setTimeout(() => {
      looking = false;
      if (['result', 'run'].includes(view)) refresh().catch(offline);
    }, 1000);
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
    $('process-limit').textContent = processLimitText(capabilities.controls.processes?.label);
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

  function limitRow({ name, control, title, without, unit, hint = '' }, { min, max }, value) {
    return el('div', { className: 'control', 'data-control': control },
      el('div', { className: 'field' },
        el('label', { htmlFor: name }, title),
        el('div', { className: 'number' },
          el('input', { id: name, type: 'number', inputMode: 'numeric', min, max, step: 1, value: Math.min(value, max), 'aria-describedby': `${name}-unit ${name}-hint ${name}-strength ${name}-error` }),
          el('span', { id: `${name}-unit` }, unit)),
        el('p', { id: `${name}-error`, className: 'error' }),
        el('p', { id: `${name}-hint`, className: 'hint' }, `From ${number(min)} to ${number(max)}. ${hint}`),
        name === 'maxProcesses' ? el('p', { id: 'process-limit', className: 'hint' }) : undefined,
        el('label', { id: `${name}-gap`, hidden: true }, el('input', { id: `${name}-accept`, type: 'checkbox' }), without)),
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

  // Enter on a tick box or a choice would send the whole form, which nobody expects.
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && event.target.matches?.('input[type="checkbox"], input[type="radio"]')) event.preventDefault();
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
      ended = undefined;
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

  let output; // { id, after, add(), usage, gaveUp }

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
    const trim = ({ remove, dropped }) => {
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
        // A line that arrives in parts stays one line, up to a fixed length: without that end,
        // output with no line breaks would be one block that can never be taken off the page.
        const room = current?.className === className && !current.finished ? BLOCK_LENGTH - current.length : 0;
        for (const [i, part] of cut(text, room > 1 ? room : BLOCK_LENGTH, BLOCK_LENGTH).entries()) {
          if (i === 0 && room > 1) {
            current.node.append(part);
            current.length += part.length;
            trim(fits.grow(part.length));
          } else {
            current = { className, length: part.length, node: block(className, part) };
            box.append(current.node);
            trim(fits.add({ node: current.node, length: part.length }));
          }
          current.finished = part.endsWith('\n');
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

  function stopFollowing() {
    following?.stop.abort();
    following = undefined;
  }

  /** Reads events until the stream ends. Throws when it breaks. */
  async function readEvents(id, signal) {
    const response = await request('GET', `/api/runs/${id}/events?after=${output.after}`, undefined, signal);
    show('connection', false);
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    let rest = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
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
  }

  /** Shows the output of a run while it goes on. A broken stream is tried again a few times. */
  async function follow(id) {
    if (following?.id === id || output.gaveUp) return;
    stopFollowing();
    const me = { id, stop: new AbortController(), failures: 0 };
    following = me;
    for (;;) {
      const { after } = output;
      let problem;
      try {
        await readEvents(id, me.stop.signal);
      } catch (error) {
        // The browser's own words for a broken stream help nobody.
        problem = error instanceof ApiError ? error : new Error('The connection was cut off.');
      }
      if (following !== me) return;
      if (output.after > after) me.failures = 0;
      try {
        await refresh();
      } catch (error) {
        problem ??= error;
      }
      if (following !== me) return;
      const goesOn = state.run?.id === id && ACTIVE.includes(state.run.state);
      if (problem?.status === 404 || (!problem && !goesOn)) break;
      if (me.failures === RETRY_PAUSES.length) {
        output.gaveUp = true;
        problem ??= new Error('The output ended too early.');
      }
      if (problem) offline(problem);
      if (output.gaveUp) break;
      await sleep(RETRY_PAUSES[me.failures] * 1000);
      me.failures += 1;
      if (following !== me) return;
    }
    following = undefined;
  }

  function offline(error) {
    if (view === 'signin') return;
    const next = output?.gaveUp ? 'This page has stopped trying. The run may still be going on.' : following?.failures !== undefined ? 'This page keeps trying for a while.' : '';
    const what = error.code === 'offline' ? 'The app does not answer. Look at the terminal where you started it.' : `This page could not follow what happens. ${error.message}`;
    $('connection-text').textContent = `${what} ${next}`;
    show('connection', true);
  }

  $('connection-retry').onclick = () => {
    if (output) output.gaveUp = false;
    stopFollowing();
    refresh().catch(offline);
  };

  function renderUsage() {
    if (view !== 'run' || !state.run) return;
    const { run } = state;
    const { usage } = output;
    /** A limit is shown only where it is applied. */
    const limitOf = (name) => {
      const { control } = LIMITS.find((limit) => limit.name === name);
      return (state.capabilities.controls[control]?.label ?? 'unavailable') === 'unavailable' ? undefined : run.request.limits?.[name];
    };
    const seconds = Math.max(0, Math.round((Date.now() - run.startedAt) / 1000));
    const item = (title, used, limit, unit) => el('div', {}, el('dt', {}, title),
      el('dd', {}, el('b', {}, Number.isFinite(used) ? number(Math.round(used)) : '–'), limit === undefined ? ` ${unit}` : ` of ${number(limit)} ${unit}`));
    $('usage').replaceChildren(
      item('Time since the start', seconds, undefined, 'seconds'),
      item('Memory', usage.memoryMb, limitOf('memoryMb'), 'MB'),
      item('Processes', usage.processes, limitOf('maxProcesses'), ''),
      item('New data on disk', usage.diskMb, limitOf('diskMb'), 'MB'));
  }
  setInterval(renderUsage, 1000);

  const sourceText = ({ source }) => source.path ?? source.url;

  function renderRun(run) {
    if (output?.id !== run.id) resetOutput(run.id);
    if (!$('view-run').contains($('output'))) $('view-run').append($('output')); // the review borrows it
    $('run-source').textContent = sourceText(run.request);
    $('run-command').textContent = run.request.command;
    $('run-network').textContent = run.state === 'installing' ? 'On, for the install command' : run.request.network ? 'On' : 'Off';
    // Without a record another try cannot end anything. The problem then says what to do.
    $('run-problem').textContent = `${run.problem ?? ''}${run.canRetry ? ' Parts of the program may still be running. Try to stop it again. If that does not help, restart the computer.' : ''}`;
    show('run-problem', run.state === 'stuck');
    $('stop').textContent = { stuck: run.canRetry ? 'Try to stop again' : 'Look again', stopping: 'Stopping' }[run.state] ?? 'Stop';
    show('stop', !['sealing', 'discarding'].includes(run.state));
    go('run', STATE_WORDS[run.state]);
    renderUsage();
    if (run.state === 'discarding') lookAgainSoon();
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

  function renderReview(run, problem) {
    go('review');
    if (review?.id === run.id && review.sealId === run.sealId && review.problem === run.problem) {
      if (problem) showFailure(problem, $('keep-error'));
      return;
    }
    // The ticks were for other files, so none of them is carried over or guessed again.
    const changed = review?.id === run.id && Boolean(review.sealId);
    review = { changed, id: run.id, sealId: run.sealId, problem: run.problem, ending: run.ending, github: run.request.source.kind === 'github', next: 0, shown: 0, ticked: new Set(), lists: { risky: 0, plain: 0, fixed: 0 } };
    for (const id of ['risky', 'plain', 'fixed']) {
      $(`${id}-files`).replaceChildren();
      show(`${id}-block`, false);
    }
    const exit = run.ending === 'exited' && Number.isInteger(run.exitCode) && run.exitCode !== 0
      ? ` It reported a problem (exit code ${run.exitCode}).` : '';
    $('review-ending').textContent = (ENDING_WORDS[run.ending] ?? 'The run has ended.') + exit;
    $('review-cut').textContent = run.ending ? 'The run was cut off, so files may be incomplete. Nothing is ticked.' : 'The run did not go as planned, so files may be missing or incomplete. Nothing is ticked.';
    show('review-changed', changed);
    if (changed) $('review-title').focus();
    show('review-cut', run.ending !== 'exited' && Boolean(run.sealId));
    // Without a seal there is nothing that could be kept.
    $('review-problem').textContent = `${run.problem ?? (run.sealId ? '' : 'The changes could not be collected.')}${run.sealId || run.canRetry ? '' : ' You can only discard this run.'}`;
    show('review-problem', Boolean(run.problem) || !run.sealId);
    show('collect-block', !run.sealId && run.canRetry === true);
    $('collect-error').textContent = '';
    show('review-intro', Boolean(run.sealId));
    show('keep', Boolean(run.sealId));
    show('keep-count', Boolean(run.sealId));
    show('destination-block', review.github && Boolean(run.sealId));
    show('no-changes', false);
    show('more-block', false);
    clearErrors($('keep-form'));
    if (problem && !changed) showFailure(problem, $('keep-error'));
    $('review-output').replaceChildren($('output'));

    const left = [...run.heldBack.map((path) => ({ path, reason: 'Git history, or probably a secret.' })), ...run.skipped];
    show('left-out', left.length > 0);
    $('left-out').querySelector('summary').textContent = `${run.notReviewed ? 'Left out of the copy, or not reviewed' : 'Left out of the copy'} (${number(left.length)})`;
    $('left-out').querySelector('ul').replaceChildren(...left.map(({ path, reason }) => el('li', {}, el('span', { className: 'path' }, path), ` – ${reason}`)));
    if (output?.id !== run.id) resetOutput(run.id);
    if (output.after === 0) follow(run.id);
    countTicked();
    if (run.sealId) loadChanges();
  }

  $('collect').onclick = async () => {
    $('collect').disabled = true;
    $('collect-error').textContent = '';
    try {
      await post(`/api/runs/${state.run.id}/collect`);
      review = undefined; // so that the outcome is shown, whatever it is
      await refresh();
      if (view === 'review' && !state.run.sealId) $('collect-error').textContent = 'It did not work this time either.';
    } catch (error) {
      $('collect-error').textContent = error.message;
    }
    $('collect').disabled = false;
  };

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
          await refresh();
          if (review !== current) return;
          throw new Error('The files changed, and the app does not know the new list yet. Reload this page.');
        }
        changes.push(...page.changes);
        current.next = page.next;
      }
    } catch (error) {
      if (review !== current) return;
      $('keep-error').textContent = error.message;
    }
    addChanges(changes); // together, because every addition lays out the whole page again
    $('more').disabled = false;
    show('no-changes', current.shown === 0 && current.next === null);
    show('more-block', current.next !== null);
    const all = countAll(state.run);
    $('more-text').textContent = `This page shows ${number(current.shown)}${all ? ` of ${number(all)}` : ''} files. Files that are not shown are not kept, and some of them may be able to run later.`;
    countTicked();
  }

  $('more').onclick = loadChanges;

  function addChanges(changes) {
    const rows = { risky: [], plain: [], fixed: [] };
    for (const change of changes) {
      const group = groupOf(change);
      if (!review.changed && startsTicked(change, review.ending)) review.ticked.add(change.n);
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
    let loaded = false;
    more.onclick = async () => {
      const opens = !loaded || diff.hidden;
      if (!loaded) {
        const box = el('div', { className: 'diff' });
        try {
          box.append(...diffRows(await get(`/api/runs/${review.id}/changes/${change.n}`)));
          loaded = true;
        } catch (error) {
          box.append(el('p', { className: 'error' }, error.message));
        }
        diff?.remove();
        diff = box;
        row.append(diff);
      }
      diff.hidden = !opens;
      more.setAttribute('aria-expanded', String(opens));
      more.firstChild.textContent = !loaded ? 'Try again to show content' : opens ? 'Hide content' : 'Show content';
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
    const rest = count === 0 ? '' : [untickedText(state.run, countAll(state.run) - count, (one) => (one
      ? 'is not ticked. It is deleted with the copy once the ticked files are kept.'
      : 'are not ticked. They are deleted with the copy once the ticked files are kept.')), notReviewedText(state.run)].filter(Boolean).join(' ');
    $('keep-rest').textContent = rest;
    show('keep-rest', rest !== '');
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
    busy = true;
    interruption = undefined;
    try {
      const result = await post(`/api/runs/${state.run.id}/keep`, body);
      state = await get('/api/state').catch(() => state); // knows where the originals are
      renderKept(result);
    } catch (error) {
      busy = false;
      if (view === 'signin') return;
      showFailure(error, errorBox);
      // Only these two mean that nothing happened. After anything else, ask what the state is now.
      // A Finish that found only conflicts leads back to the review.
      if (error.status !== 400 && (error.code !== 'conflict' || view !== 'review')) await refresh(error).catch(offline);
    } finally {
      busy = false;
      button.disabled = false;
    }
  }

  /** An error of Keep, with the files that were in the way. */
  function showFailure(error, box) {
    showError(error, box);
    if (error.conflicts?.length > 0) {
      box.append(el('ul', {}, ...error.conflicts.map(({ path, reason }) => el('li', {}, el('span', { className: 'path' }, path), ` – ${reason}`))));
    }
  }

  let interruption; // why Keep stopped; a later look at the same state must not wipe it
  function renderInterruptedKeep(problem) {
    interruption = problem ?? interruption;
    const { destinationGone: gone, journal } = state.run;
    if (journal === 'damaged') {
      renderResult({
        title: 'Keeping files was interrupted',
        text: `${state.run.problem} You can only close this run. That changes nothing in your folder, but nothing more can be kept from the run.`,
        problem: interruption,
        button: 'Close this run',
        action: closeRun,
      });
      return;
    }
    if (journal === 'unreadable') {
      renderResult({
        title: 'Keeping files was interrupted',
        text: state.run.problem,
        problem: interruption,
        button: 'Try again',
        action: finishKeep,
      });
      return;
    }
    renderResult({
      title: 'Keeping files was interrupted',
      text: gone
        ? `The app cannot finish now, because the folder it was writing to is not there: ${gone}. Put the folder back, or connect its disk, and then press Finish.`
        : 'Some of the files you chose may already be in your folder. The app can finish the rest. It skips files that are already there.',
      problem: interruption,
      button: 'Finish',
      action: finishKeep,
    });
    show('end-keep', Boolean(gone));
  }
  const finishKeep = () => keep({ sealId: state.run.sealId, changes: [] }, $('again'), $('result-error'));

  $('end-keep').onclick = async () => {
    // The folder may be back since the page looked. Then only Finish is right.
    await refresh().catch(offline);
    if (!state.run?.destinationGone) return;
    const backup = state.run.backupFolder;
    $('confirm-end-backup').replaceChildren(...(backup
      ? ['The app saved the originals of files before it replaced or deleted them. They stay for 7 more days in: ', el('span', { className: 'path' }, backup)]
      : ['The app had not replaced or deleted any of your files yet.']));
    $('confirm-end').showModal();
  };
  $('confirm-end-cancel').onclick = () => $('confirm-end').close();
  $('confirm-end-go').onclick = () => {
    $('confirm-end').close();
    closeRun();
  };

  /** Ends an interrupted Keep that cannot be finished. */
  async function closeRun() {
    busy = true;
    $('again').disabled = true;
    try {
      const { written, conflicts } = await post(`/api/runs/${state.run.id}/end`);
      state = await get('/api/state').catch(() => state); // knows where the originals are
      ended = state.run?.id;
      interruption = undefined;
      if (state.run?.journal === 'damaged') renderResult({ title: 'The run is closed', text: NOBODY_KNOWS });
      else renderResult({
        title: 'The run is closed',
        text: conflicts.length > 0 ? `${files(conflicts.length)} could not be completed, because the folder is gone. Those are listed first.` : 'Everything had been completed before the interruption.',
        lists: [{ title: 'Not completed', items: conflicts }, { title: 'Completed before the interruption', items: written.map((path) => ({ path })) }],
      });
      busy = false;
    } catch (error) {
      busy = false;
      if (view !== 'signin') await refresh(error).catch(offline);
    }
    $('again').disabled = false;
  }

  $('discard').onclick = () => $('confirm').showModal();
  $('confirm-cancel').onclick = () => $('confirm').close();
  $('confirm-discard').onclick = async () => {
    $('confirm').close();
    busy = true;
    try {
      const { kept } = await post(`/api/runs/${state.run.id}/discard`);
      const { github } = review;
      state = await get('/api/state').catch(() => state);
      ended = state.run?.id;
      const untouched = github ? 'Nothing from it was saved.' : 'Your own folder is as it was.';
      renderResult(kept
        ? { title: 'The copy is deleted', text: 'Files from this run were kept before, perhaps in another tab. The kept files stay in your folder.' }
        : { title: 'Everything was discarded', text: `The copy is deleted. ${untouched}` });
      busy = false;
    } catch (error) {
      busy = false;
      await refresh(error).catch(offline);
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
        await load();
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

  /** A failed load keeps the user signed in: the token is still good, and the code is used up. */
  async function load() {
    try {
      await refresh();
    } catch (error) {
      if (view !== 'signin' || sessionStorage.getItem('token')) {
        renderResult({ title: 'This page could not load', text: error.message, button: 'Try again', action: load });
      }
    }
  }

  // Another tab may have finished this run in the meantime.
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && view === 'review') refresh().catch(offline);
  });

  if (sessionStorage.getItem('token')) load();
  else signOut();
}
