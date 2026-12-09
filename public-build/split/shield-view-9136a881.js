import { e as el, c as controls, d as details, a as actions, b as button, l as label, t as table, v as version, n as note, m as marked } from './controls-63a59574.js';

const endpoint = program => '/api/programs/' + program + '/shields';

function actorName(catalog, id) {
  return catalog.staff.find(item => item.id === id)?.name ?? id;
}

function shieldCard(context, shield, reload) {
  const status = shield.status === 'active'
    ? el('span', { class: 'shield-state shield-active' }, '进行中 · 来访者不可见正文')
    : el('span', { class: 'shield-state shield-lifted' }, '已解除 · ' + (shield.lift ? shield.lift.at : ''));
  const output = el('div', { 'aria-live': 'polite' });
  const lift = button('解除屏蔽 ' + shield.id, async () => {
    lift.disabled = true;
    try {
      await context.write(endpoint(shield.program) + '/' + shield.id + '/lift',
        { note: '审核员解除该范围的隐去' });
      if (context.active()) await reload();
    } catch (error) {
      if (context.active()) output.replaceChildren(note(error.message, 'alert'));
    } finally {
      if (context.active()) lift.disabled = false;
    }
  }, 'primary');
  const body = el('section', { class: 'paper shield-card', 'data-shield': shield.id },
    el('h2', {}, '范围 ' + shield.id + ' ', status),
    el('p', { class: 'caption-label' },
      '屏蔽区间 ' + (shield.start / 1000).toFixed(3) + '–' + (shield.end / 1000).toFixed(3) + ' 秒 · ' +
      actorName(context.catalog, shield.actor) + ' 建立于 ' + shield.at),
    shield.note ? note(shield.note) : null,
    shield.anchor ? el('div', {},
      el('h3', {}, '内部留存的原始锚点（不随修订改变）'), marked(shield.anchor)) : null,
    shield.lift ? note('解除人 ' + actorName(context.catalog, shield.lift.by) + ' · ' + shield.lift.at +
      (shield.lift.note ? ' · ' + shield.lift.note : '')) : null,
    shield.status === 'active' ? actions(lift, output) : output);
  return body;
}

async function mount(context) {
  const record = await context.request('/api/cases/' + context.id);
  if (!context.active()) return;
  const program = record.program;
  const list = el('div', {});
  const output = el('div', {});

  async function reload() {
    const result = await context.request(endpoint(program));
    if (!context.active()) return;
    list.replaceChildren(...result.items.map(shield => shieldCard(context, shield, reload)));
    if (!result.items.length) list.replaceChildren(note('该节目还没有建立过屏蔽范围'));
  }

  const id = el('input', { maxlength: 32, placeholder: '如 description' });
  const rev = el('input', { type: 'number', min: 1, step: 1, value: 1 });
  const reason = el('textarea', { maxlength: 400, rows: 2, placeholder: '隐去说明（可选）' });
  const submit = controls('建立隐去范围', async token => {
    const result = await context.write(endpoint(program), {
      id: id.value.trim(), rev: Number(rev.value), note: reason.value,
    }, token);
    if (!context.active()) return;
    context.invalidate();
    reason.value = '';
    output.replaceChildren(note('已建立 ' + result.shield.id + '：与区间相交的公开片段将只显示暂不可看标记'));
    await reload();
  }, output);
  for (const field of [id, rev, reason]) field.addEventListener('input', submit.renew);

  context.root.replaceChildren(
    details('屏蔽范围 ' + record.id, record.programInfo.title + ' · 隐去与解除都留存在本地档案'),
    actions(button('返回案卷', () => context.open('case', record.id)),
      button('返回队列', () => context.open('queue'))),
    el('section', { class: 'paper' },
      el('h2', {}, '建立隐去范围'),
      el('p', {}, '按片段的已收版本时间范围建立屏蔽；之后修订只要仍与该范围相交，来访者各入口都看不到正文。'),
      actions(label('片段编号', id), label('版本', rev)),
      label('说明', reason), submit.action, output),
    el('h2', {}, '全部屏蔽范围'), list,
    el('h2', {}, '办理记录'),
    table(['范围', '状态', '片段锚点', '审核员', '时间'], (await context.request(endpoint(program))).items.map(shield => [
      shield.id,
      shield.status === 'active' ? '进行中' : '已解除',
      shield.anchor ? shield.anchor.id + ' ' + version(shield.anchor.rev) : '纯时间范围',
      actorName(context.catalog, shield.actor),
      shield.at,
    ])),
  );
  await reload();
}

export { mount };
