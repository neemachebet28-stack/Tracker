// ---------- State ----------
const STORAGE_KEY = 'focusDebtTracker.activities.v2';
const REMINDER_LEAD_MS = 10 * 60 * 1000;   // 10 minutes heads-up
const ON_TIME_WINDOW_MS = 5 * 60 * 1000;   // manual starts within 5 min of schedule count as on-time
const MISSED_GRACE_MS = 15 * 60 * 1000;    // grace after estimated end before marking missed

let activities = loadActivities();
let activeId = null;
let isPaused = false;
let alarmMuted = false;
let alarmInterval = null;
let timerRenderInterval = null;

// ---------- Elements ----------
const notifyBtn = document.getElementById('notifyBtn');

const taskForm = document.getElementById('taskForm');
const taskNameInput = document.getElementById('taskName');
const taskTimeInput = document.getElementById('taskTime');
const taskEstimateInput = document.getElementById('taskEstimate');
const formError = document.getElementById('formError');

const entryCard = document.getElementById('entryCard');
const timerCard = document.getElementById('timerCard');
const activeTaskName = document.getElementById('activeTaskName');
const activeTaskEstimate = document.getElementById('activeTaskEstimate');
const timerDisplay = document.getElementById('timerDisplay');
const timeUpBanner = document.getElementById('timeUpBanner');
const pauseBtn = document.getElementById('pauseBtn');
const muteBtn = document.getElementById('muteBtn');
const stopBtn = document.getElementById('stopBtn');

const scheduleRows = document.getElementById('scheduleRows');
const scheduleEmpty = document.getElementById('scheduleEmpty');

const ledgerRows = document.getElementById('ledgerRows');
const emptyState = document.getElementById('emptyState');
const resetBtn = document.getElementById('resetBtn');

const totalEstimatedEl = document.getElementById('totalEstimated');
const totalActualEl = document.getElementById('totalActual');
const totalDebtEl = document.getElementById('totalDebt');
const balanceItemDebt = totalDebtEl.closest('.balance-item');

const statPlanned = document.getElementById('statPlanned');
const statCompleted = document.getElementById('statCompleted');
const statMissed = document.getElementById('statMissed');
const statOnTime = document.getElementById('statOnTime');
const scoreBar = document.getElementById('scoreBar');
const scoreValue = document.getElementById('scoreValue');
const scoreTier = document.getElementById('scoreTier');

// ---------- Persistence ----------
function loadActivities() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    return raw ? JSON.parse(raw) : [];
  } catch (e) {
    console.error('Could not read saved activities', e);
    return [];
  }
}

function saveActivities() {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(activities));
  } catch (e) {
    console.error('Could not save activities', e);
  }
}

// ---------- Time helpers ----------
function combineTodayAndTime(timeStr) {
  const [h, m] = timeStr.split(':').map(Number);
  const d = new Date();
  d.setHours(h, m, 0, 0);
  return d.getTime();
}

function isTodayActivity(a) {
  return new Date(a.scheduledTimestamp).toDateString() === new Date().toDateString();
}

function formatClock(totalSeconds) {
  const m = Math.floor(totalSeconds / 60).toString().padStart(2, '0');
  const s = Math.floor(totalSeconds % 60).toString().padStart(2, '0');
  return `${m}:${s}`;
}

function formatTimeOfDay(timestamp) {
  return new Date(timestamp).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}

function formatSignedMinutes(minutes) {
  const rounded = Math.round(minutes);
  if (rounded > 0) return `+${rounded}m`;
  if (rounded < 0) return `${rounded}m`;
  return `0m`;
}

function setDefaultTimeInput() {
  const now = new Date();
  const hh = now.getHours().toString().padStart(2, '0');
  const mm = now.getMinutes().toString().padStart(2, '0');
  taskTimeInput.value = `${hh}:${mm}`;
}

