'use strict';

const branches = Array.from(document.querySelectorAll('.branch'));
const levels = Array.from(document.querySelectorAll('.level'));
const form = document.querySelector('#search');
const input = document.querySelector('#search-input');
const scope = document.querySelector('#search-scope');
const results = document.querySelector('#results');
const list = document.querySelector('#result-list');
const status = document.querySelector('#result-status');
let indexRequest;
let searchRequest = 0;

function openBranch(scroll = false) {
  const hash = location.hash;
  const target = hash.length > 1 ? document.getElementById(hash.slice(1)) : null;
  const active = target?.closest('.level') || levels[0];
  for (const level of levels) {
    level.hidden = level !== active;
    if (level.hidden) level.querySelector('video')?.pause();
  }
  for (const branch of branches) {
    if (branch.hash === '#' + active.id) branch.setAttribute('aria-current', 'true');
    else branch.removeAttribute('aria-current');
  }
  const referenceLink = document.querySelector('.masthead a[href="#reference"]');
  if (active.id === 'reference') referenceLink.setAttribute('aria-current', 'true');
  else referenceLink.removeAttribute('aria-current');
  if (target?.matches('details')) target.open = true;
  if (scroll && target?.closest('.level')) target.scrollIntoView();
}

function normalize(text) {
  return text.toLowerCase().normalize('NFD').replace(/\p{Diacritic}/gu, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

function wordMatches(value, words) {
  return words.every(word => value.split(' ').some(token => token.startsWith(word)));
}

function createResult(entry) {
  const row = document.createElement('li');
  const link = document.createElement('a');
  link.href = '#' + entry.anchor;
  link.dataset.level = entry.level;
  for (const [className, value] of [
    ['result-title', entry.title], ['result-level', entry.levelName], ['result-summary', entry.summary]
  ]) {
    const label = document.createElement('span');
    label.className = className;
    label.textContent = value;
    link.append(label);
  }
  row.append(link);
  return row;
}

async function search() {
  const id = ++searchRequest;
  const raw = input.value.trim().toLowerCase();
  const phrase = normalize(raw);
  list.replaceChildren();
  results.hidden = raw.length === 0;
  if (!raw) return;
  if (!indexRequest) {
    indexRequest = fetch(form.dataset.index).then(response => {
      if (!response.ok) throw new Error('Index unavailable');
      return response.json();
    }).catch(error => {
      indexRequest = undefined;
      throw error;
    });
  }
  status.textContent = 'Searching…';
  try {
    const entries = await indexRequest;
    if (id !== searchRequest) return;
    const words = phrase.split(' ');
    const matches = entries.filter(entry => (!scope.value || scope.value === entry.level) &&
      (entry.symbols?.some(symbol => symbol.toLowerCase() === raw) || (phrase && wordMatches(entry.text, words))))
      .map(entry => {
        const title = normalize(entry.title);
        const score = (entry.title.toLowerCase() === raw ? 24 : 0) +
          (entry.symbols?.some(symbol => symbol.toLowerCase() === raw) ? 14 : 0) +
          (phrase && title.includes(phrase) ? 10 : 0) + (phrase && wordMatches(title, words) ? 4 : 0) +
          (phrase && normalize(entry.summary).includes(phrase) ? 2 : 0);
        return { entry, score };
      })
      .sort((a, b) => b.score - a.score);
    const kind = matches.some(({ entry }) => entry.level === 'reference') ? 'result' : 'lesson';
    status.textContent = matches.length ? matches.length + ' ' + kind + (matches.length === 1 ? ' found' : 's found')
      : 'No lessons or reference entries found. Try another term or widen the search scope.';
    list.replaceChildren(...matches.map(({ entry }) => createResult(entry)));
  } catch {
    if (id === searchRequest) status.textContent = 'Search is unavailable. You can still browse the tutorial map.';
  }
}

form.addEventListener('submit', event => {
  event.preventDefault();
  search();
});
input.addEventListener('input', search);
scope.addEventListener('change', search);
document.querySelector('#clear-results').addEventListener('click', () => {
  form.reset();
  search();
  input.focus();
});
window.addEventListener('hashchange', () => openBranch(true));
document.querySelectorAll('.branch, #result-list').forEach(element => {
  element.addEventListener('click', event => {
    const link = event.target.closest('a');
    if (link?.hash === location.hash) openBranch(true);
  });
});
openBranch(Boolean(location.hash));
