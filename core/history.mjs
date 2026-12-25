// Store editing fields only. Undo never reverts media, export history or task identity.
const saved = new Map();
const snapshot = t => ({
  cutDraft: t.cutDraft, transcriptRevision: t.transcriptRevision, sourceSubtitleCues: t.sourceSubtitleCues,
  subtitleSettings: t.subtitleSettings, pauseSplitSettings: t.pauseSplitSettings, exportSettings: t.exportSettings,
});
function stack(task) {
  const found = saved.get(task.id);
  if (found?.version === task.updatedAtMs) return found;
  return { undo: [], redo: [] };
}
export function undoState(task) {
  const h = stack(task);
  return { canUndo: !!h.undo.length, canRedo: !!h.redo.length };
}
function remember(task, history) {
  saved.delete(task.id);
  saved.set(task.id, { ...history, version: task.updatedAtMs });
  if (saved.size > 20) saved.delete(saved.keys().next().value);
}
export function recordEdit(before, after) {
  if (before.id !== after.id) return;
  const h = stack(before);
  remember(after, { undo: [...h.undo.slice(-29), snapshot(before)], redo: [] });
}
export function restore(store, id, direction, expected) {
  const task = store.getTask(id);
  store.checkVersion(task, expected);
  const h = stack(task);
  if (!h[direction]?.length) throw new Error('没有可恢复的更改。');
  const reverse = direction === 'undo' ? 'redo' : 'undo';
  const savedTask = store.saveTask({ ...task, ...h[direction].at(-1) }, expected);
  h[direction].pop();
  h[reverse].push(snapshot(task));
  remember(savedTask, h);
  return savedTask;
}