// ---------- Notifications ----------
function updateNotifyBtnLabel() {
  if (!('Notification' in window)) {
    notifyBtn.textContent = '🔕 Alerts unsupported';
    notifyBtn.disabled = true;
    return;
  }
  if (Notification.permission === 'granted') {
    notifyBtn.textContent = '🔔 Alerts on';
  } else if (Notification.permission === 'denied') {
    notifyBtn.textContent = '🔕 Alerts blocked';
  } else {
    notifyBtn.textContent = '🔔 Enable alerts';
  }
}

notifyBtn.addEventListener('click', () => {
  if (!('Notification' in window)) return;
  Notification.requestPermission().then(updateNotifyBtnLabel);
});

function notify(title, body) {
  if ('Notification' in window && Notification.permission === 'granted') {
    try { new Notification(title, { body }); } catch (e) { /* ignore */ }
  }
  showToast(`${title} — ${body}`);
}

// ---------- Toast (in-page fallback alert) ----------
function showToast(message) {
  const toast = document.createElement('div');
  toast.className = 'toast';
  toast.textContent = message;
  document.body.appendChild(toast);
  requestAnimationFrame(() => toast.classList.add('toast--visible'));
  setTimeout(() => {
    toast.classList.remove('toast--visible');
    setTimeout(() => toast.remove(), 300);
  }, 5000);
}

// ---------- Sound cues ----------
function playTone(frequencies, gainPeak = 0.15) {
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    const ctx = new AudioCtx();
    const now = ctx.currentTime;
    frequencies.forEach((freq, i) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.value = freq;
      const start = now + i * 0.16;
      gain.gain.setValueAtTime(0, start);
      gain.gain.linearRampToValueAtTime(gainPeak, start + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.001, start + 0.3);
      osc.connect(gain).connect(ctx.destination);
      osc.start(start);
      osc.stop(start + 0.32);
    });
    setTimeout(() => ctx.close(), 800);
  } catch (e) {
    console.warn('Could not play sound', e);
  }
}

function playUpcomingChime() { playTone([740, 740], 0.1); }
function playStartChime() { playTone([660, 880, 1046], 0.14); }
function playAlarmBurst() { playTone([1046, 784, 1046, 784], 0.2); }

function startAlarmLoop() {
  stopAlarmLoop();
  playAlarmBurst();
  alarmInterval = setInterval(() => {
    if (!alarmMuted) playAlarmBurst();
  }, 4000);
}
function stopAlarmLoop() {
  if (alarmInterval) clearInterval(alarmInterval);
  alarmInterval = null;
}

// ---------- Activity lookup ----------
function getActivity(id) {
  return activities.find(a => a.id === id);
}

// ---------- Scheduling engine ----------
function scheduleTick() {
  const now = Date.now();
  let changed = false;

  activities.filter(isTodayActivity).forEach(a => {
    if (a.status === 'pending' || a.status === 'reminded') {
      if (a.status === 'pending' && now >= a.scheduledTimestamp - REMINDER_LEAD_MS && now < a.scheduledTimestamp) {
        a.status = 'reminded';
        changed = true;
        notify('Coming up', `"${a.name}" starts in about 10 minutes.`);
        playUpcomingChime();
      }

      if (now >= a.scheduledTimestamp) {
        if (activeId === null) {
          autoStartActivity(a);
          changed = true;
        } else if (!a.readyNotifiedWhileBusy) {
          a.readyNotifiedWhileBusy = true;
          changed = true;
          notify('Waiting to start', `"${a.name}" was scheduled for now — it'll start once your current task ends.`);
        }
      }

      const missedCutoff = a.scheduledTimestamp + a.estimatedMinutes * 60000 + MISSED_GRACE_MS;
      if ((a.status === 'pending' || a.status === 'reminded') && now >= missedCutoff) {
        a.status = 'missed';
        changed = true;
      }
    }
  });

  if (changed) {
    saveActivities();
    renderAll();
  }
}

