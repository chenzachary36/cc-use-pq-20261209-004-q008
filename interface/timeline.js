import { actions, button, captionCard, el, label, note, timecode, version } from './controls.js';

function rowFor(caption, chosen, context, state) {
  const check = el('input', { type: 'checkbox', 'aria-label': '选择 ' + caption.id });
  check.checked = chosen.get(caption.id)?.rev === caption.rev;
  check.disabled = state.locked;
  check.addEventListener('change', () => {
    if (check.checked) chosen.set(caption.id, { id: caption.id, rev: caption.rev });
    else chosen.delete(caption.id);
    state.onChange();
  });
  const history = el('div', { class: 'caption-history' });
  const toggle = button('版本 ' + caption.id, async () => {
    if (history.childElementCount) {
      history.replaceChildren();
      return;
    }
    toggle.disabled = true;
    try {
      const records = await context.request('/api/programs/' + state.program + '/captions/' + caption.id);
      if (!context.active() || !history.isConnected) return;
      history.replaceChildren(el('h3', {}, '已接收版本'), ...records.map(captionCard));
      if (records.length > 1) {
        const { attachComparison } = await import('./compare-view.js');
        if (context.active() && history.isConnected) await attachComparison(context, state.program, caption.id, records, history);
      }
    } catch (error) {
      if (context.active()) history.replaceChildren(note(error.message, 'alert'));
    } finally {
      toggle.disabled = false;
    }
  });
  const neighbors = el('div', { class: 'context-panel' });
  const showNeighbors = button('上下文 ' + caption.id, async () => {
    if (neighbors.childElementCount) {
      neighbors.replaceChildren();
      return;
    }
    showNeighbors.disabled = true;
    try {
      const { showContext } = await import('./compare-view.js');
      if (context.active()) await showContext(context, state.program, caption, neighbors);
    } catch (error) {
      if (context.active()) neighbors.replaceChildren(note(error.message, 'alert'));
    } finally {
      showNeighbors.disabled = false;
    }
  });
  const shieldAction = caption.redacted
    ? button('解除屏蔽 ' + (caption.withheld?.id ?? ''), () => actShield(caption, 'lift'), 'shield-lift')
    : button('隐去片段 ' + caption.id, () => actShield(caption, 'hide'), 'shield-hide');
  async function actShield(item, kind) {
    shieldAction.disabled = true;
    try {
      if (kind === 'hide') {
        const result = await context.write('/api/programs/' + state.program + '/shields',
          { id: item.id, rev: item.rev, note: '复核要求暂不向来访者显示该片段' });
        state.flash('已隐去 ' + item.id + '（范围 ' + result.shield.id + '），来访者入口不再显示正文');
      } else {
        const result = await context.write(
          '/api/programs/' + state.program + '/shields/' + encodeURIComponent(item.withheld.id) + '/lift',
          { note: '审核员从时间线解除屏蔽' });
        state.flash('已解除范围 ' + result.shield.id + '，该片段恢复正常核对');
      }
      if (context.active()) await state.reload();
    } catch (error) {
      if (context.active()) state.flash(error.message, true);
    } finally {
      if (context.active()) shieldAction.disabled = false;
    }
  }
  return el('li', { class: 'caption-row' + (caption.redacted ? ' is-redacted' : '') }, captionCard(caption),
    actions(label('纳入证据', check), toggle, showNeighbors, shieldAction), history, neighbors);
}

export async function buildTimeline(context, record, update, canEdit) {
  const chosen = new Map(record.evidence.map(item => [item.id, { id: item.id, rev: item.rev }]));
  const root = el('section', { class: 'timeline', 'aria-label': '转录时间线' });
  const list = el('ol', { class: 'captions' });
  const status = el('div', { role: 'status' });
  const more = button('显示后续片段', nextPage);
  const jump = el('input', { type: 'number', min: 0, max: 86400, step: '0.001', value: 0 });
  const filter = button('定位秒数', () => fill(null));
  const manageShields = button('屏蔽范围管理', () => context.open('shield', record.id));
  const selected = el('div', { class: 'chosen' });
  let next = null;
  let from = 0;
  let epoch = 0;

  function flash(message, alert = false) {
    status.replaceChildren(note(message, alert ? 'alert' : 'status'));
  }

  function showSelected() {
    selected.replaceChildren(el('span', {}, '选中 ' + chosen.size + ' 项'), ...[...chosen.values()].map(item =>
      button('移除 ' + item.id + ' ' + version(item.rev), () => {
        chosen.delete(item.id);
        for (const checkbox of list.querySelectorAll('[type=checkbox]')) {
          if (checkbox.getAttribute('aria-label') === '选择 ' + item.id) checkbox.checked = false;
        }
        changed();
      })));
    if (!canEdit) {
      for (const control of selected.querySelectorAll('button')) control.disabled = true;
    }
  }

  function changed() {
    showSelected();
    update([...chosen.values()]);
  }

  async function fill(after, requested = Number(jump.value) * 1000) {
    const own = ++epoch;
    more.disabled = true;
    filter.disabled = true;
    try {
      const query = new URLSearchParams({ from: String(Math.round(requested)), limit: '12' });
      if (after) query.set('after', after);
      const result = await context.request('/api/programs/' + record.program + '/captions?' + query);
      if (!context.active() || own !== epoch) return;
      const items = result.items.map(item => rowFor(item, chosen, context, {
        program: record.program, onChange: changed, locked: !canEdit, reload: () => fill(null, from), flash,
      }));
      if (after) list.append(...items);
      else list.replaceChildren(...items);
      const hidden = result.items.filter(item => item.redacted).length;
      status.textContent = result.count
        ? '从 ' + timecode(requested) + ' 起找到 ' + result.count + ' 条片段' +
          (hidden ? '，其中 ' + hidden + ' 条暂不可看（已标注，前后内容仍可读）' : '')
        : '该位置以后没有片段';
      from = requested;
      next = result.next;
      more.hidden = !next;
    } catch (error) {
      if (context.active() && own === epoch) status.replaceChildren(note(error.message, 'alert'));
    } finally {
      if (own === epoch) {
        more.disabled = false;
        filter.disabled = false;
      }
    }
  }

  function nextPage() {
    if (next) return fill(next, from);
  }

  showSelected();
  root.append(el('h2', {}, '转录时间线'),
    actions(label('起点（秒）', jump), filter, manageShields), status, selected, list, more);
  await fill(null, 0);
  return root;
}
