'use strict';

/**
 * Persistent shooting name queue shared by the PC dashboard and the phone.
 * Photos are named after the current entry; completing an entry advances the
 * queue. Skipped entries are revisited automatically after the last item.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

function makeId() {
  return crypto.randomBytes(12).toString('hex');
}

function findNextPending(names, completed, from) {
  const total = names.length;
  if (!total) return -1;
  for (let step = 0; step < total; step++) {
    const index = ((from + step) % total + total) % total;
    if (!completed[index]) return index;
  }
  return -1;
}

class NameListStore {
  constructor(filePath) {
    this.filePath = filePath;
    this.state = null;
    this.loaded = false;
  }

  _normalize(state) {
    if (!state || !Array.isArray(state.names) || !state.names.length) return null;
    const names = state.names
      .map((name) => String(name || '').replace(/\s+/g, ' ').trim())
      .filter(Boolean)
      .slice(0, 3000);
    if (!names.length) return null;

    const completed = Array.from({ length: names.length }, (_, index) => {
      const value = Array.isArray(state.completed) ? state.completed[index] : null;
      return typeof value === 'string' && value ? value : null;
    });

    let currentIndex = Number.isInteger(state.currentIndex) ? state.currentIndex : 0;
    const allDone = completed.every(Boolean);
    if (allDone) {
      currentIndex = -1;
    } else if (
      currentIndex < 0 ||
      currentIndex >= names.length ||
      completed[currentIndex]
    ) {
      currentIndex = findNextPending(names, completed, Math.max(0, currentIndex));
      if (currentIndex < 0) currentIndex = findNextPending(names, completed, 0);
    }

    return {
      version: 1,
      id: String(state.id || makeId()),
      title: String(state.title || '拍摄名单'),
      names,
      completed,
      currentIndex,
      createdAt: Number(state.createdAt) || Date.now(),
      updatedAt: Number(state.updatedAt) || Date.now(),
    };
  }

  _ensureLoaded() {
    if (this.loaded) return this.state;
    this.loaded = true;
    try {
      if (fs.existsSync(this.filePath)) {
        const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
        this.state = this._normalize(parsed);
      }
    } catch (err) {
      console.warn('[名单] 读取名单失败:', err.message);
      this.state = null;
    }
    return this.state;
  }

  _write(state) {
    this.state = state;
    this.loaded = true;
    if (!state) {
      try {
        if (fs.existsSync(this.filePath)) fs.unlinkSync(this.filePath);
      } catch (_) {}
      return;
    }
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      const tmp = `${this.filePath}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n', 'utf8');
      fs.renameSync(tmp, this.filePath);
    } catch (err) {
      console.warn('[名单] 保存名单失败:', err.message);
    }
  }

  getSummary() {
    const state = this._ensureLoaded();
    if (!state) return null;
    const doneCount = state.completed.filter(Boolean).length;
    const total = state.names.length;
    const complete = doneCount >= total;
    return {
      id: state.id,
      title: state.title,
      names: state.names,
      completed: state.completed,
      total,
      doneCount,
      currentIndex: complete ? -1 : state.currentIndex,
      currentName: complete ? '' : state.names[state.currentIndex] || '',
      complete,
      createdAt: state.createdAt,
    };
  }

  getProgress(updatedIndex = null, relPath = null) {
    const summary = this.getSummary();
    if (!summary) return null;
    return {
      id: summary.id,
      title: summary.title,
      total: summary.total,
      doneCount: summary.doneCount,
      currentIndex: summary.currentIndex,
      currentName: summary.currentName,
      complete: summary.complete,
      updatedIndex,
      relPath: relPath || null,
    };
  }

  replace(names, title) {
    const normalized = (names || [])
      .map((name) => String(name || '').replace(/\s+/g, ' ').trim())
      .filter(Boolean)
      .slice(0, 3000);
    if (!normalized.length) throw new Error('名单为空');

    const state = {
      version: 1,
      id: makeId(),
      title: String(title || '拍摄名单').slice(0, 160),
      names: normalized,
      completed: Array(normalized.length).fill(null),
      currentIndex: 0,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    this._write(state);
    return this.getSummary();
  }

  markDone(listId, index, relPath) {
    const state = this._ensureLoaded();
    if (!state || listId !== state.id) return null;
    if (!Number.isInteger(index) || index < 0 || index >= state.names.length) return null;

    state.completed[index] = String(relPath || '');
    state.currentIndex = findNextPending(state.names, state.completed, index + 1);
    state.updatedAt = Date.now();
    this._write(state);
    return this.getProgress(index, relPath);
  }

  skip() {
    const state = this._ensureLoaded();
    if (!state) return null;
    const total = state.names.length;
    const doneCount = state.completed.filter(Boolean).length;
    if (doneCount >= total) return this.getProgress();

    const next = findNextPending(state.names, state.completed, state.currentIndex + 1);
    if (next >= 0 && next !== state.currentIndex) {
      state.currentIndex = next;
      state.updatedAt = Date.now();
      this._write(state);
    }
    return this.getProgress();
  }

  unmarkByRelPath(relPath) {
    const state = this._ensureLoaded();
    if (!state || !relPath) return null;
    const index = state.completed.indexOf(String(relPath));
    if (index < 0) return null;
    state.completed[index] = null;
    state.currentIndex = index;
    state.updatedAt = Date.now();
    this._write(state);
    return this.getProgress(index, null);
  }

  renameRelPath(oldRelPath, newRelPath) {
    const state = this._ensureLoaded();
    if (!state || !oldRelPath || !newRelPath) return null;
    const index = state.completed.indexOf(String(oldRelPath));
    if (index < 0) return null;
    state.completed[index] = String(newRelPath);
    state.updatedAt = Date.now();
    this._write(state);
    return this.getProgress(index, newRelPath);
  }

  reset() {
    const state = this._ensureLoaded();
    if (!state) return null;
    state.completed = Array(state.names.length).fill(null);
    state.currentIndex = 0;
    state.updatedAt = Date.now();
    this._write(state);
    return this.getSummary();
  }

  clear() {
    this._write(null);
    return null;
  }
}

module.exports = {
  NameListStore,
  findNextPending,
};