function autoStartActivity(activity, { manual = false } = {}) {
  activity.status = 'active';
  activity.startedAt = Date.now();
  activity.elapsedBeforePause = 0;
  activity.hasNotifiedTimeUp = false;
  activity.autoStarted = !manual;

  activeId = activity.id;
  isPaused = false;
  alarmMuted = false;

  activeTaskName.textContent = activity.name;
  activeTaskEstimate.textContent = `estimated ${activity.estimatedMinutes}m${manual ? ' · started early' : ''}`;
  pauseBtn.textContent = 'Pause';
  timerDisplay.classList.remove('timer-display--overtime');
  timeUpBanner.classList.add('hidden');
  muteBtn.classList.add('hidden');

  timerCard.classList.remove('hidden');

  if (!manual) {
    notify("It's time", `Time to start "${activity.name}".`);
    playStartChime();
  }

  tickTimer();
  if (timerRenderInterval) clearInterval(timerRenderInterval);
  timerRenderInterval = setInterval(tickTimer, 250);
}

// ---------- Timer ----------
function currentElapsedSeconds(activity) {
  if (!activity) return 0;
  if (isPaused) return activity.elapsedBeforePause;
  return activity.elapsedBeforePause + (Date.now() - activity.startedAt) / 1000;
}

function tickTimer() {
  const activity = getActivity(activeId);
  if (!activity) return;

  const elapsed = currentElapsedSeconds(activity);
  timerDisplay.textContent = formatClock(elapsed);

  const estimateSeconds = activity.estimatedMinutes * 60;
  if (elapsed >= estimateSeconds && !activity.hasNotifiedTimeUp) {
    activity.hasNotifiedTimeUp = true;
    saveActivities();
    timerDisplay.classList.add('timer-display--overtime');
    timeUpBanner.classList.remove('hidden');
    muteBtn.classList.remove('hidden');
    muteBtn.textContent = 'Mute alarm';
    notify('Time is up', `"${activity.name}" has reached its estimate.`);
    startAlarmLoop();
  }
}

pauseBtn.addEventListener('click', () => {
  const activity = getActivity(activeId);
  if (!activity) return;

  if (!isPaused) {
    activity.elapsedBeforePause = currentElapsedSeconds(activity);
    isPaused = true;
    pauseBtn.textContent = 'Resume';
  } else {
    activity.startedAt = Date.now();
    isPaused = false;
    pauseBtn.textContent = 'Pause';
  }
  saveActivities();
});

muteBtn.addEventListener('click', () => {
  alarmMuted = true;
  stopAlarmLoop();
  muteBtn.textContent = 'Alarm muted';
});

stopBtn.addEventListener('click', () => {
  const activity = getActivity(activeId);
  if (!activity) return;

  const elapsedSeconds = currentElapsedSeconds(activity);
  const actualMinutes = Math.max(1, Math.round(elapsedSeconds / 60));

  activity.status = 'done';
  activity.actualMinutes = actualMinutes;
  activity.debt = actualMinutes - activity.estimatedMinutes;
  activity.completedAt = Date.now();

  if (timerRenderInterval) clearInterval(timerRenderInterval);
  timerRenderInterval = null;
  stopAlarmLoop();

  activeId = null;
  isPaused = false;
  alarmMuted = false;

  timerCard.classList.add('hidden');
  saveActivities();
  renderAll();

  // If something else is already overdue and waiting, start it now.
  const now = Date.now();
  const waiting = activities
    .filter(isTodayActivity)
    .filter(a => (a.status === 'pending' || a.status === 'reminded') && now >= a.scheduledTimestamp)
    .sort((a, b) => a.scheduledTimestamp - b.scheduledTimestamp)[0];

  if (waiting) autoStartActivity(waiting);

  taskNameInput.focus();
});

// ---------- Form: add to schedule ----------
taskForm.addEventListener('submit', (e) => {
  e.preventDefault();
  formError.textContent = '';

  const name = taskNameInput.value.trim();
  const timeStr = taskTimeInput.value;
  const estimate = parseInt(taskEstimateInput.value, 10);

  if (!name) {
    formError.textContent = 'Enter an activity name.';
    taskNameInput.focus();
    return;
  }
  if (!timeStr) {
    formError.textContent = 'Pick a time for this activity.';
    taskTimeInput.focus();
    return;
  }
  if (!estimate || estimate <= 0) {
    formError.textContent = 'Estimate must be a positive number of minutes.';
    taskEstimateInput.focus();
    return;
  }

  const scheduledTimestamp = combineTodayAndTime(timeStr);
  const activity = {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    name,
    scheduledTime: timeStr,
    scheduledTimestamp,
    estimatedMinutes: estimate,
    status: 'pending',
    remindedAt: null,
    readyNotifiedWhileBusy: false,
    startedAt: null,
    elapsedBeforePause: 0,
    hasNotifiedTimeUp: false,
    actualMinutes: null,
    debt: null,
    completedAt: null,
    autoStarted: false,
  };

  activities.push(activity);
  saveActivities();

  const now = Date.now();
  if (scheduledTimestamp <= now && activeId === null) {
    autoStartActivity(activity, { manual: true });
  }

  renderAll();
  taskForm.reset();
  setDefaultTimeInput();
});

// ---------- Schedule rendering ----------
function statusMeta(activity) {
  if (activity.status === 'active') return { label: 'In progress', cls: 'status-active' };
  if (activity.status === 'missed') return { label: 'Missed', cls: 'status-missed' };
  if (activity.status === 'reminded') return { label: 'Starting soon', cls: 'status-soon' };
  return { label: 'Upcoming', cls: 'status-upcoming' };
}

function renderSchedule() {
  const items = activities
    .filter(isTodayActivity)
    .filter(a => a.status !== 'done')
    .sort((a, b) => a.scheduledTimestamp - b.scheduledTimestamp);

  scheduleRows.innerHTML = '';
  scheduleEmpty.classList.toggle('hidden', items.length > 0);

  items.forEach(activity => {
    const meta = statusMeta(activity);
    const row = document.createElement('div');
    row.className = 'schedule-row';

    const canManage = activity.status === 'pending' || activity.status === 'reminded';

    row.innerHTML = `
      <span class="schedule-time">${formatTimeOfDay(activity.scheduledTimestamp)}</span>
      <span class="schedule-name-wrap">
        <span class="schedule-name">${escapeHtml(activity.name)}</span>
        <span class="schedule-estimate">${activity.estimatedMinutes}m planned</span>
      </span>
      <span class="schedule-status ${meta.cls}">${meta.label}</span>
      <span class="schedule-actions">
        ${canManage ? `<button type="button" class="btn btn--ghost btn--tiny" data-action="start" data-id="${activity.id}">Start now</button>
        <button type="button" class="btn btn--text" data-action="remove" data-id="${activity.id}">Remove</button>` : ''}
      </span>
    `;
    scheduleRows.appendChild(row);
  });
}

scheduleRows.addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-action]');
  if (!btn) return;
  const id = btn.dataset.id;
  const activity = getActivity(id);
  if (!activity) return;

  if (btn.dataset.action === 'remove') {
    activities = activities.filter(a => a.id !== id);
    saveActivities();
    renderAll();
  }

  if (btn.dataset.action === 'start') {
    if (activeId !== null) {
      showToast('Finish or stop your current task before starting another.');
      return;
    }
    autoStartActivity(activity, { manual: true });
    renderAll();
  }
});

// ---------- Ledger rendering ----------
function renderLedger() {
  const done = activities
    .filter(isTodayActivity)
    .filter(a => a.status === 'done')
    .sort((a, b) => b.completedAt - a.completedAt);

  ledgerRows.innerHTML = '';
  emptyState.classList.toggle('hidden', done.length > 0);

  done.forEach(activity => {
    const row = document.createElement('div');
    row.className = 'ledger-row';
    const debtClass = activity.debt > 0 ? 'debt-over' : activity.debt < 0 ? 'debt-under' : 'debt-even';
    row.innerHTML = `
      <span class="ledger-row-name">${escapeHtml(activity.name)}</span>
      <span>${activity.estimatedMinutes}m</span>
      <span>${activity.actualMinutes}m</span>
      <span class="${debtClass}">${formatSignedMinutes(activity.debt)}</span>
    `;
    ledgerRows.appendChild(row);
  });
}

// ---------- Balance strip ----------
function renderBalance() {
  const done = activities.filter(isTodayActivity).filter(a => a.status === 'done');
  const totalEstimated = done.reduce((sum, a) => sum + a.estimatedMinutes, 0);
  const totalActual = done.reduce((sum, a) => sum + a.actualMinutes, 0);
  const totalDebt = totalActual - totalEstimated;

  totalEstimatedEl.innerHTML = `${totalEstimated}<small>m</small>`;
  totalActualEl.innerHTML = `${totalActual}<small>m</small>`;
  totalDebtEl.innerHTML = `${formatSignedMinutes(totalDebt)}`;

  balanceItemDebt.classList.remove('is-negative', 'is-positive');
  if (totalDebt < 0) balanceItemDebt.classList.add('is-negative');
  if (totalDebt > 0) balanceItemDebt.classList.add('is-positive');
}

// ---------- Closing statement ----------
function renderClosingStatement() {
  const todays = activities.filter(isTodayActivity);
  const planned = todays.length;
  const done = todays.filter(a => a.status === 'done');
  const missed = todays.filter(a => a.status === 'missed');

  statPlanned.textContent = planned;
  statCompleted.textContent = done.length;
  statMissed.textContent = missed.length;

  if (done.length === 0) {
    statOnTime.textContent = '—';
    scoreBar.style.width = '0%';
    scoreValue.textContent = '—';
    scoreTier.textContent = 'Not enough data yet';
    return;
  }

  const onTimeCount = done.filter(a => {
    if (a.autoStarted) return true;
    return Math.abs(a.startedAt - a.scheduledTimestamp) <= ON_TIME_WINDOW_MS;
  }).length;
  const onTimeRate = onTimeCount / done.length;

  const accuracySum = done.reduce((sum, a) => {
    const accuracy = Math.max(0, 1 - Math.abs(a.debt) / a.estimatedMinutes);
    return sum + accuracy;
  }, 0);
  const accuracyRate = accuracySum / done.length;

  const score = 0.6 * onTimeRate + 0.4 * accuracyRate;
  const scorePct = Math.round(score * 100);

  statOnTime.textContent = `${Math.round(onTimeRate * 100)}%`;
  scoreBar.style.width = `${scorePct}%`;
  scoreValue.textContent = `${scorePct}%`;

  if (scorePct >= 85) scoreTier.textContent = 'Excellent — sharp time discipline today';
  else if (scorePct >= 70) scoreTier.textContent = 'Good — mostly on track';
  else if (scorePct >= 50) scoreTier.textContent = 'Needs work — some drift today';
  else scoreTier.textContent = 'Off track — plans and reality diverged a lot';
}

// ---------- Utilities ----------
function escapeHtml(str) {
  const div = document.createElement('div');
  div.textContent = str;
  return div.innerHTML;
}

function renderAll() {
  renderSchedule();
  renderLedger();
  renderBalance();
  renderClosingStatement();
}

// ---------- Reset ----------
resetBtn.addEventListener('click', () => {
  if (activities.length === 0) return;
  const confirmed = confirm('Clear all activities and history for today? This cannot be undone.');
  if (!confirmed) return;
  activities = [];
  saveActivities();
  renderAll();
});

// ---------- Init ----------
setDefaultTimeInput();
updateNotifyBtnLabel();
renderAll();
setInterval(scheduleTick, 3000);
scheduleTick();
